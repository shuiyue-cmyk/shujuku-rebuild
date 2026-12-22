/**
 * Content optimization service (正文优化) — headless, DOM-free.
 *
 * One service owns the full content-replacement chain: prompt assembly with an
 * untrusted-value guard, single-loop LLM call + tolerant JSON parsing/apply,
 * optional multi-loop orchestration, auto-after-generation duplicate guard,
 * parallel candidate comparison, dry-run preview, lossless apply/undo, and
 * per-run cancellation/progress events.
 *
 * Chat, AI transport, context gathering and the decision gate are injected as
 * narrow ports so the service stays independent of host adapters and siblings.
 */

import {
  createDefaultContentOptimizationPrompt,
  createDefaultDecisionGateSettings,
  DEFAULT_DECISION_GATE_CONFIG,
} from '../../core/defaults';
import type { PromptSegment } from '../../core/types/ai';
import type { ChatMessage } from '../../core/types/host';
import type {
  AutoChainProcessedRecord,
  ContentOptimizationConfig,
  ContentOptimizationItem,
  ContentOptimizationPromptPreset,
  ContentOptimizationRequest,
  ContentOptimizationResult,
  DecisionGateConfig,
  OptimizationCacheRecord,
  TextRulePair,
} from '../../core/types/vector';
import {
  abortableDelay,
  combineAbortSignals,
  createAbortError,
  getAbortReason,
  isAbortError,
} from '../../core/utils/abort';
import { runWithConcurrency } from '../../core/utils/concurrency';
import { stripHtmlTags } from '../../core/utils/html';
import { logDebug, logWarn } from '../../core/utils/logger';
import { sha256Hex } from '../../core/utils/sha256';
import { isAiFloor } from '../../core/utils/text';
import { OptimizationCacheStore } from '../../data/storage/caches';

// ─── Constants ──────────────────────────────────────────────────────────────

export const DEFAULT_OPTIMIZATION_PRESET_NAME = '默认预设';
export const DEFAULT_OPTIMIZATION_CANCEL_REASON = '正文优化已由用户终止。';
export const OPTIMIZATION_TARGET_CHANGED_MESSAGE =
  '正文优化期间该楼层已被滑动、删除或修改，或已切换聊天；本次优化结果已丢弃，没有写回。';

const CANCEL_ERROR_MESSAGE = '用户终止正文优化';
const UNTRUSTED_TOKEN_LABEL = 'CONTENT_OPTIMIZATION_UNTRUSTED';
const WORD_CHAR_PATTERN = /[\u4e00-\u9fa5a-zA-Z0-9]/;
const PUNCTUATION_STRIP_PATTERN = /[^\u4e00-\u9fa5a-zA-Z0-9]/g;
const MVU_UPDATE_BLOCK_PATTERN = /<(updatevariable|variableupdate|jsonpatch)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
const PLACEHOLDER_PATTERN = /\$(?:CONTENT|1|5|6|7|8|U|C)(?![0-9A-Za-z_])/g;
const MAX_OPTIMIZATION_COUNT_PATTERN = /优化项数量：1-10个/g;

// ─── Pure rule / boundary helpers ───────────────────────────────────────────

export interface BoundaryRange {
  start: number;
  end: number;
}

export interface OptimizationExcludeOptions {
  excludeRules?: readonly unknown[] | null;
  excludeTags?: string;
  /** Caller already pre-filtered against the original content; only re-check against current content. */
  alreadyFiltered?: boolean;
}

export interface ContextTagFilters {
  extractTags?: string;
  extractRules?: readonly unknown[] | null;
  excludeTags?: string;
  excludeRules?: readonly unknown[] | null;
}

function normalizeRuleList(
  rulesInput: readonly unknown[] | null | undefined,
  legacyTags = '',
): TextRulePair[] {
  const normalized: TextRulePair[] = [];
  const seen = new Set<string>();
  const pushRule = (startRaw: unknown, endRaw: unknown): void => {
    const start = String(startRaw ?? '').trim();
    const end = String(endRaw ?? '').trim();
    if (!start || !end) return;
    const key = `${start}\u0000${end}`;
    if (seen.has(key)) return;
    seen.add(key);
    normalized.push({ start, end });
  };

  if (Array.isArray(rulesInput)) {
    for (const raw of rulesInput) {
      if (!raw) continue;
      if (typeof raw === 'string') {
        const parts = raw.split('|');
        if (parts.length >= 2) pushRule(parts.shift(), parts.join('|'));
        continue;
      }
      if (typeof raw === 'object') {
        const rule = raw as Record<string, unknown>;
        pushRule(rule.start ?? rule.begin ?? rule.open, rule.end ?? rule.close ?? rule.finish);
      }
    }
  }

  if (normalized.length === 0) {
    for (const tag of String(legacyTags ?? '').split(/[,，;；\s]+/)) {
      const trimmed = tag.trim();
      if (trimmed) pushRule(`<${trimmed}`, `</${trimmed}>`);
    }
  }
  return normalized;
}

export function normalizeBoundaryRules(
  rulesInput: readonly unknown[] | null | undefined,
  legacyTags = '',
): TextRulePair[] {
  return normalizeRuleList(rulesInput, legacyTags);
}

export function mergeBoundaryRanges(ranges: readonly BoundaryRange[]): BoundaryRange[] {
  const sorted = [...(ranges ?? [])].sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: BoundaryRange[] = [];
  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (!previous || range.start > previous.end) {
      merged.push({ ...range });
      continue;
    }
    previous.end = Math.max(previous.end, range.end);
  }
  return merged;
}

/** Stack-paired, non-greedy literal boundary collection (case-insensitive, both bounds included). */
export function collectMatchedBoundaryRanges(text: string, startBoundary: string, endBoundary: string): BoundaryRange[] {
  const source = String(text ?? '');
  const start = String(startBoundary || '');
  const end = String(endBoundary || '');
  if (!source || !start || !end) return [];

  const lowerSource = source.toLowerCase();
  const lowerStart = start.toLowerCase();
  const lowerEnd = end.toLowerCase();
  if (lowerStart === lowerEnd) {
    const ranges: BoundaryRange[] = [];
    let openIndex = -1;
    let searchIndex = 0;
    while (searchIndex < lowerSource.length) {
      const nextIndex = lowerSource.indexOf(lowerStart, searchIndex);
      if (nextIndex === -1) break;
      if (openIndex === -1) {
        openIndex = nextIndex;
      } else {
        ranges.push({ start: openIndex, end: nextIndex + lowerStart.length });
        openIndex = -1;
      }
      searchIndex = nextIndex + lowerStart.length;
    }
    return ranges.length === 0 ? [] : mergeBoundaryRanges(ranges);
  }
  const openStartIndexes: number[] = [];
  const matchedRanges: BoundaryRange[] = [];
  let searchIndex = 0;

  while (searchIndex < lowerSource.length) {
    const nextStartIdx = lowerSource.indexOf(lowerStart, searchIndex);
    const nextEndIdx = lowerSource.indexOf(lowerEnd, searchIndex);
    if (nextStartIdx === -1 && nextEndIdx === -1) break;

    const isStartBoundary = nextStartIdx !== -1 && (nextEndIdx === -1 || nextStartIdx <= nextEndIdx);
    if (isStartBoundary) {
      openStartIndexes.push(nextStartIdx);
      searchIndex = nextStartIdx + lowerStart.length;
      continue;
    }
    if (openStartIndexes.length > 0) {
      const matchedStartIdx = openStartIndexes.pop() as number;
      const matchedEndIdx = nextEndIdx + lowerEnd.length;
      if (matchedEndIdx > matchedStartIdx) matchedRanges.push({ start: matchedStartIdx, end: matchedEndIdx });
    }
    searchIndex = nextEndIdx + lowerEnd.length;
  }
  return matchedRanges.length === 0 ? [] : mergeBoundaryRanges(matchedRanges);
}

export function collectExcludeRanges(text: string, rules: readonly TextRulePair[] | null | undefined): BoundaryRange[] {
  const source = String(text ?? '');
  if (!source || !Array.isArray(rules) || rules.length === 0) return [];
  const collected: BoundaryRange[] = [];
  for (const rule of rules) {
    if (!rule) continue;
    collected.push(...collectMatchedBoundaryRanges(source, rule.start, rule.end));
  }
  return collected.length === 0 ? [] : mergeBoundaryRanges(collected);
}

export function findOverlappingBoundaryRange(ranges: readonly BoundaryRange[], start: number, end: number): BoundaryRange | null {
  if (!Array.isArray(ranges) || ranges.length === 0) return null;
  if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) return null;
  for (const range of ranges) {
    if (range.start < end && start < range.end) return range;
  }
  return null;
}

export function removeBoundaryRangesFromText(text: string, ranges: readonly BoundaryRange[]): string {
  const source = String(text ?? '');
  if (!source || !Array.isArray(ranges) || ranges.length === 0) return source;
  let result = source;
  for (let index = ranges.length - 1; index >= 0; index -= 1) {
    const range = ranges[index];
    result = result.slice(0, range.start) + result.slice(range.end);
  }
  return result;
}

function extractLastMatchedBoundary(text: string, startBoundary: string, endBoundary: string): string | null {
  const source = String(text ?? '');
  const start = String(startBoundary || '');
  const end = String(endBoundary || '');
  if (!source || !start || !end) return null;
  const lowerSource = source.toLowerCase();
  const lowerStart = start.toLowerCase();
  const lowerEnd = end.toLowerCase();
  const endIdx = lowerSource.lastIndexOf(lowerEnd);
  if (endIdx === -1) return null;
  const startIdx = lowerSource.lastIndexOf(lowerStart, Math.max(0, endIdx - 1));
  if (startIdx === -1) return null;
  const rangeEnd = endIdx + end.length;
  if (rangeEnd <= startIdx) return null;
  return source.slice(startIdx, rangeEnd);
}

export function applyExcludeRulesToText(
  text: string,
  options: { excludeRules?: readonly unknown[] | null; excludeTags?: string } = {},
): string {
  let result = String(text ?? '');
  const rules = normalizeRuleList(options.excludeRules, options.excludeTags ?? '');
  if (!result || rules.length === 0) return result;
  for (const rule of rules) {
    result = removeBoundaryRangesFromText(result, collectMatchedBoundaryRanges(result, rule.start, rule.end));
  }
  return result.replace(/\n{3,}/g, '\n\n').trim();
}

export function applyContextTagFilters(text: string, filters: ContextTagFilters = {}): string {
  const source = String(text ?? '');
  // Extract rule: keep the last matched boundary occurrence of each rule; no hit keeps the source.
  const extractRules = normalizeRuleList(filters.extractRules, filters.extractTags ?? '');
  let extracted = source;
  if (source && extractRules.length > 0) {
    const parts: string[] = [];
    for (const rule of extractRules) {
      const matched = extractLastMatchedBoundary(source, rule.start, rule.end);
      if (matched !== null) parts.push(matched);
    }
    if (parts.length > 0) extracted = parts.join('\n\n');
  }
  return applyExcludeRulesToText(extracted, {
    excludeRules: filters.excludeRules,
    excludeTags: filters.excludeTags,
  });
}

// ─── MVU variable block protection ──────────────────────────────────────────

export function collectMvuUpdateBlockRanges(text: string): BoundaryRange[] {
  const source = String(text ?? '');
  if (!/<(?:updatevariable|variableupdate|jsonpatch)\b/i.test(source)) return [];
  const ranges: BoundaryRange[] = [];
  for (const match of source.matchAll(MVU_UPDATE_BLOCK_PATTERN)) {
    ranges.push({ start: match.index as number, end: (match.index as number) + match[0].length });
  }
  return mergeBoundaryRanges(ranges);
}

/** Story text with MVU variable blocks replaced by a newline separator; untouched when absent. */
export function stripMvuUpdateBlocks(text: string): string {
  const source = String(text ?? '');
  const ranges = collectMvuUpdateBlockRanges(source);
  if (ranges.length === 0) return source;
  let result = source;
  for (let index = ranges.length - 1; index >= 0; index -= 1) {
    result = result.slice(0, ranges[index].start) + '\n' + result.slice(ranges[index].end);
  }
  return result.trim();
}

/**
 * Keeps the floor's live MVU blocks in rewritten content. Returns null when the
 * next content already carries identical blocks (no rewrite needed).
 */
export function reconcileMvuBlocksWithFloor(oldContent: unknown, newContent: unknown): string | null {
  const previous = typeof oldContent === 'string' ? oldContent : '';
  const next = String(newContent ?? '');
  const liveRanges = collectMvuUpdateBlockRanges(previous);
  const liveBlocks = liveRanges.map((range) => previous.slice(range.start, range.end));
  if (liveBlocks.length === 0) return null;
  const nextBlocks = collectMvuUpdateBlockRanges(next).map((range) => next.slice(range.start, range.end));
  const identical = nextBlocks.length === liveBlocks.length && nextBlocks.every((block, index) => block === liveBlocks[index]);
  if (identical) return null;
  return `${stripMvuUpdateBlocks(next).trimEnd()}\n\n${liveBlocks.map((block) => block.trim()).join('\n\n')}`;
}

// ─── Paragraph matching / apply ─────────────────────────────────────────────

export function removePunctuation(text: string): string {
  if (!text) return '';
  return text.replace(PUNCTUATION_STRIP_PATTERN, '');
}

