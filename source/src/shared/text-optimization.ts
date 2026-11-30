
import { logDebug_ACU, normalizeExcludeRules_ACU } from './utils';
import {
  collectExcludeRanges_ACU,
  findOverlappingBoundaryRange_ACU,
  mergeBoundaryRanges_ACU,
  type BoundaryRange_ACU,
} from './boundary-ranges';

export function removePunctuation_ACU(text: string): string {
  if (!text) return '';
  return text.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '');
}

export function extractKeywords_ACU(text: string, count: number = 5): string[] {
  if (!text) return [];
  const cleanText = removePunctuation_ACU(text);
  const keywords: string[] = [];

  for (let len = 4; len >= 2; len--) {
    for (let i = 0; i <= cleanText.length - len; i++) {
      const word = cleanText.substring(i, i + len);
      if (!keywords.includes(word)) {
        keywords.push(word);
        if (keywords.length >= count) break;
      }
    }
    if (keywords.length >= count) break;
  }

  return keywords;
}

export function mapCleanPositionToOriginal_ACU(
  originalContent: string,
  cleanStart: number,
  cleanEnd: number,
): { start: number; end: number } {
  let cleanIndex = 0;
  let originalStart = -1;
  let originalEnd = -1;

  for (let i = 0; i < originalContent.length; i++) {
    const char = originalContent[i];
    const isWordChar = /[\u4e00-\u9fa5a-zA-Z0-9]/.test(char);

    if (isWordChar) {
      if (cleanIndex === cleanStart) {
        originalStart = i;
      }
      if (cleanIndex === cleanEnd - 1) {
        originalEnd = i + 1;
        break;
      }
      cleanIndex++;
    }
  }

  if (originalEnd === -1 && originalStart !== -1) {
    originalEnd = originalContent.length;
  }

  return { start: originalStart, end: originalEnd };
}

export function findParagraphMatch_ACU(
  originalText: string,
  fullContent: string,
): { start: number; end: number; method: string | null } {
  const exactIndex = fullContent.indexOf(originalText);
  if (exactIndex !== -1) {
    return { start: exactIndex, end: exactIndex + originalText.length, method: '精确匹配' };
  }

  const cleanOriginal = removePunctuation_ACU(originalText);
  const cleanContent = removePunctuation_ACU(fullContent);

  if (cleanOriginal.length < 10) {
    return { start: -1, end: -1, method: null };
  }

  const prefixLen = Math.max(3, Math.min(10, Math.floor(cleanOriginal.length / 4)));
  const suffixLen = Math.max(3, Math.min(10, Math.floor(cleanOriginal.length / 4)));

  const originalPrefix = cleanOriginal.substring(0, prefixLen);
  const originalSuffix = cleanOriginal.substring(cleanOriginal.length - suffixLen);

  const keywords = extractKeywords_ACU(originalText, 5);

  let searchStart = 0;
  let bestMatch: any = null;
  let bestScore = 0;

  while (searchStart < cleanContent.length) {
    const prefixIndex = cleanContent.indexOf(originalPrefix, searchStart);
    if (prefixIndex === -1) break;

    const minLen = Math.floor(cleanOriginal.length * 0.5);
    const maxLen = Math.floor(cleanOriginal.length * 1.5);

    for (let len = minLen; len <= maxLen && prefixIndex + len + suffixLen <= cleanContent.length; len++) {
      const candidateSuffixPos = prefixIndex + len - suffixLen;
      const candidateSuffix = cleanContent.substring(candidateSuffixPos, candidateSuffixPos + suffixLen);

      if (candidateSuffix === originalSuffix) {
        const candidateText = cleanContent.substring(prefixIndex, prefixIndex + len);
        let matchedKeywords = 0;
        for (const kw of keywords) {
          if (candidateText.includes(kw)) {
            matchedKeywords++;
          }
        }

        const score = matchedKeywords / keywords.length;
        if (score >= 0.4 && score > bestScore) {
          bestScore = score;
          bestMatch = {
            cleanStart: prefixIndex,
            cleanEnd: prefixIndex + len,
            score: score,
            matchedKeywords: matchedKeywords,
            totalKeywords: keywords.length,
          };
          break;
        }
      }
    }

    searchStart = prefixIndex + 1;
  }

  if (bestMatch) {
    const mappedResult = mapCleanPositionToOriginal_ACU(fullContent, bestMatch.cleanStart, bestMatch.cleanEnd);
    return {
      start: mappedResult.start,
      end: mappedResult.end,
      method: `关键词匹配 (${(bestMatch.score * 100).toFixed(0)}%关键词匹配)`,
    };
  }

  return { start: -1, end: -1, method: null };
}