export function extractKeywords(text: string, count = 5): string[] {
  if (!text) return [];
  const cleanText = removePunctuation(text);
  const keywords: string[] = [];
  for (let length = 4; length >= 2; length -= 1) {
    for (let index = 0; index <= cleanText.length - length; index += 1) {
      const word = cleanText.substring(index, index + length);
      if (!keywords.includes(word)) {
        keywords.push(word);
        if (keywords.length >= count) break;
      }
    }
    if (keywords.length >= count) break;
  }
  return keywords;
}

export function mapCleanPositionToOriginal(
  originalContent: string,
  cleanStart: number,
  cleanEnd: number,
): { start: number; end: number } {
  let cleanIndex = 0;
  let originalStart = -1;
  let originalEnd = -1;
  for (let index = 0; index < originalContent.length; index += 1) {
    if (WORD_CHAR_PATTERN.test(originalContent[index])) {
      if (cleanIndex === cleanStart) originalStart = index;
      if (cleanIndex === cleanEnd - 1) {
        originalEnd = index + 1;
        break;
      }
      cleanIndex += 1;
    }
  }
  if (originalEnd === -1 && originalStart !== -1) originalEnd = originalContent.length;
  return { start: originalStart, end: originalEnd };
}

export interface ParagraphMatch {
  start: number;
  end: number;
  method: string | null;
}

export function findParagraphMatch(originalText: string, fullContent: string): ParagraphMatch {
  const exactIndex = fullContent.indexOf(originalText);
  if (exactIndex !== -1) {
    return { start: exactIndex, end: exactIndex + originalText.length, method: '精确匹配' };
  }
  const cleanOriginal = removePunctuation(originalText);
  const cleanContent = removePunctuation(fullContent);
  if (cleanOriginal.length < 10) return { start: -1, end: -1, method: null };

  const prefixLen = Math.max(3, Math.min(10, Math.floor(cleanOriginal.length / 4)));
  const suffixLen = Math.max(3, Math.min(10, Math.floor(cleanOriginal.length / 4)));
  const originalPrefix = cleanOriginal.substring(0, prefixLen);
  const originalSuffix = cleanOriginal.substring(cleanOriginal.length - suffixLen);
  const keywords = extractKeywords(originalText, 5);

  let searchStart = 0;
  let bestMatch: { cleanStart: number; cleanEnd: number; score: number } | null = null;
  let bestScore = 0;

  while (searchStart < cleanContent.length) {
    const prefixIndex = cleanContent.indexOf(originalPrefix, searchStart);
    if (prefixIndex === -1) break;
    const minLen = Math.floor(cleanOriginal.length * 0.5);
    const maxLen = Math.floor(cleanOriginal.length * 1.5);
    for (let length = minLen; length <= maxLen && prefixIndex + length <= cleanContent.length; length += 1) {
      const candidateSuffixPos = prefixIndex + length - suffixLen;
      if (cleanContent.substring(candidateSuffixPos, candidateSuffixPos + suffixLen) !== originalSuffix) continue;
      const candidateText = cleanContent.substring(prefixIndex, prefixIndex + length);
      let matchedKeywords = 0;
      for (const keyword of keywords) {
        if (candidateText.includes(keyword)) matchedKeywords += 1;
      }
      const score = keywords.length > 0 ? matchedKeywords / keywords.length : 0;
      if (score >= 0.6 && score > bestScore) {
        bestScore = score;
        bestMatch = { cleanStart: prefixIndex, cleanEnd: prefixIndex + length, score };
        break;
      }
    }
    searchStart = prefixIndex + 1;
  }

  if (bestMatch) {
    const mapped = mapCleanPositionToOriginal(fullContent, bestMatch.cleanStart, bestMatch.cleanEnd);
    return {
      start: mapped.start,
      end: mapped.end,
      method: `关键词匹配 (${Math.round(bestMatch.score * 100)}%关键词匹配)`,
    };
  }
  return { start: -1, end: -1, method: null };
}

export function trimPunctuation(text: string): { trimmed: string; prefix: string; suffix: string } {
  if (!text) return { trimmed: '', prefix: '', suffix: '' };
  let trimmed = text;
  let prefix = '';
  let suffix = '';
  const prefixMatch = trimmed.match(/^[^\u4e00-\u9fa5a-zA-Z0-9]+/);
  if (prefixMatch) {
    prefix = prefixMatch[0];
    trimmed = trimmed.substring(prefix.length);
  }
  const suffixMatch = trimmed.match(/[^\u4e00-\u9fa5a-zA-Z0-9]+$/);
  if (suffixMatch) {
    suffix = suffixMatch[0];
    trimmed = trimmed.substring(0, trimmed.length - suffix.length);
  }
  return { trimmed, prefix, suffix };
}

/** Protected ranges = MVU blocks (always) plus configured exclude rules. */
export function collectOptimizationExcludeRanges(
  originalContent: string,
  options?: OptimizationExcludeOptions | null,
): BoundaryRange[] {
  const source = String(originalContent ?? '');
  if (!source) return [];
  const mvuRanges = collectMvuUpdateBlockRanges(source);
  const hasExcludeRules =
    Array.isArray(options?.excludeRules) && options.excludeRules.length > 0
      ? true
      : typeof options?.excludeTags === 'string' && options.excludeTags.trim() !== '';
  if (!hasExcludeRules) return mvuRanges;
  const rules = normalizeRuleList(options?.excludeRules, options?.excludeTags ?? '');
  if (rules.length === 0) return mvuRanges;
  const userRanges = collectExcludeRanges(source, rules);
  return mvuRanges.length === 0 ? userRanges : mergeBoundaryRanges([...userRanges, ...mvuRanges]);
}

export interface DroppedOptimization {
  index: number;
  original: string;
  reason: string;
  range: BoundaryRange | null;
}

export interface OptimizationExclusionOutcome {
  kept: ContentOptimizationItem[];
  dropped: DroppedOptimization[];
  ranges: BoundaryRange[];
}

export function filterOptimizationsByExcludeRules(
  originalContent: string,
  optimizations: readonly ContentOptimizationItem[],
  options?: OptimizationExcludeOptions | null,
): OptimizationExclusionOutcome {
  const sourceList = Array.isArray(optimizations) ? optimizations : [];
  const ranges = collectOptimizationExcludeRanges(originalContent, options);
  if (ranges.length === 0) return { kept: sourceList.slice(), dropped: [], ranges: [] };

  const kept: ContentOptimizationItem[] = [];
  const dropped: DroppedOptimization[] = [];
  const source = String(originalContent ?? '');
  for (let index = 0; index < sourceList.length; index += 1) {
    const item = sourceList[index];
    const isReplaceItem = !!item && typeof item === 'object' && item.type === 'replace' && item.original && item.optimized;
    if (!isReplaceItem) {
      kept.push(item);
      continue;
    }
    const match = findParagraphMatch(String(item.original), source);
    if (match.start === -1) {
      kept.push(item);
      continue;
    }
    const hitRange = findOverlappingBoundaryRange(ranges, match.start, match.end);
    if (!hitRange) {
      kept.push(item);
      continue;
    }
    dropped.push({
      index: index + 1,
      original: String(item.original).substring(0, 100) + (String(item.original).length > 100 ? '...' : ''),
      reason: `命中排除段 ${hitRange.start}-${hitRange.end}`,
      range: hitRange,
    });
  }
  return { kept, dropped, ranges };
}

export interface AppliedOptimizationFailure {
  index: number;
  original: string;
  plan: string;
}

export interface ApplyOptimizationsOutcome {
  content: string;
  appliedCount: number;
  failedCount: number;
  failedItems: AppliedOptimizationFailure[];
  effectiveCount: number;
}

export function applyOptimizationsWithStats(
  originalContent: string,
  optimizations: readonly ContentOptimizationItem[],
  options?: OptimizationExcludeOptions | null,
): ApplyOptimizationsOutcome {
  let result = String(originalContent ?? '');
  let appliedCount = 0;
  let failedCount = 0;
  const failedItems: AppliedOptimizationFailure[] = [];

  const effective = Array.isArray(optimizations) ? optimizations.slice() : [];
  // Excluded items are not silently removed here: the protected-range check below
  // reports them as failed so callers get accurate applied/failed counts.
  let protectedRanges = collectOptimizationExcludeRanges(result, options);
  for (let index = 0; index < effective.length; index += 1) {
    const item = effective[index];
    if (!item || item.type !== 'replace' || !item.original || !item.optimized) continue;
    const match = findParagraphMatch(item.original, result);
    const hitProtected =
      match.start !== -1 && !!findOverlappingBoundaryRange(protectedRanges, match.start, match.end);
    if (match.start !== -1 && !hitProtected) {
      const matchedText = result.substring(match.start, match.end);
      const originalPunct = trimPunctuation(matchedText);
      const optimizedPunct = trimPunctuation(item.optimized);
      const replacement = originalPunct.prefix + optimizedPunct.trimmed + originalPunct.suffix;
      result = result.substring(0, match.start) + replacement + result.substring(match.end);
      protectedRanges = collectOptimizationExcludeRanges(result, options);
      appliedCount += 1;
      continue;
    }
    if (hitProtected) logDebug(`[正文优化] 优化项 ${index + 1} 在当前正文中命中受保护区（写回保护），跳过`);
    failedCount += 1;
    failedItems.push({
      index: index + 1,
      original: item.original.substring(0, 100) + (item.original.length > 100 ? '...' : ''),
      plan: item.plan || item.reason || '未说明',
    });
  }

  return {
    content: result,
    appliedCount,
    failedCount,
    failedItems,
    effectiveCount: effective.length,
  };
}

// ─── Response parser ────────────────────────────────────────────────────────

export type ParsedOptimizationResponse =
  | { success: true; optimizations: ContentOptimizationItem[]; summary: string }
  | { success: false; error: string };

function extractBalancedJsonObject(text: string): string {
  const start = text.indexOf('{');
  if (start < 0) return '';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return text.slice(start);
}

function sanitizeOptimizationJson(jsonStr: string): string {
  if (!jsonStr) return '';
  let sanitized = String(jsonStr)
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .replace(/^[^{]*?(\{)/s, '$1')
    .trim();
  sanitized = extractBalancedJsonObject(sanitized) || sanitized;
  return sanitized.replace(/,\s*([}\]])/g, '$1').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function normalizeOptimizationItem(raw: unknown): ContentOptimizationItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const opt = raw as Record<string, unknown>;
  const type = typeof opt.type === 'string' ? opt.type.trim() : 'replace';
  const original = typeof opt.original === 'string' ? opt.original.trim() : '';
  const optimized = typeof opt.optimized === 'string' ? opt.optimized.trim() : '';
  const plan = [opt.plan, opt.reason, opt.strategy, opt.description, opt.note]
    .find((value): value is string => typeof value === 'string' && value.trim() !== '');
  if (type !== 'replace' || !original || !optimized) return null;
  return { type: 'replace', original, plan: plan ? plan.trim() : '', optimized };
}

function extractStringField(source: string, fieldName: string): string {
  if (typeof source !== 'string' || !fieldName) return '';
  const fieldPattern = new RegExp(`"${fieldName}"\\s*:\\s*"`);
  const match = fieldPattern.exec(source);
  if (!match) return '';
  let index = match.index + match[0].length;
  let result = '';
  let escaped = false;
  while (index < source.length) {
    const char = source[index];
    if (escaped) {
      result += char;
      escaped = false;
      index += 1;
      continue;
    }
    if (char === '\\') {
      result += char;
      escaped = true;
      index += 1;
      continue;
    }
    if (char === '"') break;
    result += char;
    index += 1;
  }
  return result
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

function salvageOptimizationResponse(rawText: string, maxOptimizations: number): ParsedOptimizationResponse | null {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  const containerText = extractBalancedJsonObject(rawText) || rawText;
  const arrayMatch = containerText.match(/"optimizations"\s*:\s*\[/);
  if (!arrayMatch) return null;
  const arrayStart = containerText.indexOf('[', arrayMatch.index);
  if (arrayStart < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  let arrayEnd = -1;
  for (let index = arrayStart; index < containerText.length; index += 1) {
    const char = containerText[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (char === '[') depth += 1;
    if (char === ']') {
      depth -= 1;
      if (depth === 0) {
        arrayEnd = index;
        break;
      }
    }
  }
  if (arrayEnd < 0) return null;

  const arrayContent = containerText.slice(arrayStart + 1, arrayEnd);
  const objects: string[] = [];
  let objectStart = -1;
  depth = 0;
  inString = false;
  escaped = false;
  for (let index = 0; index < arrayContent.length; index += 1) {
    const char = arrayContent[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (char === '{') {
      if (depth === 0) objectStart = index;
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0 && objectStart >= 0) {
        objects.push(arrayContent.slice(objectStart, index + 1));
        objectStart = -1;
      }
    }
  }

  const planFieldCandidates = ['plan', 'reason', 'strategy', 'description', 'note'];
  const optimizations = objects
    .map((objectText) => {
      const fallbackPlan =
        planFieldCandidates
          .map((field) => extractStringField(objectText, field))
          .find((value) => value && value.trim()) || '';
      return normalizeOptimizationItem({
        type: extractStringField(objectText, 'type') || 'replace',
        original: extractStringField(objectText, 'original'),
        plan: fallbackPlan,
        optimized: extractStringField(objectText, 'optimized'),
      });
    })
    .filter((item): item is ContentOptimizationItem => !!item)
    .slice(0, maxOptimizations);

  if (optimizations.length === 0) return null;
  return {
    success: true,
    optimizations,
    summary: extractStringField(containerText, 'summary') || '',
  };
}

export function parseOptimizationResponse(responseContent: string, maxOptimizations = 10): ParsedOptimizationResponse {
  const limit = Math.min(100, Math.max(1, Math.floor(Number(maxOptimizations) || 10)));
  try {
    let jsonStr = responseContent;
    const jsonMatch = responseContent.match(/```json\s*([\s\S]*?)\s*```/i);
    if (jsonMatch) jsonStr = jsonMatch[1];
    else jsonStr = extractBalancedJsonObject(responseContent) || responseContent;

    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonStr);
    } catch {
      parsed = JSON.parse(sanitizeOptimizationJson(jsonStr));
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { optimizations?: unknown }).optimizations)) {
      return { success: false, error: '响应格式错误：缺少 optimizations 数组' };
    }
    const record = parsed as { optimizations: unknown[]; summary?: unknown };
    const optimizations = record.optimizations
      .slice(0, limit)
      .map(normalizeOptimizationItem)
      .filter((item): item is ContentOptimizationItem => !!item);
    return {
      success: true,
      optimizations,
      summary: typeof record.summary === 'string' ? record.summary : '',
    };
  } catch (error) {
    const salvaged = salvageOptimizationResponse(responseContent, limit);
    if (salvaged) {
      logDebug('[正文优化] JSON标准解析失败，已使用容错提取恢复优化结果');
      return salvaged;
    }
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: `JSON解析失败: ${message}` };
  }
}

// ─── Untrusted template guard & prompt assembly ─────────────────────────────

function createPromptTemplateNonce(): string {
  try {
    const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (typeof cryptoApi?.randomUUID === 'function') {
      const uuid = String(cryptoApi.randomUUID() || '');
      if (uuid) return uuid.replace(/[^a-zA-Z0-9_-]/g, '');
    }
  } catch {
    // Fall through to entropy-based fallback for old WebViews.
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}

/**
 * Turns untrusted payloads (chat text, worldbook, tables) into inert nonce tokens.
 * Trusted templates substitute placeholder -> token, run template transforms, then restore once.
 */
export function createUntrustedTemplateGuard(reservedValues: readonly unknown[], tokenLabel = 'UNTRUSTED') {
  const occupiedTexts = reservedValues.map((value) => (value === null || value === undefined ? '' : String(value)));
  const tokenValues = new Map<string, string>();
  const valueTokens = new Map<string, string>();
  let tokenIndex = 0;

  const buildToken = (): string => {
    for (let attempt = 0; attempt < 1024; attempt += 1) {
      const nonce = createPromptTemplateNonce() || 'fallback';
      const token = `__ACU_${tokenLabel}_${nonce}_${tokenIndex++}__`;
      if (tokenValues.has(token) || occupiedTexts.some((text) => text.includes(token))) continue;
      occupiedTexts.push(token);
      return token;
    }
    throw new Error(`${tokenLabel.toLowerCase()}_placeholder_nonce_collision`);
  };

  return {
    protect(value: unknown): string {
      const text = value === null || value === undefined ? '' : String(value);
      if (!text) return '';
      const existing = valueTokens.get(text);
      if (existing) return existing;
      const token = buildToken();
      valueTokens.set(text, token);
      tokenValues.set(token, text);
      return token;
    },
    restore(value: unknown): string {
      let restored = value === null || value === undefined ? '' : String(value);
      for (const [token, payload] of tokenValues) restored = restored.split(token).join(payload);
      return restored;
    },
  };
}

/** Context snippets available to optimization prompt placeholders. */
export interface OptimizationPromptContext {
  /** `$1` worldbook content. */
  worldbook?: string;
  /** `$5` summary index / outline table snippet. */
  summaryIndex?: string;
  /** `$6` previous plot planning data. */
  previousPlot?: string;
  /** `$7` recent AI-story context (pre-formatted or raw). */
  recentMessages?: string;
  /** `$8` current user input. */
  userMessage?: string;
  /** `$U` user persona description. */
  userDescription?: string;
  /** `$C` character description. */
  characterDescription?: string;
  /** Optional trusted-template interpreter (random/calc/SQL/if tags) run after placeholder protection. */
  transformTemplate?: (template: string) => string;
}

export interface OptimizationPromptMessage {
  role: string;
  content: string;
}

export interface BuildOptimizationPromptInput {
  content: string;
  config: ContentOptimizationConfig;
  promptGroup?: readonly PromptSegment[];
  promptPresetName?: string;
  context?: OptimizationPromptContext;
  maxOptimizations?: number;
  transformTemplate?: (template: string) => string;
}

function normalizePromptSegment(raw: unknown): PromptSegment | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const role = typeof record.role === 'string' && record.role.trim() ? record.role.trim() : 'USER';
  const content = typeof record.content === 'string' ? record.content : '';
  const segment: PromptSegment = { role, content, deletable: record.deletable !== false };
  if (record.mainSlot === 'A' || record.mainSlot === 'B' || record.mainSlot === '') segment.mainSlot = record.mainSlot;
  if (record.isMain === true) segment.isMain = true;
  if (record.isMain2 === true) segment.isMain2 = true;
  if (record.pinned === true) segment.pinned = true;
  if (typeof record.enabled === 'boolean') segment.enabled = record.enabled;
  return segment;
}

export function cloneDefaultOptimizationPromptGroup(): PromptSegment[] {
  return createDefaultContentOptimizationPrompt()
    .map(normalizePromptSegment)
    .filter((segment): segment is PromptSegment => !!segment);
}

export function normalizePromptGroup(raw: unknown): PromptSegment[] {
  const source = Array.isArray(raw) ? raw : [];
  const normalized = source
    .map(normalizePromptSegment)
    .filter((segment): segment is PromptSegment => !!segment);
  return normalized.length > 0 ? normalized : cloneDefaultOptimizationPromptGroup();
}

export function buildOptimizationPromptMessages(input: BuildOptimizationPromptInput): OptimizationPromptMessage[] {
  const config = input.config;
  const promptGroup = input.promptGroup
    ? normalizePromptGroup(input.promptGroup)
    : resolveOptimizationPromptPreset(config, input.promptPresetName)?.promptGroup ?? normalizePromptGroup(config.promptGroup);
  const maxLength = Math.min(100, Math.max(1, Math.floor(Number(input.maxOptimizations ?? config.maxOptimizations) || 10)));

  const context = input.context ?? {};
  const untrustedValues: Record<string, string> = {
    $CONTENT: stripMvuUpdateBlocks(String(input.content ?? '')),
    $1: String(context.worldbook ?? ''),
    $5: String(context.summaryIndex ?? ''),
    $6: String(context.previousPlot ?? ''),
    $7: String(context.recentMessages ?? ''),
    $8: String(context.userMessage ?? ''),
    $U: String(context.userDescription ?? ''),
    $C: String(context.characterDescription ?? ''),
  };
  const enabledSegments = promptGroup.filter(segment => segment.enabled !== false);
  const contents = enabledSegments.map((segment) => (typeof segment.content === 'string' ? segment.content : ''));
  const guard = createUntrustedTemplateGuard(
    [...contents, ...Object.values(untrustedValues)],
    UNTRUSTED_TOKEN_LABEL,
  );
  const transformTemplate = input.transformTemplate ?? context.transformTemplate;

  return enabledSegments.map((segment, index) => {
    let text = contents[index];
    text = text.replace(MAX_OPTIMIZATION_COUNT_PATTERN, `优化项数量：1-${maxLength}个`);
    text = text.replace(PLACEHOLDER_PATTERN, (match: string) => {
      if (!Object.prototype.hasOwnProperty.call(untrustedValues, match)) return match;
      return guard.protect(untrustedValues[match]);
    });
    if (transformTemplate) {
      try {
        text = transformTemplate(text);
      } catch (error) {
        logWarn('[正文优化] 提示词模板转换失败，使用占位符保护后的原文:', error);
      }
    }
    text = guard.restore(text);
    return { role: String(segment.role || 'user').toLowerCase(), content: text };
  });
}

// ─── Config normalization & preset selection ────────────────────────────────

export interface OptimizationConfigInput {
  enabled?: boolean;
  apiPreset?: string;
  seamlessMode?: boolean;
  autoApply?: boolean;
  showDiff?: boolean;
  parallelMode?: boolean;
  ignoreMvuUpdate?: boolean;
  minLength?: number;
  maxOptimizations?: number;
  loopCount?: number;
  retryCount?: number;
  extractTags?: string;
  excludeTags?: string;
  extractRules?: readonly unknown[];
  excludeRules?: readonly unknown[];
  promptGroup?: readonly unknown[];
  promptPresets?: ReadonlyArray<{ name?: string; promptGroup?: readonly unknown[] }>;
  decisionGate?: Partial<DecisionGateConfig>;
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(numeric)));
}

function normalizeDecisionGateConfig(raw: unknown): DecisionGateConfig {
  const defaults = createDefaultDecisionGateSettings();
  if (!raw || typeof raw !== 'object') return defaults;
  const record = raw as Record<string, unknown>;
  const threshold = Number(record.threshold);
  return {
    enabled: record.enabled === true,
    provider: record.provider === 'siliconflow' ? 'siliconflow' : 'openrouter',
    apiKey: typeof record.apiKey === 'string' ? record.apiKey : defaults.apiKey,
    model: typeof record.model === 'string' && record.model.trim() ? record.model : DEFAULT_DECISION_GATE_CONFIG.model,
    siliconflowApiKey: typeof record.siliconflowApiKey === 'string' ? record.siliconflowApiKey : defaults.siliconflowApiKey,
    siliconflowModel:
      typeof record.siliconflowModel === 'string' && record.siliconflowModel.trim()
        ? record.siliconflowModel
        : DEFAULT_DECISION_GATE_CONFIG.siliconflowModel,
    threshold: Number.isFinite(threshold) ? threshold : defaults.threshold,
  };
}

function normalizePromptPresets(raw: unknown): ContentOptimizationPromptPreset[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const presets: ContentOptimizationPromptPreset[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    if (!name || name === DEFAULT_OPTIMIZATION_PRESET_NAME || seen.has(name)) continue;
    seen.add(name);
    presets.push({ name, promptGroup: normalizePromptGroup(record.promptGroup) });
  }
  return presets;
}

export function normalizeOptimizationConfig(raw?: OptimizationConfigInput | null): ContentOptimizationConfig {
  const record = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const minLengthRaw = Number(record.minLength);
  const minLength = Number.isFinite(minLengthRaw) && minLengthRaw > 0 ? Math.floor(minLengthRaw) : 100;
  const retryCountRaw = Number(record.retryCount);
  const retryCount = Number.isFinite(retryCountRaw) && retryCountRaw > 0 ? Math.max(1, Math.floor(retryCountRaw)) : 3;
  return {
    enabled: record.enabled === true,
    apiPreset: typeof record.apiPreset === 'string' ? record.apiPreset : '',
    seamlessMode: record.seamlessMode === undefined ? true : record.seamlessMode !== false,
    autoApply: record.autoApply === undefined ? true : record.autoApply !== false,
    showDiff: record.showDiff === undefined ? true : record.showDiff !== false,
    parallelMode: record.parallelMode === true,
    ignoreMvuUpdate: record.ignoreMvuUpdate === true,
    minLength,
    maxOptimizations: clampInteger(record.maxOptimizations, 10, 1, 100),
    loopCount: clampInteger(record.loopCount, 1, 1, 10),
    retryCount,
    extractTags: typeof record.extractTags === 'string' ? record.extractTags : '',
    excludeTags: typeof record.excludeTags === 'string' ? record.excludeTags : '',
    extractRules: normalizeRuleList(record.extractRules as readonly unknown[] | undefined, ''),
    excludeRules: normalizeRuleList(record.excludeRules as readonly unknown[] | undefined, ''),
    promptGroup: normalizePromptGroup(record.promptGroup),
    promptPresets: normalizePromptPresets(record.promptPresets),
    decisionGate: normalizeDecisionGateConfig(record.decisionGate),
  };
}

export interface ResolvedOptimizationPromptPreset {
  name: string;
  promptGroup: PromptSegment[];
}

/**
 * Resolves a prompt preset by name. Empty / `默认预设` / `默认` map to the active
 * `config.promptGroup`; an explicit unknown name returns null.
 */
export function resolveOptimizationPromptPreset(
  config: ContentOptimizationConfig,
  presetName?: string | null,
): ResolvedOptimizationPromptPreset | null {
  const name = String(presetName ?? '').trim();
  if (!name || name === DEFAULT_OPTIMIZATION_PRESET_NAME || name === '默认') {
    return { name: DEFAULT_OPTIMIZATION_PRESET_NAME, promptGroup: normalizePromptGroup(config.promptGroup) };
  }
  const matched = (config.promptPresets ?? []).find((preset) => preset.name.trim() === name);
  if (!matched) return null;
  return { name: matched.name, promptGroup: normalizePromptGroup(matched.promptGroup) };
}

// ─── Ports, events & result contracts ───────────────────────────────────────

export interface OptimizationAiMessage {
  role: string;
  content: string;
}

export interface OptimizationAiCompletionOptions {
  presetName?: string;
  signal?: AbortSignal | null;
  needsJsonFormat?: boolean;
  namespace?: string;
}

export interface OptimizationAiPort {
  complete(messages: OptimizationAiMessage[], options: OptimizationAiCompletionOptions): Promise<string>;
}

export interface OptimizationMessagePatch {
  mes: string;
  extra: Record<string, unknown>;
}