export function trimPunctuation_ACU(text: string): { trimmed: string; prefix: string; suffix: string } {
  if (!text) return { trimmed: '', prefix: '', suffix: '' };

  let prefix = '';
  let suffix = '';
  let trimmed = text;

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

export interface OptimizationExcludeOptions_ACU {
  excludeRules?: any[];
  excludeTags?: string;
  alreadyFiltered?: boolean;
}

export interface DroppedOptimization_ACU {
  index: number;
  original: string;
  reason: string;
  range: BoundaryRange_ACU | null;
}

export interface OptimizationExclusionOutcome_ACU {
  kept: any[];
  dropped: DroppedOptimization_ACU[];
  ranges: BoundaryRange_ACU[];
}

function hasExcludeRuleInput_ACU(options?: OptimizationExcludeOptions_ACU | null): boolean {
  if (!options || typeof options !== 'object') return false;
  if (Array.isArray(options.excludeRules) && options.excludeRules.length > 0) return true;
  return typeof options.excludeTags === 'string' && options.excludeTags.trim() !== '';
}

const MVU_UPDATE_BLOCK_PATTERN_ACU = /<(updatevariable|variableupdate|jsonpatch)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;

export function collectMvuUpdateBlockRanges_ACU(text: string): BoundaryRange_ACU[] {
  const source = String(text ?? '');
  if (!/<(?:updatevariable|variableupdate|jsonpatch)\b/i.test(source)) return [];
  const ranges: BoundaryRange_ACU[] = [];
  for (const match of source.matchAll(MVU_UPDATE_BLOCK_PATTERN_ACU)) {
    ranges.push({ start: match.index!, end: match.index! + match[0].length });
  }
  return mergeBoundaryRanges_ACU(ranges);
}

export function stripMvuUpdateBlocks_ACU(text: string): string {
  const source = String(text ?? '');
  const ranges = collectMvuUpdateBlockRanges_ACU(source);
  if (ranges.length === 0) return source;
  let result = source;
  for (let index = ranges.length - 1; index >= 0; index--) {
    result = result.slice(0, ranges[index].start) + '\n' + result.slice(ranges[index].end);
  }
  return result.trim();
}

export function collectOptimizationExcludeRanges_ACU(
  originalContent: string,
  options?: OptimizationExcludeOptions_ACU | null,
): BoundaryRange_ACU[] {
  const source = String(originalContent ?? '');
  if (!source) return [];

  const mvuRanges = collectMvuUpdateBlockRanges_ACU(source);
  if (!hasExcludeRuleInput_ACU(options)) return mvuRanges;
  const rules = normalizeExcludeRules_ACU(options!.excludeRules ?? [], options!.excludeTags ?? '');
  if (!Array.isArray(rules) || rules.length === 0) return mvuRanges;
  const userRanges = collectExcludeRanges_ACU(source, rules);
  return mvuRanges.length === 0 ? userRanges : mergeBoundaryRanges_ACU([...userRanges, ...mvuRanges]);
}

export function filterOptimizationsByExcludeRules_ACU(
  originalContent: string,
  optimizations: any[],
  options?: OptimizationExcludeOptions_ACU | null,
): OptimizationExclusionOutcome_ACU {
  const sourceList = Array.isArray(optimizations) ? optimizations : [];
  const ranges = collectOptimizationExcludeRanges_ACU(originalContent, options);
  if (ranges.length === 0) {
    return { kept: sourceList.slice(), dropped: [], ranges: [] };
  }

  const kept: any[] = [];
  const dropped: DroppedOptimization_ACU[] = [];
  const source = String(originalContent ?? '');

  for (let i = 0; i < sourceList.length; i++) {
    const opt = sourceList[i];
    const isReplaceItem = !!opt && typeof opt === 'object'
      && opt.type === 'replace' && opt.original && opt.optimized;
    if (!isReplaceItem) {
      kept.push(opt);
      continue;
    }

    const match = findParagraphMatch_ACU(String(opt.original), source);
    if (match.start === -1) {
      kept.push(opt);
      continue;
    }

    const hitRange = findOverlappingBoundaryRange_ACU(ranges, match.start, match.end);
    if (!hitRange) {
      kept.push(opt);
      continue;
    }

    const preview = String(opt.original).substring(0, 50);
    dropped.push({
      index: i + 1,
      original: String(opt.original).substring(0, 100)
        + (String(opt.original).length > 100 ? '...' : ''),
      reason: `命中排除段 ${hitRange.start}-${hitRange.end}`,
      range: hitRange,
    });
    logDebug_ACU(
      `[正文优化] 优化项 ${i + 1} 的原文落在排除区间 ${hitRange.start}-${hitRange.end} 内（写回保护），已丢弃: "${preview}..."`,
    );
  }

  return { kept, dropped, ranges };
}

export function applyOptimizationsWithStats_ACU(
  originalContent: string,
  optimizations: any[],
  options?: OptimizationExcludeOptions_ACU | null,
): {
  content: string;
  appliedCount: number;
  failedCount: number;
  failedItems: any[];
  effectiveCount: number;
} {
  let result = originalContent;
  let appliedCount = 0;
  let failedCount = 0;
  const failedItems: any[] = [];

  let effectiveOptimizations = Array.isArray(optimizations) ? optimizations : [];
  if (hasExcludeRuleInput_ACU(options) && !options?.alreadyFiltered) {
    effectiveOptimizations = filterOptimizationsByExcludeRules_ACU(
      originalContent,
      effectiveOptimizations,
      options,
    ).kept;
  }

  let protectedRanges = collectOptimizationExcludeRanges_ACU(result, options);
  for (let i = 0; i < effectiveOptimizations.length; i++) {
    const opt = effectiveOptimizations[i];
    if (opt.type === 'replace' && opt.original && opt.optimized) {
      let replaced = false;

      const match = findParagraphMatch_ACU(opt.original, result);
      const hitProtected = match.start !== -1
        && !!findOverlappingBoundaryRange_ACU(protectedRanges, match.start, match.end);
      if (hitProtected) {
        logDebug_ACU(`[正文优化] 优化项 ${i + 1} 在当前正文中命中受保护区（写回保护），跳过`);
      }

      if (match.start !== -1 && !hitProtected) {
        const matchedText = result.substring(match.start, match.end);
        const originalPunct = trimPunctuation_ACU(matchedText);
        const optimizedPunct = trimPunctuation_ACU(opt.optimized);

        const finalContent = originalPunct.prefix + optimizedPunct.trimmed + originalPunct.suffix;

        result = result.substring(0, match.start) + finalContent + result.substring(match.end);
        protectedRanges = collectOptimizationExcludeRanges_ACU(result, options);
        replaced = true;
        logDebug_ACU(`[正文优化] 优化项 ${i + 1} 使用${match.method}成功，位置: ${match.start}-${match.end}`);
      }

      if (replaced) {
        appliedCount++;
      } else {
        failedCount++;
        failedItems.push({
          index: i + 1,
          original: opt.original.substring(0, 100) + (opt.original.length > 100 ? '...' : ''),
          plan: opt.plan || opt.reason || '未说明',
        });
        logDebug_ACU(`[正文优化] 优化项 ${i + 1} 匹配失败，原文片段: "${opt.original.substring(0, 50)}..."`);
      }
    }
  }

  logDebug_ACU(`[正文优化] 替换统计: 成功 ${appliedCount}/${effectiveOptimizations.length}，失败 ${failedCount}`);

  if (failedItems.length > 0) {
    console.warn('[正文优化] 以下优化项未能应用:', failedItems);
  }

  return {
    content: result,
    appliedCount,
    failedCount,
    failedItems,
    effectiveCount: effectiveOptimizations.length,
  };
}

export function applyOptimizations_ACU(
  originalContent: string,
  optimizations: any[],
  options?: OptimizationExcludeOptions_ACU | null,
): string {
  return applyOptimizationsWithStats_ACU(originalContent, optimizations, options).content;
}