export interface OptimizationChatPort {
  getChatKey(): string;
  getMessages(): ChatMessage[];
  /** Must persist content + extra and resolve true only after persistence succeeded. */
  saveMessage(index: number, patch: OptimizationMessagePatch): Promise<boolean>;
}

export interface OptimizationDecisionGateOutcome {
  replace: boolean;
  choice?: string;
  goodProbability?: number;
  model?: string;
  disabled?: boolean;
  error?: string;
}

export interface OptimizationDecisionGatePort {
  judge(
    text: string,
    config: DecisionGateConfig,
    options: { signal?: AbortSignal | null },
  ): Promise<OptimizationDecisionGateOutcome>;
}

export interface OptimizationContextInput {
  messageIndex: number;
  content: string;
  chatKey: string;
  userMessage: string;
  config: ContentOptimizationConfig;
  signal?: AbortSignal | null;
}

export interface OptimizationContextProvider {
  gather(input: OptimizationContextInput): Promise<OptimizationPromptContext> | OptimizationPromptContext;
}

export type OptimizationRunStatus = 'ok' | 'noop' | 'skipped' | 'cancelled' | 'error';
export type OptimizationRunMode = 'manual' | 'auto' | 'preview' | 'parallel';

export type OptimizationProgressEventType =
  | 'started'
  | 'loop-started'
  | 'request-attempt'
  | 'request-retry'
  | 'response-received'
  | 'parsed'
  | 'parse-retry'
  | 'loop-completed'
  | 'decision-gate'
  | 'skipped'
  | 'applied'
  | 'undone'
  | 'candidate-started'
  | 'candidate-completed'
  | 'completed'
  | 'cancelled'
  | 'error';

export interface OptimizationProgressEvent {
  type: OptimizationProgressEventType;
  runId: string;
  mode?: OptimizationRunMode;
  messageIndex?: number;
  loop?: number;
  totalLoops?: number;
  attempt?: number;
  maxAttempts?: number;
  candidateName?: string;
  optimizationCount?: number;
  appliedCount?: number;
  failedCount?: number;
  changed?: boolean;
  status?: OptimizationRunStatus;
  error?: string;
  skipReason?: string;
  cancelled?: boolean;
  decision?: OptimizationDecisionGateOutcome;
  timestamp: number;
}

export type OptimizationProgressListener = (event: OptimizationProgressEvent) => void;

export interface ContentOptimizationRunResult extends ContentOptimizationResult {
  status: OptimizationRunStatus;
  runId: string;
  mode: OptimizationRunMode;
  messageIndex?: number;
  originalContent?: string;
  dryRun?: boolean;
  applied?: boolean;
  skipped?: boolean;
  skipReason?: string;
  changed?: boolean;
  requiresConfirmation?: boolean;
  targetChanged?: boolean;
  baseRecord?: OptimizationCacheRecord;
  processedRecord?: AutoChainProcessedRecord | null;
  decisionGate?: OptimizationDecisionGateOutcome;
  candidateName?: string;
}

export interface OptimizationMessageTarget {
  messageIndex: number;
  message: ChatMessage;
  messageId: unknown;
  swipeId: unknown;
  content: string;
  chatKey: string;
}

export interface OptimizationCandidateMetrics {
  originalLength: number;
  optimizedLength: number;
  characterDelta: number;
  optimizationCount: number;
  appliedCount: number;
  failedCount: number;
}

export interface OptimizationCandidateResult {
  name: string;
  apiPreset?: string;
  result: ContentOptimizationRunResult;
  optimizedContent: string;
  metrics: OptimizationCandidateMetrics;
  error?: string;
}

export interface ParallelOptimizationRequest {
  content?: string;
  messageIndex?: number;
  /** Saved prompt preset names to compare; falls back to all `config.promptPresets` or the active preset. */
  presetNames?: readonly string[];
  candidates?: ReadonlyArray<{ name: string; promptPresetName?: string; promptGroup?: readonly PromptSegment[]; apiPreset?: string }>;
  config?: OptimizationConfigInput;
  context?: OptimizationPromptContext;
  userMessage?: string;
  concurrency?: number;
  maxOptimizations?: number;
  apiPreset?: string;
  signal?: AbortSignal | null;
  onProgress?: OptimizationProgressListener;
}

export interface ParallelOptimizationResult {
  success: boolean;
  runId: string;
  status: OptimizationRunStatus;
  cancelled?: boolean;
  cancelReason?: string;
  error?: string;
  candidates: OptimizationCandidateResult[];
  messageIndex?: number;
}

export interface OptimizationContentRequest extends ContentOptimizationRequest {
  promptPresetName?: string;
  promptGroup?: readonly PromptSegment[];
  context?: OptimizationPromptContext;
  dryRun?: boolean;
  onProgress?: OptimizationProgressListener;
}

export interface OptimizeMessageOptions {
  config?: OptimizationConfigInput;
  userMessage?: string;
  context?: OptimizationPromptContext;
  promptPresetName?: string;
  apiPreset?: string;
  /** Write back immediately instead of returning a confirmation preview. */
  apply?: boolean;
  recordProcessed?: boolean;
  dryRun?: boolean;
  maxOptimizations?: number;
  signal?: AbortSignal | null;
  onProgress?: OptimizationProgressListener;
}

export interface AutoOptimizeOptions extends OptimizeMessageOptions {
  /** Override the config auto-write decision (`autoApply` / `seamlessMode`). */
  autoWrite?: boolean;
}

export interface ApplyOptimizationOptions {
  originalContent?: string;
  expected?: OptimizationMessageTarget | null;
  auto?: boolean;
  recordProcessed?: boolean;
  signal?: AbortSignal | null;
  onProgress?: OptimizationProgressListener;
}

export interface ApplyOptimizationResult {
  success: boolean;
  applied: boolean;
  messageIndex: number;
  content?: string;
  error?: string;
  targetChanged?: boolean;
  baseRecord?: OptimizationCacheRecord;
  processedRecord?: AutoChainProcessedRecord | null;
}

export interface UndoOptimizationResult {
  success: boolean;
  messageIndex: number;
  content?: string;
  originalContent?: string;
  error?: string;
  targetChanged?: boolean;
  removedProcessedCount?: number;
}

export interface ContentOptimizationServiceOptions {
  ai: OptimizationAiPort;
  chat?: OptimizationChatPort;
  cacheStore?: OptimizationCacheStore;
  contextProvider?: OptimizationContextProvider;
  decisionGate?: OptimizationDecisionGatePort;
  defaultConfig?: OptimizationConfigInput;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  progressListeners?: OptimizationProgressListener[];
  generateRunId?: () => string;
}

// ─── Internal helpers ───────────────────────────────────────────────────────

class OptimizationRetryExhaustedError extends Error {
  readonly retryExhausted = true;
  constructor(message: string) {
    super(message);
    this.name = 'OptimizationRetryExhaustedError';
  }
}

interface ActiveRun {
  runId: string;
  controller: AbortController;
  mode: OptimizationRunMode;
  cancelled: boolean;
  cancelReason?: string;
}

interface RunMeta {
  messageIndex?: number;
  originalContent?: string;
}

interface RunContext {
  runId: string;
  mode: OptimizationRunMode;
  signal: AbortSignal;
  meta: RunMeta;
  isCancelled(): boolean;
  cancelReason(): string;
}

interface ApplyToTargetOptions extends ApplyOptimizationOptions {
  runId?: string;
  mode?: OptimizationRunMode;
}

interface ApplyToTargetOutcome {
  success: boolean;
  content?: string;
  error?: string;
  targetChanged?: boolean;
  baseRecord?: OptimizationCacheRecord;
  processedRecord?: AutoChainProcessedRecord | null;
}

interface RunLoopsParams {
  content: string;
  config: ContentOptimizationConfig;
  context: OptimizationPromptContext;
  promptGroup?: PromptSegment[];
  promptPresetName?: string;
  apiPreset?: string;
  maxOptimizations?: number;
  onProgress?: OptimizationProgressListener;
  candidateName?: string;
}

const PROMPT_CONTEXT_KEYS: readonly (keyof OptimizationPromptContext)[] = [
  'worldbook',
  'summaryIndex',
  'previousPlot',
  'recentMessages',
  'userMessage',
  'userDescription',
  'characterDescription',
  'transformTemplate',
];

export function mergePromptContext(
  ...layers: Array<OptimizationPromptContext | null | undefined>
): OptimizationPromptContext {
  const result: OptimizationPromptContext = {};
  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') continue;
    for (const key of PROMPT_CONTEXT_KEYS) {
      const value = layer[key];
      if (value !== undefined) (result as Record<string, unknown>)[key] = value;
    }
  }
  return result;
}

export function buildRecentAiContext(messages: readonly ChatMessage[] | null | undefined): string {
  const chat = Array.isArray(messages) ? messages : [];
  const lines = chat
    .filter((message) => isAiFloor(message))
    .slice(-10)
    .map((message) => `assistant："${typeof message.mes === 'string' ? message.mes : ''}"`)
    .join('\n');
  return lines ? `以下是前文的故事发展（AI输出）：\n${lines}` : '';
}

function findNearestUserMessage(messages: readonly ChatMessage[] | null | undefined, messageIndex: number): string {
  const chat = Array.isArray(messages) ? messages : [];
  for (let index = messageIndex - 1; index >= 0; index -= 1) {
    const message = chat[index];
    if (message && message.is_user) return typeof message.mes === 'string' ? message.mes : String(message.mes ?? '');
  }
  return '';
}

function extractAbortReasonMessage(signal: AbortSignal): string {
  try {
    const reason = getAbortReason(signal);
    if (typeof reason === 'string' && reason) return reason;
    if (reason instanceof Error && reason.message) return reason.message;
    const message = (reason as { message?: unknown } | null)?.message;
    if (typeof message === 'string' && message) return message;
  } catch {
    // Fall through to default reason.
  }
  return DEFAULT_OPTIMIZATION_CANCEL_REASON;
}

export function computeOptimizationContentHash(content: unknown): string {
  const text = typeof content === 'string' ? content : String(content ?? '');
  return sha256Hex(stripMvuUpdateBlocks(text));
}

function buildCandidateMetrics(originalContent: string, result: ContentOptimizationRunResult): OptimizationCandidateMetrics {
  const optimized = typeof result.optimizedContent === 'string' ? result.optimizedContent : originalContent;
  return {
    originalLength: originalContent.length,
    optimizedLength: optimized.length,
    characterDelta: optimized.length - originalContent.length,
    optimizationCount: result.optimizations?.length ?? 0,
    appliedCount: result.appliedCount ?? 0,
    failedCount: result.failedCount ?? 0,
  };
}

// ─── Service ────────────────────────────────────────────────────────────────

export class ContentOptimizationService {
  private readonly ai: OptimizationAiPort;
  private readonly chat?: OptimizationChatPort;
  private readonly cacheStore: OptimizationCacheStore;
  private readonly contextProvider?: OptimizationContextProvider;
  private readonly decisionGate?: OptimizationDecisionGatePort;
  private readonly defaultConfigInput?: OptimizationConfigInput;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  private readonly progressListeners: OptimizationProgressListener[] = [];
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly trackedControllers = new Set<AbortController>();
  private readonly generateRunIdFn?: () => string;
  private runCounter = 0;

  constructor(options: ContentOptimizationServiceOptions) {
    this.ai = options.ai;
    this.chat = options.chat;
    this.cacheStore = options.cacheStore ?? new OptimizationCacheStore();
    this.contextProvider = options.contextProvider;
    this.decisionGate = options.decisionGate;
    this.defaultConfigInput = options.defaultConfig;
    this.nowFn = options.now ?? Date.now;
    this.sleepFn = options.sleep ?? abortableDelay;
    this.generateRunIdFn = options.generateRunId;
    if (Array.isArray(options.progressListeners)) {
      this.progressListeners.push(...options.progressListeners);
    }
  }

  // ── Progress / cancellation ───────────────────────────────────────────────

  onProgress(listener: OptimizationProgressListener): () => void {
    this.progressListeners.push(listener);
    return () => {
      const index = this.progressListeners.indexOf(listener);
      if (index >= 0) this.progressListeners.splice(index, 1);
    };
  }

  isRunning(): boolean {
    return this.activeRuns.size > 0;
  }

  getActiveRunCount(): number {
    return this.activeRuns.size;
  }

  cancel(reason = DEFAULT_OPTIMIZATION_CANCEL_REASON): { cancelled: true; reason: string; abortedRuns: number } {
    const runs = Array.from(this.activeRuns.values());
    for (const run of runs) {
      run.cancelled = true;
      run.cancelReason = reason;
      try {
        run.controller.abort(createAbortError(reason));
      } catch {
        // Abort failures must not block cancelling remaining runs.
      }
    }
    for (const controller of Array.from(this.trackedControllers)) {
      try {
        controller.abort(createAbortError(reason));
      } catch {
        // Best effort for externally tracked requests.
      }
    }
    return { cancelled: true, reason, abortedRuns: runs.length };
  }

  /** Tracks an external request (e.g. decision gate) so `cancel()` aborts it too. */
  trackAbort(): { signal: AbortSignal; release: () => void } {
    const controller = new AbortController();
    this.trackedControllers.add(controller);
    return {
      signal: controller.signal,
      release: () => {
        this.trackedControllers.delete(controller);
      },
    };
  }

  private emitProgress(event: Omit<OptimizationProgressEvent, 'timestamp'>, extraListener?: OptimizationProgressListener): void {
    const payload: OptimizationProgressEvent = { ...event, timestamp: this.nowFn() };
    const listeners = extraListener ? [...this.progressListeners, extraListener] : [...this.progressListeners];
    for (const listener of listeners) {
      try {
        listener(payload);
      } catch (error) {
        logDebug('[正文优化] 进度事件监听器异常:', error);
      }
    }
  }

  private nextRunId(): string {
    this.runCounter += 1;
    if (this.generateRunIdFn) {
      try {
        const custom = String(this.generateRunIdFn() ?? '');
        if (custom) return custom;
      } catch {
        // Fall through to generated id.
      }
    }
    return `opt_${this.nowFn().toString(36)}_${this.runCounter}`;
  }

  private createRunContext(
    mode: OptimizationRunMode,
    externalSignal: AbortSignal | null | undefined,
    messageIndex?: number,
  ): { ctx: RunContext; cleanup: () => void } {
    const runId = this.nextRunId();
    const controller = new AbortController();
    const run: ActiveRun = { runId, controller, mode, cancelled: false };
    this.activeRuns.set(runId, run);
    const signal = combineAbortSignals([externalSignal ?? null, controller.signal]);
    const meta: RunMeta = { messageIndex };
    const ctx: RunContext = {
      runId,
      mode,
      signal,
      meta,
      isCancelled: () => run.cancelled || signal.aborted,
      cancelReason: () => {
        if (run.cancelled && run.cancelReason) return run.cancelReason;
        if (signal.aborted) return extractAbortReasonMessage(signal);
        return DEFAULT_OPTIMIZATION_CANCEL_REASON;
      },
    };
    return {
      ctx,
      cleanup: () => {
        this.activeRuns.delete(runId);
      },
    };
  }

  private isCancellationError(error: unknown, ctx: RunContext): boolean {
    if (ctx.isCancelled()) return true;
    if (isAbortError(error)) return true;
    return error instanceof Error && error.message === CANCEL_ERROR_MESSAGE;
  }

  private assertNotCancelled(ctx: RunContext): void {
    if (ctx.isCancelled()) throw createAbortError(ctx.cancelReason());
  }

  private sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
    try {
      return Promise.resolve(this.sleepFn(ms, signal));
    } catch {
      return Promise.resolve();
    }
  }

  private async executeRun(
    mode: OptimizationRunMode,
    options: { signal?: AbortSignal | null; messageIndex?: number; onProgress?: OptimizationProgressListener } | undefined,
    runner: (ctx: RunContext) => Promise<ContentOptimizationRunResult>,
  ): Promise<ContentOptimizationRunResult> {
    const { ctx, cleanup } = this.createRunContext(mode, options?.signal, options?.messageIndex);
    const onProgress = options?.onProgress;
    this.emitProgress({ type: 'started', runId: ctx.runId, mode, messageIndex: ctx.meta.messageIndex }, onProgress);
    try {
      this.assertNotCancelled(ctx);
      const result = await runner(ctx);
      this.emitProgress({
        type: result.cancelled ? 'cancelled' : 'completed',
        runId: ctx.runId,
        mode,
        messageIndex: ctx.meta.messageIndex,
        status: result.status,
        appliedCount: result.appliedCount,
        failedCount: result.failedCount,
        changed: result.applied === true || result.changed === true,
        error: result.error,
        cancelled: result.cancelled,
        skipReason: result.skipReason,
      }, onProgress);
      return result;
    } catch (error) {
      if (this.isCancellationError(error, ctx)) {
        const reason = ctx.cancelReason();
        logDebug('[正文优化] 运行已取消:', reason);
        this.emitProgress({ type: 'cancelled', runId: ctx.runId, mode, messageIndex: ctx.meta.messageIndex, status: 'cancelled', cancelled: true, error: reason }, onProgress);
        return {
          success: false,
          status: 'cancelled',
          cancelled: true,
          cancelReason: reason,
          error: reason,
          runId: ctx.runId,
          mode,
          messageIndex: ctx.meta.messageIndex,
          originalContent: ctx.meta.originalContent,
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      logWarn('[正文优化] 运行异常:', error);
      this.emitProgress({ type: 'error', runId: ctx.runId, mode, messageIndex: ctx.meta.messageIndex, status: 'error', error: message }, onProgress);
      return {
        success: false,
        status: 'error',
        error: message,
        runId: ctx.runId,
        mode,
        messageIndex: ctx.meta.messageIndex,
        originalContent: ctx.meta.originalContent,
      };
    } finally {
      cleanup();
    }
  }

  private skipResult(
    ctx: RunContext,
    partial: { skipReason: string; success?: boolean; error?: string },
  ): ContentOptimizationRunResult {
    return {
      success: partial.success !== undefined ? partial.success : false,
      status: 'skipped',
      skipped: true,
      skipReason: partial.skipReason,
      error: partial.error,
      runId: ctx.runId,
      mode: ctx.mode,
      messageIndex: ctx.meta.messageIndex,
      originalContent: ctx.meta.originalContent,
    };
  }

  // ── Chat target / base cache ──────────────────────────────────────────────

  private safeChatKey(chat: OptimizationChatPort | undefined = this.chat): string {
    if (!chat) return '';
    try {
      return String(chat.getChatKey() ?? '');
    } catch {
      return '';
    }
  }

  captureTarget(messageIndex: number): OptimizationMessageTarget | null {
    const chat = this.chat;
    if (!chat) return null;
    const messages = chat.getMessages();
    const message = messages?.[messageIndex];
    if (!message || typeof message !== 'object') return null;
    return {
      messageIndex,
      message,
      messageId: message.message_id,
      swipeId: message.swipe_id,
      content: typeof message.mes === 'string' ? message.mes : String(message.mes ?? ''),
      chatKey: this.safeChatKey(chat),
    };
  }

  private isTargetCurrent(target: OptimizationMessageTarget | null | undefined): boolean {
    if (!target || !this.chat) return false;
    const message = this.chat.getMessages()?.[target.messageIndex];
    if (!message || message !== target.message) return false;
    if (message.message_id !== target.messageId || message.swipe_id !== target.swipeId) return false;
    const content = typeof message.mes === 'string' ? message.mes : String(message.mes ?? '');
    return content === target.content && this.safeChatKey(this.chat) === target.chatKey;
  }

  private findAppendedTail(target: OptimizationMessageTarget | null | undefined): string | null {
    if (!target || !this.chat) return null;
    const message = this.chat.getMessages()?.[target.messageIndex];
    if (!message || message !== target.message) return null;
    if (message.message_id !== target.messageId || message.swipe_id !== target.swipeId) return null;
    if (this.safeChatKey(this.chat) !== target.chatKey) return null;
    const current = typeof message.mes === 'string' ? message.mes : '';
    const base = target.content.trimEnd();
    if (!base || current.length <= base.length || !current.startsWith(base)) return null;
    const tail = current.slice(base.length);
    if (!/^\s/.test(tail) || !tail.trim()) return null;
    return stripMvuUpdateBlocks(tail) === '' ? tail : null;
  }

  private isTargetUsable(target: OptimizationMessageTarget | null | undefined): boolean {
    return this.isTargetCurrent(target) || this.findAppendedTail(target) !== null;
  }

  private isBaseInCurrentChat(record: OptimizationCacheRecord | null | undefined): boolean {
    const chatKey = record?.chatKey;
    if (!chatKey) return true;
    return String(chatKey) === this.safeChatKey();
  }

  getLastOptimizationBase(): OptimizationCacheRecord | null {
    try {
      const cached = this.cacheStore.loadBase();
      if (cached?.baseContent && this.isBaseInCurrentChat(cached)) return cached;
    } catch (error) {
      logDebug('[正文优化] 读取正文优化基础缓存失败:', error);
    }
    return null;
  }

  setLastOptimizationBase(
    payload: { messageIndex?: number; messageId?: string | number | null; baseContent?: string; chatKey?: string } = {},
  ): OptimizationCacheRecord {
    const record: OptimizationCacheRecord = {
      messageIndex: Number.isInteger(payload.messageIndex) ? (payload.messageIndex as number) : -1,
      messageId: (payload.messageId ?? null) as unknown as string,
      baseContent: typeof payload.baseContent === 'string' ? payload.baseContent : '',
      chatKey: String(payload.chatKey ?? this.safeChatKey() ?? ''),
      updatedAt: this.nowFn(),
    };
    this.cacheStore.saveBase(record);
    return record;
  }

  getOriginalContent(messageIndex: number): string | null {
    const messages = this.chat ? this.chat.getMessages() ?? [] : [];
    const base = this.getLastOptimizationBase();
    if (base?.baseContent) {
      const baseMessageId = (base as { messageId?: unknown }).messageId;
      // Never fall back to a bare floor index: deleting floors shifts indices.
      if (baseMessageId !== null && baseMessageId !== undefined) {
        const matchedIndex = messages.findIndex((message) => isAiFloor(message) && message.message_id === baseMessageId);
        if (matchedIndex === messageIndex) return base.baseContent;
      }
    }
    const message = messages?.[messageIndex];
    if (!message) return null;
    const extra = message.extra && typeof message.extra === 'object' ? message.extra : {};
    const original = extra._acu_original_content;
    return typeof original === 'string' && original ? original : null;
  }

  computeAutoContentHash(content: unknown): string {
    return computeOptimizationContentHash(content);
  }

  shouldSkipDuplicateAutoOptimization(messageId: unknown, content: unknown): boolean {
    if (messageId === null || messageId === undefined) return false;
    if (typeof content !== 'string' || content.length === 0) return false;
    try {
      const entry = this.cacheStore.findProcessed(
        'content_replacement',
        messageId as string | number,
        this.safeChatKey(),
      );
      if (!entry?.contentHash) return false;
      return entry.contentHash === this.computeAutoContentHash(content);
    } catch (error) {
      // Fail-open: cache problems must not silently skip content replacement.
      logDebug('[正文优化] 读取自动替换已处理集合失败，按放行处理:', error);
      return false;
    }
  }

  recordAutoOptimizationProcessed(payload: {
    messageIndex?: number;
    messageId?: string | number | null;
    content?: string;
    chatKey?: string;
  } = {}): AutoChainProcessedRecord | null {
    const messageId = payload.messageId;
    if (messageId === null || messageId === undefined) return null;
    const content = typeof payload.content === 'string' ? payload.content : '';
    if (!content) return null;
    try {
      return this.cacheStore.recordProcessed('content_replacement', {
        messageIndex: Number.isInteger(payload.messageIndex) ? (payload.messageIndex as number) : -1,
        messageId,
        contentHash: this.computeAutoContentHash(content),
        chatKey: String(payload.chatKey ?? this.safeChatKey() ?? ''),
        updatedAt: this.nowFn(),
      });
    } catch (error) {
      logDebug('[正文优化] 登记自动替换已处理记录失败:', error);
      return null;
    }
  }

  // ── Context ───────────────────────────────────────────────────────────────

  private async gatherContext(
    ctx: RunContext,
    input: {
      messageIndex: number;
      content: string;
      userMessage: string;
      config: ContentOptimizationConfig;
      chatKey: string;
      messages: ChatMessage[];
      override?: OptimizationPromptContext;
      explicitUserMessage?: string;
    },
  ): Promise<OptimizationPromptContext> {
    let gathered: OptimizationPromptContext = {};
    if (this.contextProvider) {
      try {
        gathered = (await this.contextProvider.gather({
          messageIndex: input.messageIndex,
          content: input.content,
          chatKey: input.chatKey,
          userMessage: input.userMessage,
          config: input.config,
          signal: ctx.signal,
        })) ?? {};
      } catch (error) {
        if (this.isCancellationError(error, ctx)) throw error;
        logWarn('[正文优化] 收集占位符上下文失败，使用默认上下文:', error);
      }
    }
    this.assertNotCancelled(ctx);
    const defaults: OptimizationPromptContext = {
      userMessage: input.userMessage,
      recentMessages: buildRecentAiContext(input.messages),
    };
    const explicit: OptimizationPromptContext = { ...(input.override ?? {}) };
    if (input.explicitUserMessage !== undefined) explicit.userMessage = input.explicitUserMessage;
    return mergePromptContext(defaults, gathered, explicit);
  }

  // ── AI transport / single round ───────────────────────────────────────────

  private async requestCompletion(
    ctx: RunContext,
    messages: OptimizationAiMessage[],
    completionOptions: OptimizationAiCompletionOptions,
    opts: {
      maxAttempts: number;
      currentLoop: number;
      totalLoops: number;
      onProgress?: OptimizationProgressListener;
      candidateName?: string;
    },
  ): Promise<string> {
    const maxAttempts = Math.max(1, Math.floor(Number(opts.maxAttempts) || 1));
    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      this.assertNotCancelled(ctx);
      this.emitProgress({
        type: 'request-attempt',
        runId: ctx.runId,
        mode: ctx.mode,
        messageIndex: ctx.meta.messageIndex,
        loop: opts.currentLoop,
        totalLoops: opts.totalLoops,
        attempt,
        maxAttempts,
        candidateName: opts.candidateName,
      }, opts.onProgress);
      try {
        const response = await this.ai.complete(messages, completionOptions);
        this.assertNotCancelled(ctx);
        if (response) {
          this.emitProgress({
            type: 'response-received',
            runId: ctx.runId,
            mode: ctx.mode,
            messageIndex: ctx.meta.messageIndex,
            loop: opts.currentLoop,
            totalLoops: opts.totalLoops,
            attempt,
            maxAttempts,
            candidateName: opts.candidateName,
          }, opts.onProgress);
          return response;
        }
        lastError = new Error('AI API 返回空响应');
        logDebug(`[正文优化] API返回空响应，尝试 ${attempt}/${maxAttempts}`);
      } catch (error) {
        if (this.isCancellationError(error, ctx)) throw error;
        lastError = error instanceof Error ? error : new Error(String(error));
        logWarn(`[正文优化] API调用失败 (尝试 ${attempt}/${maxAttempts}):`, error);
      }
      if (attempt < maxAttempts) {
        const delayMs = Math.min(1000 * Math.pow(2, attempt - 1), 10000);
        this.emitProgress({
          type: 'request-retry',
          runId: ctx.runId,
          mode: ctx.mode,
          messageIndex: ctx.meta.messageIndex,
          loop: opts.currentLoop,
          totalLoops: opts.totalLoops,
          attempt,
          maxAttempts,
          error: lastError?.message,
          candidateName: opts.candidateName,
        }, opts.onProgress);
        await this.sleep(delayMs, ctx.signal);
        this.assertNotCancelled(ctx);
      }
    }
    throw new OptimizationRetryExhaustedError(
      lastError ? lastError.message : 'API调用失败，已达到最大重试次数',
    );
  }

  private async runSingleRound(
    ctx: RunContext,
    params: {
      content: string;
      config: ContentOptimizationConfig;
      promptGroup: PromptSegment[];
      context: OptimizationPromptContext;
      apiPreset: string;
      maxOptimizations: number;
      currentLoop: number;
      totalLoops: number;
      onProgress?: OptimizationProgressListener;
      candidateName?: string;
    },
  ): Promise<ContentOptimizationRunResult> {
    const base = {
      runId: ctx.runId,
      mode: ctx.mode,
      messageIndex: ctx.meta.messageIndex,
      originalContent: params.content,
      candidateName: params.candidateName,
    };
    const messages = buildOptimizationPromptMessages({
      content: params.content,
      config: params.config,
      promptGroup: params.promptGroup,
      context: params.context,
      maxOptimizations: params.maxOptimizations,
    });
    const maxRetries = params.config.retryCount;
    const completionOptions: OptimizationAiCompletionOptions = {
      presetName: params.apiPreset || undefined,
      signal: ctx.signal,
      needsJsonFormat: true,
      namespace: 'content-replace',
    };

    let currentResponse: string;
    try {
      currentResponse = await this.requestCompletion(ctx, messages, completionOptions, {
        maxAttempts: maxRetries,
        currentLoop: params.currentLoop,
        totalLoops: params.totalLoops,
        onProgress: params.onProgress,
        candidateName: params.candidateName,
      });
    } catch (error) {
      if (this.isCancellationError(error, ctx)) throw error;
      if (error instanceof OptimizationRetryExhaustedError) {
        logWarn(`[正文优化] 所有重试均失败 (${maxRetries}次)`);
        return { ...base, success: false, status: 'error', error: error.message, retryExhausted: true };
      }
      throw error;
    }

    let parseLastError: Error | null = null;
    for (let parseAttempt = 1; parseAttempt <= maxRetries; parseAttempt += 1) {
      this.assertNotCancelled(ctx);
      try {
        const parsed = parseOptimizationResponse(currentResponse, params.maxOptimizations);
        if (!parsed.success) {
          const failure = parsed as { error?: string };
          throw new Error(failure.error || '解析失败');
        }
        this.emitProgress({
          type: 'parsed',
          runId: ctx.runId,
          mode: ctx.mode,
          messageIndex: ctx.meta.messageIndex,
          loop: params.currentLoop,
          totalLoops: params.totalLoops,
          optimizationCount: parsed.optimizations.length,
          candidateName: params.candidateName,
        }, params.onProgress);
        const exclusion = filterOptimizationsByExcludeRules(params.content, parsed.optimizations, {
          excludeRules: params.config.excludeRules,
          excludeTags: params.config.excludeTags,
        });
        if (exclusion.dropped.length > 0) {
          logDebug(`[正文优化] 循环 ${params.currentLoop}/${params.totalLoops} 有 ${exclusion.dropped.length} 个优化项命中标签排除规则，已按写回保护丢弃`);
        }
        const applied = applyOptimizationsWithStats(params.content, exclusion.kept, {
          excludeRules: params.config.excludeRules,
          excludeTags: params.config.excludeTags,
          alreadyFiltered: true,
        });
        if (exclusion.kept.length > 0 && applied.appliedCount === 0) {
          if (exclusion.dropped.length > 0) {
            return {
              ...base,
              success: true,
              status: 'noop',
              noOp: true,
              optimizations: [],
              summary: parsed.summary,
              optimizedContent: params.content,
              appliedCount: 0,
              failedCount: applied.failedCount,
              changed: false,
            };
          }
          logWarn(`[正文优化] 循环 ${params.currentLoop}/${params.totalLoops} 没有可应用的优化项，放弃本轮写回`);
          return {
            ...base,
            success: false,
            status: 'noop',
            noOp: true,
            error: 'AI 返回的优化建议均未匹配到正文',
            failedCount: applied.failedCount,
            optimizations: exclusion.kept,
            summary: parsed.summary,
          };
        }
        const hasChanges = applied.appliedCount > 0 && applied.content !== params.content;
        return {
          ...base,
          success: true,
          status: hasChanges ? 'ok' : 'noop',
          noOp: hasChanges ? undefined : true,
          optimizations: exclusion.kept,
          summary: parsed.summary,
          optimizedContent: applied.content,
          appliedCount: applied.appliedCount,
          failedCount: applied.failedCount,
          changed: hasChanges,
        };
      } catch (error) {
        if (this.isCancellationError(error, ctx)) throw error;
        parseLastError = error instanceof Error ? error : new Error(String(error));
        logWarn(`[正文优化] 解析/应用失败 (尝试 ${parseAttempt}/${maxRetries}):`, error);
        if (parseAttempt >= maxRetries) break;
        const delayMs = Math.min(1000 * Math.pow(2, parseAttempt - 1), 10000);
        this.emitProgress({
          type: 'parse-retry',
          runId: ctx.runId,
          mode: ctx.mode,
          messageIndex: ctx.meta.messageIndex,
          loop: params.currentLoop,
          totalLoops: params.totalLoops,
          attempt: parseAttempt,
          maxAttempts: maxRetries,
          error: parseLastError.message,
          candidateName: params.candidateName,
        }, params.onProgress);
        await this.sleep(delayMs, ctx.signal);
        this.assertNotCancelled(ctx);
        try {
          this.emitProgress({
            type: 'request-attempt',
            runId: ctx.runId,
            mode: ctx.mode,
            messageIndex: ctx.meta.messageIndex,
            loop: params.currentLoop,
            totalLoops: params.totalLoops,
            attempt: parseAttempt + 1,
            maxAttempts: maxRetries,
            candidateName: params.candidateName,
          }, params.onProgress);
          const retryText = await this.ai.complete(messages, completionOptions);
          this.assertNotCancelled(ctx);
          if (!retryText) throw new Error('重试请求未返回有效内容');
          currentResponse = retryText;
          this.emitProgress({
            type: 'response-received',
            runId: ctx.runId,
            mode: ctx.mode,
            messageIndex: ctx.meta.messageIndex,
            loop: params.currentLoop,
            totalLoops: params.totalLoops,
            attempt: parseAttempt + 1,
            maxAttempts: maxRetries,
            candidateName: params.candidateName,
          }, params.onProgress);
        } catch (retryError) {
          if (this.isCancellationError(retryError, ctx)) throw retryError;
          parseLastError = retryError instanceof Error ? retryError : new Error(String(retryError));
          logWarn(`[正文优化] 解析失败后的重新请求失败 (尝试 ${parseAttempt + 1}/${maxRetries}):`, retryError);
          if (parseAttempt >= maxRetries - 1) break;
        }
      }
    }
    return { ...base, success: false, status: 'error', error: parseLastError?.message || '解析失败' };
  }

  private async runOptimizationLoops(ctx: RunContext, params: RunLoopsParams): Promise<ContentOptimizationRunResult> {
    const base = {
      runId: ctx.runId,
      mode: ctx.mode,
      messageIndex: ctx.meta.messageIndex,
      originalContent: params.content,
      candidateName: params.candidateName,
    };
    let promptGroup = params.promptGroup;
    if (!promptGroup) {
      const resolved = resolveOptimizationPromptPreset(params.config, params.promptPresetName);
      if (!resolved) {
        const error = `未找到正文优化预设：${params.promptPresetName}`;
        return { ...base, success: false, status: 'error', error };
      }
      promptGroup = resolved.promptGroup;
    }

    const loopCount = params.config.loopCount;
    const apiPreset = params.apiPreset ?? params.config.apiPreset ?? '';
    const maxOptimizations = params.maxOptimizations ?? params.config.maxOptimizations;
    let currentContent = params.content;
    let finalOptimizedContent = params.content;
    let totalOptimizations: ContentOptimizationItem[] = [];
    let totalApplied = 0;
    let totalFailed = 0;
    let lastSummary = '';

    for (let loop = 1; loop <= loopCount; loop += 1) {
      this.assertNotCancelled(ctx);
      this.emitProgress({
        type: 'loop-started',
        runId: ctx.runId,
        mode: ctx.mode,
        messageIndex: ctx.meta.messageIndex,
        loop,
        totalLoops: loopCount,
        candidateName: params.candidateName,
      }, params.onProgress);
      const result = await this.runSingleRound(ctx, {
        content: currentContent,
        config: params.config,
        promptGroup,
        context: params.context,
        apiPreset,
        maxOptimizations,
        currentLoop: loop,
        totalLoops: loopCount,
        onProgress: params.onProgress,
        candidateName: params.candidateName,
      });
      this.assertNotCancelled(ctx);

      if (!result.success) {
        if (loop === 1) return result;
        logDebug(`[正文优化] 第 ${loop} 轮优化失败，保留之前轮次的结果:`, result.error);
        this.emitProgress({
          type: 'loop-completed',
          runId: ctx.runId,
          mode: ctx.mode,
          messageIndex: ctx.meta.messageIndex,
          loop,
          totalLoops: loopCount,
          changed: false,
          appliedCount: result.appliedCount,
          failedCount: result.failedCount,
          error: result.error,
          candidateName: params.candidateName,
        }, params.onProgress);
        break;
      }
      const optimizations = result.optimizations ?? [];
      if (optimizations.length === 0) {
        if (loop === 1) return { ...result, noOp: true, status: 'noop', changed: false };
        this.emitProgress({
          type: 'loop-completed',
          runId: ctx.runId,
          mode: ctx.mode,
          messageIndex: ctx.meta.messageIndex,
          loop,
          totalLoops: loopCount,
          changed: false,
          candidateName: params.candidateName,
        }, params.onProgress);
        break;
      }
      if (result.optimizedContent === currentContent) {
        if (totalOptimizations.length === 0) {
          return {
            ...result,
            success: true,
            status: 'noop',
            noOp: true,
            changed: false,
            optimizedContent: currentContent,
            appliedCount: 0,
          };
        }
        this.emitProgress({
          type: 'loop-completed',
          runId: ctx.runId,
          mode: ctx.mode,
          messageIndex: ctx.meta.messageIndex,
          loop,
          totalLoops: loopCount,
          changed: false,
          candidateName: params.candidateName,
        }, params.onProgress);
        break;
      }
      totalOptimizations = totalOptimizations.concat(optimizations);
      totalApplied += result.appliedCount ?? 0;
      totalFailed += result.failedCount ?? 0;
      lastSummary = result.summary ?? '';
      finalOptimizedContent = result.optimizedContent as string;
      currentContent = finalOptimizedContent;
      this.emitProgress({
        type: 'loop-completed',
        runId: ctx.runId,
        mode: ctx.mode,
        messageIndex: ctx.meta.messageIndex,
        loop,
        totalLoops: loopCount,
        optimizationCount: optimizations.length,
        appliedCount: result.appliedCount,
        failedCount: result.failedCount,
        changed: true,
        candidateName: params.candidateName,
      }, params.onProgress);
    }

    if (totalOptimizations.length === 0) {
      return {
        ...base,
        success: true,
        status: 'noop',
        noOp: true,
        optimizations: [],
        summary: lastSummary,
        optimizedContent: params.content,
        appliedCount: 0,
        failedCount: totalFailed,
        changed: false,
      };
    }
    const summary = loopCount === 1 ? lastSummary : `共 ${loopCount} 轮优化，累计 ${totalOptimizations.length} 处改进`;
    return {
      ...base,
      success: true,
      status: 'ok',
      optimizations: totalOptimizations,
      summary,
      optimizedContent: finalOptimizedContent,
      appliedCount: totalApplied,
      failedCount: totalFailed,
      changed: true,
    };
  }

  // ── Public content API ────────────────────────────────────────────────────

  optimizeContent(
    request: OptimizationContentRequest,
    options: { dryRun?: boolean; onProgress?: OptimizationProgressListener } = {},
  ): Promise<ContentOptimizationRunResult> {
    const config = normalizeOptimizationConfig(request.config ?? this.defaultConfigInput);
    const dryRun = request.dryRun === true || options.dryRun === true;
    const onProgress = request.onProgress ?? options.onProgress;
    return this.executeRun(dryRun ? 'preview' : 'manual', { signal: request.signal, onProgress }, async (ctx) => {
      const content = typeof request.content === 'string' ? request.content : String(request.content ?? '');
      ctx.meta.originalContent = content;
      const context = mergePromptContext({ userMessage: request.userMessage ?? '' }, request.context);
      const maxOptimizations = request.maxLength ?? config.maxOptimizations;
      const apiPreset = request.apiPreset ?? config.apiPreset ?? '';
      let promptGroup: PromptSegment[] | undefined;
      if (request.promptGroup) {
        promptGroup = normalizePromptGroup(request.promptGroup);
      } else {
        const resolved = resolveOptimizationPromptPreset(config, request.promptPresetName);
        if (!resolved) {
          return {
            success: false,
            status: 'error',
            error: `未找到正文优化预设：${request.promptPresetName}`,
            runId: ctx.runId,
            mode: ctx.mode,
            messageIndex: ctx.meta.messageIndex,
            originalContent: content,
          };
        }
        promptGroup = resolved.promptGroup;
      }
      const currentLoop = request.currentLoop ?? 1;
      const totalLoops = request.totalLoops ?? config.loopCount;
      this.emitProgress({
        type: 'loop-started',
        runId: ctx.runId,
        mode: ctx.mode,
        messageIndex: ctx.meta.messageIndex,
        loop: currentLoop,
        totalLoops,
      }, onProgress);
      const result = await this.runSingleRound(ctx, {
        content,
        config,
        promptGroup,
        context,
        apiPreset,
        maxOptimizations,
        currentLoop,
        totalLoops,
        onProgress,
      });
      return { ...result, dryRun: dryRun || undefined, originalContent: content };
    });
  }

  optimizeMessage(messageIndex: number, options: OptimizeMessageOptions = {}): Promise<ContentOptimizationRunResult> {
    const dryRun = options.dryRun === true;
    const mode: OptimizationRunMode = dryRun ? 'preview' : 'manual';
    const config = normalizeOptimizationConfig(options.config ?? this.defaultConfigInput);
    return this.executeRun(mode, { signal: options.signal, messageIndex, onProgress: options.onProgress }, async (ctx) => {
      if (!config.enabled && !dryRun) {
        return this.skipResult(ctx, { skipReason: 'disabled', error: '正文优化功能未启用' });
      }
      const chat = this.chat;
      if (!chat) return this.skipResult(ctx, { skipReason: 'chat_unavailable', error: '聊天接口不可用' });
      const messages = chat.getMessages();
      const message = messages?.[messageIndex];
      if (!message) return this.skipResult(ctx, { skipReason: 'missing_message', error: '消息不存在' });
      if (message.is_user) return this.skipResult(ctx, { skipReason: 'user_message', error: '无法优化用户消息' });
      const content = typeof message.mes === 'string' ? message.mes : String(message.mes ?? '');
      ctx.meta.originalContent = content;
      const target = this.captureTarget(messageIndex);
      if (!target) return this.skipResult(ctx, { skipReason: 'missing_message', error: '消息不存在' });
      const chatKey = this.safeChatKey(chat);
      const userMessage = options.userMessage !== undefined ? options.userMessage : findNearestUserMessage(messages, messageIndex);
      const context = await this.gatherContext(ctx, {
        messageIndex,
        content,
        userMessage,
        config,
        chatKey,
        messages,
        override: options.context,
        explicitUserMessage: options.userMessage,
      });
      const result = await this.runOptimizationLoops(ctx, {
        content,
        config,
        context,
        promptPresetName: options.promptPresetName,
        apiPreset: options.apiPreset ?? config.apiPreset,
        maxOptimizations: options.maxOptimizations ?? config.maxOptimizations,
        onProgress: options.onProgress,
      });
      if (dryRun) return { ...result, dryRun: true, applied: false, requiresConfirmation: false };
      if (!result.success || result.status === 'noop' || !result.optimizedContent || result.optimizedContent === content) {
        return { ...result, applied: false, requiresConfirmation: false };
      }
      if (options.apply !== true) {
        return { ...result, applied: false, requiresConfirmation: true, dryRun: false };
      }
      if (!this.isTargetUsable(target)) {
        return {
          ...result,
          success: false,
          status: 'error',
          error: OPTIMIZATION_TARGET_CHANGED_MESSAGE,
          targetChanged: true,
          applied: false,
        };
      }
      const applyOutcome = await this.applyToTarget(target, result.optimizedContent, {
        originalContent: content,
        auto: options.recordProcessed === true,
        signal: options.signal,
        onProgress: options.onProgress,
        runId: ctx.runId,
        mode,
      });
      if (!applyOutcome.success) {
        return {
          ...result,
          success: false,
          status: 'error',
          error: applyOutcome.error || '正文优化结果写回失败',
          targetChanged: applyOutcome.targetChanged,
          applied: false,
        };
      }
      return {
        ...result,
        success: true,
        status: 'ok',
        applied: true,
        changed: true,
        optimizedContent: applyOutcome.content ?? result.optimizedContent,
        baseRecord: applyOutcome.baseRecord,
        processedRecord: applyOutcome.processedRecord,
        requiresConfirmation: false,
        dryRun: false,
      };
    });
  }

  previewMessage(
    messageIndex: number,
    options: Omit<OptimizeMessageOptions, 'dryRun' | 'apply'> = {},
  ): Promise<ContentOptimizationRunResult> {
    return this.optimizeMessage(messageIndex, { ...options, dryRun: true, apply: false });
  }

  autoOptimizeAfterGeneration(
    messageIndex: number,
    options: AutoOptimizeOptions = {},
  ): Promise<ContentOptimizationRunResult> {
    const dryRun = options.dryRun === true;
    const mode: OptimizationRunMode = dryRun ? 'preview' : 'auto';
    const config = normalizeOptimizationConfig(options.config ?? this.defaultConfigInput);
    return this.executeRun(mode, { signal: options.signal, messageIndex, onProgress: options.onProgress }, async (ctx) => {
      if (!config.enabled) {
        this.emitProgress({ type: 'skipped', runId: ctx.runId, mode, messageIndex, skipReason: 'disabled' }, options.onProgress);
        return this.skipResult(ctx, { skipReason: 'disabled', error: '正文优化功能未启用' });
      }
      const chat = this.chat;
      if (!chat) return this.skipResult(ctx, { skipReason: 'chat_unavailable', error: '聊天接口不可用' });
      const messages = chat.getMessages();
      const message = messages?.[messageIndex];
      if (!message) return this.skipResult(ctx, { skipReason: 'missing_message', error: '消息不存在' });
      if (message.is_user) return this.skipResult(ctx, { skipReason: 'user_message', error: '无法优化用户消息' });
      const content = typeof message.mes === 'string' ? message.mes : String(message.mes ?? '');
      ctx.meta.originalContent = content;
      const chatKey = this.safeChatKey(chat);

      // Duplicate GENERATION_ENDED guard: same floor + same stripped content -> skip.
      if (this.shouldSkipDuplicateAutoOptimization(message.message_id, content)) {
        logDebug(`[正文优化] 第 ${messageIndex} 楼内容未变，跳过重复自动替换`);
        this.emitProgress({ type: 'skipped', runId: ctx.runId, mode, messageIndex, skipReason: 'duplicate' }, options.onProgress);
        return this.skipResult(ctx, { success: true, skipReason: 'duplicate' });
      }

      const processedContent = applyContextTagFilters(content, {
        extractTags: config.extractTags,
        extractRules: config.extractRules,
        excludeTags: config.excludeTags,
        excludeRules: config.excludeRules,
      });
      const visibleLength = stripHtmlTags(processedContent).length;
      if (visibleLength < config.minLength) {
        logDebug(`[正文优化] 处理后正文长度 ${visibleLength} 小于最小阈值 ${config.minLength}，跳过优化`);
        this.emitProgress({ type: 'skipped', runId: ctx.runId, mode, messageIndex, skipReason: 'too_short' }, options.onProgress);
        return this.skipResult(ctx, {
          skipReason: 'too_short',
          error: `处理后正文长度 ${visibleLength} 小于最小阈值 ${config.minLength}`,
        });
      }

      const target = this.captureTarget(messageIndex);
      if (!target) return this.skipResult(ctx, { skipReason: 'missing_message', error: '消息不存在' });
      const userMessage = options.userMessage !== undefined ? options.userMessage : findNearestUserMessage(messages, messageIndex);
      const context = await this.gatherContext(ctx, {
        messageIndex,
        content,
        userMessage,
        config,
        chatKey,
        messages,
        override: options.context,
        explicitUserMessage: options.userMessage,
      });

      let decisionGate: OptimizationDecisionGateOutcome | undefined;
      if (config.decisionGate.enabled && this.decisionGate) {
        this.assertNotCancelled(ctx);
        try {
          decisionGate = await this.decisionGate.judge(processedContent, config.decisionGate, { signal: ctx.signal });
        } catch (error) {
          if (this.isCancellationError(error, ctx)) throw error;
          decisionGate = { replace: true, error: error instanceof Error ? error.message : String(error) };
        }
        this.assertNotCancelled(ctx);
        this.emitProgress({
          type: 'decision-gate',
          runId: ctx.runId,
          mode,
          messageIndex,
          decision: decisionGate,
        }, options.onProgress);
        if (decisionGate.error) {
          logWarn('[正文优化] 替换前判定失败，照常替换:', decisionGate.error);
        } else if (!decisionGate.disabled && decisionGate.replace === false) {
          if (!dryRun) {
            this.recordAutoOptimizationProcessed({
              messageIndex,
              messageId: message.message_id,
              content,
              chatKey,
            });
          }
          this.emitProgress({
            type: 'skipped',
            runId: ctx.runId,
            mode,
            messageIndex,
            skipReason: 'decision_gate',
            decision: decisionGate,
          }, options.onProgress);
          return { ...this.skipResult(ctx, { success: true, skipReason: 'decision_gate' }), decisionGate };
        }
      }

      const result = await this.runOptimizationLoops(ctx, {
        content,
        config,
        context,
        promptPresetName: options.promptPresetName,
        apiPreset: options.apiPreset ?? config.apiPreset,
        maxOptimizations: options.maxOptimizations ?? config.maxOptimizations,
        onProgress: options.onProgress,
      });
      if (dryRun) return { ...result, decisionGate, dryRun: true, applied: false, requiresConfirmation: false };
      if (!result.success || result.status === 'noop' || !result.optimizedContent || result.optimizedContent === content) {
        return { ...result, decisionGate, applied: false, requiresConfirmation: false };
      }
      const shouldWrite =
        options.autoWrite !== undefined
          ? options.autoWrite
          : options.apply !== undefined
            ? options.apply
            : config.autoApply || config.seamlessMode;
      if (!shouldWrite) {
        return { ...result, decisionGate, applied: false, requiresConfirmation: true };
      }
      if (!this.isTargetUsable(target)) {
        return {
          ...result,
          decisionGate,
          success: false,
          status: 'error',
          error: OPTIMIZATION_TARGET_CHANGED_MESSAGE,
          targetChanged: true,
          applied: false,
        };
      }
      this.assertNotCancelled(ctx);
      const applyOutcome = await this.applyToTarget(target, result.optimizedContent, {
        originalContent: content,
        auto: true,
        signal: options.signal,
        onProgress: options.onProgress,
        runId: ctx.runId,
        mode,
      });
      if (!applyOutcome.success) {
        return {
          ...result,
          decisionGate,
          success: false,
          status: 'error',
          error: applyOutcome.error || '正文优化结果写回失败',
          targetChanged: applyOutcome.targetChanged,
          applied: false,
        };
      }
      return {
        ...result,
        decisionGate,
        success: true,
        status: 'ok',
        applied: true,
        changed: true,
        optimizedContent: applyOutcome.content ?? result.optimizedContent,
        baseRecord: applyOutcome.baseRecord,
        processedRecord: applyOutcome.processedRecord,
        requiresConfirmation: false,
        dryRun: false,
      };
    });
  }

  async compareCandidates(
    request: ParallelOptimizationRequest = {},
    options: { onProgress?: OptimizationProgressListener } = {},
  ): Promise<ParallelOptimizationResult> {
    const mode: OptimizationRunMode = 'parallel';
    const config = normalizeOptimizationConfig(request.config ?? this.defaultConfigInput);
    const { ctx, cleanup } = this.createRunContext(mode, request.signal, request.messageIndex);
    const onProgress = request.onProgress ?? options.onProgress;
    this.emitProgress({ type: 'started', runId: ctx.runId, mode, messageIndex: request.messageIndex }, onProgress);
    try {
      this.assertNotCancelled(ctx);
      let content: string;
      let messages: ChatMessage[] = [];
      let chatKey = '';
      if (request.messageIndex !== undefined) {
        const chat = this.chat;
        if (!chat) {
          return { success: false, runId: ctx.runId, status: 'error', error: '聊天接口不可用', candidates: [], messageIndex: request.messageIndex };
        }
        messages = chat.getMessages() ?? [];
        const message = messages[request.messageIndex];
        if (!message) {
          return { success: false, runId: ctx.runId, status: 'error', error: '消息不存在', candidates: [], messageIndex: request.messageIndex };
        }
        content = typeof message.mes === 'string' ? message.mes : String(message.mes ?? '');
        chatKey = this.safeChatKey(chat);
      } else {
        content = typeof request.content === 'string' ? request.content : String(request.content ?? '');
      }
      ctx.meta.originalContent = content;

      type CandidateInput = { name: string; promptPresetName?: string; promptGroup?: PromptSegment[]; apiPreset?: string };
      let candidateInputs: CandidateInput[];
      if (Array.isArray(request.candidates) && request.candidates.length > 0) {
        candidateInputs = request.candidates.map((candidate, index) => ({
          name: String(candidate?.name || `候选${index + 1}`),
          promptPresetName: candidate?.promptPresetName,
          promptGroup: candidate?.promptGroup ? normalizePromptGroup(candidate.promptGroup) : undefined,
          apiPreset: candidate?.apiPreset,
        }));
      } else {
        const names =
          Array.isArray(request.presetNames) && request.presetNames.length > 0
            ? request.presetNames.map((name) => String(name))
            : config.promptPresets.length > 0
              ? config.promptPresets.map((preset) => preset.name)
              : [DEFAULT_OPTIMIZATION_PRESET_NAME];
        candidateInputs = names.map((name) => ({ name, promptPresetName: name }));
      }

      const userMessage =
        request.userMessage !== undefined
          ? request.userMessage
          : request.messageIndex !== undefined
            ? findNearestUserMessage(messages, request.messageIndex)
            : '';
      const context = await this.gatherContext(ctx, {
        messageIndex: request.messageIndex ?? -1,
        content,
        userMessage,
        config,
        chatKey,
        messages,
        override: request.context,
        explicitUserMessage: request.userMessage,
      });

      const concurrencyRaw = Number(request.concurrency);
      const concurrency = Number.isFinite(concurrencyRaw) && concurrencyRaw > 0
        ? Math.floor(concurrencyRaw)
        : Math.max(1, candidateInputs.length);

      const candidateResults = await runWithConcurrency(candidateInputs, concurrency, async (candidate) => {
        this.emitProgress({
          type: 'candidate-started',
          runId: ctx.runId,
          mode,
          candidateName: candidate.name,
          messageIndex: request.messageIndex,
        }, onProgress);
        let candidateResult: ContentOptimizationRunResult;
        try {
          let promptGroup = candidate.promptGroup;
          if (!promptGroup) {
            const resolved = resolveOptimizationPromptPreset(config, candidate.promptPresetName ?? candidate.name);
            if (!resolved) {
              const missingError = `未找到正文优化预设：${candidate.promptPresetName ?? candidate.name}`;
              candidateResult = {
                success: false,
                status: 'error',
                error: missingError,
                runId: ctx.runId,
                mode,
                messageIndex: request.messageIndex,
                originalContent: content,
                candidateName: candidate.name,
              };
            } else {
              promptGroup = resolved.promptGroup;
              candidateResult = await this.runOptimizationLoops(ctx, {
                content,
                config,
                context,
                promptGroup,
                apiPreset: candidate.apiPreset ?? request.apiPreset ?? config.apiPreset,
                maxOptimizations: request.maxOptimizations ?? config.maxOptimizations,
                onProgress,
                candidateName: candidate.name,
              });
            }
          } else {
            candidateResult = await this.runOptimizationLoops(ctx, {
              content,
              config,
              context,
              promptGroup,
              apiPreset: candidate.apiPreset ?? request.apiPreset ?? config.apiPreset,
              maxOptimizations: request.maxOptimizations ?? config.maxOptimizations,
              onProgress,
              candidateName: candidate.name,
            });
          }
        } catch (error) {
          const cancelled = this.isCancellationError(error, ctx);
          const errorMessage = cancelled ? ctx.cancelReason() : error instanceof Error ? error.message : String(error);
          candidateResult = {
            success: false,
            status: cancelled ? 'cancelled' : 'error',
            cancelled: cancelled || undefined,
            cancelReason: cancelled ? ctx.cancelReason() : undefined,
            error: errorMessage,
            runId: ctx.runId,
            mode,
            messageIndex: request.messageIndex,
            originalContent: content,
            candidateName: candidate.name,
          };
        }
        const optimizedContent = typeof candidateResult.optimizedContent === 'string' ? candidateResult.optimizedContent : content;
        const completed: OptimizationCandidateResult = {
          name: candidate.name,
          apiPreset: candidate.apiPreset ?? request.apiPreset ?? config.apiPreset,
          result: { ...candidateResult, candidateName: candidate.name },
          optimizedContent,
          metrics: buildCandidateMetrics(content, candidateResult),
          error: candidateResult.success ? undefined : candidateResult.error,
        };
        this.emitProgress({
          type: 'candidate-completed',
          runId: ctx.runId,
          mode,
          candidateName: candidate.name,
          messageIndex: request.messageIndex,
          status: candidateResult.status,
          appliedCount: candidateResult.appliedCount,
          failedCount: candidateResult.failedCount,
          error: candidateResult.error,
        }, onProgress);
        return completed;
      });

      const anySuccess = candidateResults.some((candidate) => candidate.result.success);
      const cancelled =
        ctx.isCancelled() ||
        (candidateResults.length > 0 && candidateResults.every((candidate) => candidate.result.cancelled === true));
      const status: OptimizationRunStatus = cancelled ? 'cancelled' : anySuccess ? 'ok' : 'error';
      const result: ParallelOptimizationResult = {
        success: anySuccess && !cancelled,
        runId: ctx.runId,
        status,
        cancelled: cancelled || undefined,
        cancelReason: cancelled ? ctx.cancelReason() : undefined,
        candidates: candidateResults,
        messageIndex: request.messageIndex,
      };
      this.emitProgress({
        type: cancelled ? 'cancelled' : 'completed',
        runId: ctx.runId,
        mode,
        messageIndex: request.messageIndex,
        status,
        cancelled: cancelled || undefined,
        error: result.cancelReason,
      }, onProgress);
      return result;
    } catch (error) {
      if (this.isCancellationError(error, ctx)) {
        const reason = ctx.cancelReason();
        this.emitProgress({ type: 'cancelled', runId: ctx.runId, mode, status: 'cancelled', cancelled: true, error: reason, messageIndex: request.messageIndex }, onProgress);
        return { success: false, runId: ctx.runId, status: 'cancelled', cancelled: true, cancelReason: reason, error: reason, candidates: [], messageIndex: request.messageIndex };
      }
      const message = error instanceof Error ? error.message : String(error);
      this.emitProgress({ type: 'error', runId: ctx.runId, mode, status: 'error', error: message, messageIndex: request.messageIndex }, onProgress);
      return { success: false, runId: ctx.runId, status: 'error', error: message, candidates: [], messageIndex: request.messageIndex };
    } finally {
      cleanup();
    }
  }

  // ── Apply / undo ──────────────────────────────────────────────────────────

  private async applyToTarget(
    target: OptimizationMessageTarget,
    optimizedContent: string,
    options: ApplyToTargetOptions,
  ): Promise<ApplyToTargetOutcome> {
    const chat = this.chat;
    if (!chat) return { success: false, error: '聊天接口不可用' };
    if (options.signal?.aborted) return { success: false, error: '正文优化已取消' };

    let newContent = String(optimizedContent ?? '');
    const currentMessages = chat.getMessages();
    const currentMessage = currentMessages?.[target.messageIndex];
    if (!currentMessage) return { success: false, targetChanged: true, error: OPTIMIZATION_TARGET_CHANGED_MESSAGE };

    if (!this.isTargetCurrent(target)) {
      const tail = this.findAppendedTail(target);
      if (tail === null) {
        logWarn(`[正文优化] 第 ${target.messageIndex} 楼在优化期间已变化，拒绝写回。`);
        return { success: false, targetChanged: true, error: OPTIMIZATION_TARGET_CHANGED_MESSAGE };
      }
      logDebug(`[正文优化] 第 ${target.messageIndex} 楼在优化期间被追加了 MVU 变量块，写回时原样保留`);
      newContent = String(newContent).trimEnd() + tail;
    }

    const oldContent = typeof currentMessage.mes === 'string' ? currentMessage.mes : String(currentMessage.mes ?? '');
    // The floor's live MVU blocks must survive optimization; never revert to an older block version.
    const reconciled = reconcileMvuBlocksWithFloor(oldContent, newContent);
    if (reconciled !== null) {
      logDebug('[正文优化] 新正文与本楼 MVU 变量块不一致，已换成本楼当前的变量块');
      newContent = reconciled;
    }

    const extra: Record<string, unknown> = {
      ...(currentMessage.extra && typeof currentMessage.extra === 'object' ? currentMessage.extra : {}),
    };
    if (!extra._acu_original_content) {
      extra._acu_original_content = options.originalContent ?? oldContent;
      logDebug(`[正文优化] 保存原始内容到 extra._acu_original_content，长度: ${String(extra._acu_original_content ?? '').length}`);
    }
    extra._acu_last_optimized_at = this.nowFn();
    extra._acu_last_optimized_message_id = currentMessage.message_id;
    const baseContent =
      typeof extra._acu_original_content === 'string'
        ? extra._acu_original_content
        : options.originalContent ?? oldContent ?? '';

    const saved = await chat.saveMessage(target.messageIndex, { mes: newContent, extra });
    if (!saved) {
      logWarn('[正文优化] 消息写回失败');
      return { success: false, error: '正文优化结果写回失败', targetChanged: false };
    }

    const baseRecord = this.setLastOptimizationBase({
      messageIndex: target.messageIndex,
      messageId: currentMessage.message_id,
      baseContent,
      chatKey: target.chatKey,
    });

    let processedRecord: AutoChainProcessedRecord | null = null;
    if (options.auto) {
      const liveMessage = chat.getMessages()?.[target.messageIndex];
      const liveContent = typeof liveMessage?.mes === 'string' && liveMessage.mes ? liveMessage.mes : newContent;
      processedRecord = this.recordAutoOptimizationProcessed({
        messageIndex: target.messageIndex,
        messageId: currentMessage.message_id,
        content: liveContent,
        chatKey: target.chatKey,
      });
      if (processedRecord) {
        logDebug(`[正文优化] 已登记第 ${target.messageIndex} 楼的自动替换指纹，用于后续重复触发判重`);
      }
    }

    this.emitProgress({
      type: 'applied',
      runId: options.runId ?? 'apply',
      mode: options.mode,
      messageIndex: target.messageIndex,
      changed: true,
    }, options.onProgress);
    return { success: true, content: newContent, baseRecord, processedRecord };
  }

  async applyOptimization(
    messageIndex: number,
    input: string | ContentOptimizationResult,
    options: ApplyOptimizationOptions = {},
  ): Promise<ApplyOptimizationResult> {
    const optimizedContent = typeof input === 'string' ? input : input?.optimizedContent;
    if (typeof optimizedContent !== 'string') {
      const error =
        typeof input === 'object' && input?.error ? input.error : '没有可应用的优化内容';
      return { success: false, applied: false, messageIndex, error };
    }
    if (options.expected && options.expected.messageIndex !== messageIndex) {
      return { success: false, applied: false, messageIndex, error: OPTIMIZATION_TARGET_CHANGED_MESSAGE, targetChanged: true };
    }
    const target = options.expected ?? this.captureTarget(messageIndex);
    if (!target) return { success: false, applied: false, messageIndex, error: '消息不存在' };
    const outcome = await this.applyToTarget(target, optimizedContent, {
      originalContent: options.originalContent,
      auto: options.auto === true || options.recordProcessed === true,
      signal: options.signal,
      onProgress: options.onProgress,
      mode: 'manual',
    });
    return {
      success: outcome.success,
      applied: outcome.success,
      messageIndex,
      content: outcome.content,
      error: outcome.error,
      targetChanged: outcome.targetChanged,
      baseRecord: outcome.baseRecord,
      processedRecord: outcome.processedRecord,
    };
  }

  async undoOptimization(
    messageIndex: number,
    options: { signal?: AbortSignal | null; onProgress?: OptimizationProgressListener } = {},
  ): Promise<UndoOptimizationResult> {
    const chat = this.chat;
    if (!chat) return { success: false, messageIndex, error: '聊天接口不可用' };
    const target = this.captureTarget(messageIndex);
    if (!target) return { success: false, messageIndex, error: '消息不存在' };
    const originalContent = this.getOriginalContent(messageIndex);
    if (originalContent === null) return { success: false, messageIndex, error: '没有可恢复的原始内容' };
    if (options.signal?.aborted) return { success: false, messageIndex, error: '正文优化已取消' };

    let newContent = originalContent;
    if (!this.isTargetCurrent(target)) {
      const tail = this.findAppendedTail(target);
      if (tail === null) {
        return { success: false, messageIndex, error: OPTIMIZATION_TARGET_CHANGED_MESSAGE, targetChanged: true };
      }
      newContent = originalContent.trimEnd() + tail;
    }
    const message = chat.getMessages()?.[messageIndex];
    const oldContent = typeof message?.mes === 'string' ? message.mes : String(message?.mes ?? '');
    const reconciled = reconcileMvuBlocksWithFloor(oldContent, newContent);
    if (reconciled !== null) newContent = reconciled;
    const extra: Record<string, unknown> = {
      ...(message?.extra && typeof message.extra === 'object' ? message.extra : {}),
    };
    delete extra._acu_last_optimized_at;
    delete extra._acu_last_optimized_message_id;

    const saved = await chat.saveMessage(messageIndex, { mes: newContent, extra });
    if (!saved) return { success: false, messageIndex, error: '恢复原始正文失败' };

    let removedProcessedCount = 0;
    try {
      const removed = this.cacheStore.removeProcessedForMessage(
        target.messageId as string | number | null | undefined,
        target.chatKey,
      );
      removedProcessedCount = removed?.content_replacement ?? 0;
    } catch (error) {
      logDebug('[正文优化] 清理已处理指纹失败:', error);
    }
    this.emitProgress({
      type: 'undone',
      runId: 'undo',
      mode: 'manual',
      messageIndex,
      changed: true,
    }, options.onProgress);
    return { success: true, messageIndex, content: newContent, originalContent, removedProcessedCount };
  }
}


