/**
 * service/runtime/helpers-context-tags.ts — 上下文标签提取/过滤
 * 从 helpers-remaining.ts 拆出
 */
import {
  DEFAULT_PLOT_SETTINGS_ACU
} from "../../shared/defaults-json.js";
import {
  normalizeExcludeRules_ACU,
  normalizeExtractRules_ACU,
} from "../../shared/utils";
import {
  collectMatchedBoundaryRanges_ACU,
  removeBoundaryRangesFromText_ACU,
} from "../../shared/boundary-ranges";



// 辅助函数：提取文本中最后一个指定标签的内容
function extractLastTagContent(text: string, tagName: string) {
  if (!text || !tagName) return null;
  const lower = text.toLowerCase();
  const open = `<${tagName.toLowerCase()}>`;
  const close = `</${tagName.toLowerCase()}>`;

  const closeIdx = lower.lastIndexOf(close);
  if (closeIdx === -1) return null;

  const openIdx = lower.lastIndexOf(open, closeIdx);
  if (openIdx === -1) return null;

  const contentStart = openIdx + open.length;
  const content = text.slice(contentStart, closeIdx);
  return content;
}

export function getDefaultPlotContextExtractRules_ACU() {
  return normalizeExtractRules_ACU(
    DEFAULT_PLOT_SETTINGS_ACU.contextExtractRules,
    DEFAULT_PLOT_SETTINGS_ACU.contextExtractTags || "",
  );
}

export function getDefaultPlotContextExcludeRules_ACU() {
  return normalizeExcludeRules_ACU(
    DEFAULT_PLOT_SETTINGS_ACU.contextExcludeRules,
    DEFAULT_PLOT_SETTINGS_ACU.contextExcludeTags || "",
  );
}

// 边界区间计算已抽到 shared/boundary-ranges.ts（正文优化写回保护需要同一套语义），
// 这里只保留「按区间删除」的包装，行为与抽取前逐字一致。
function removeAllMatchedBoundaries_ACU(
  text: string,
  startBoundary: string,
  endBoundary: string,
) {
  const source = String(text ?? "");
  const matchedRanges = collectMatchedBoundaryRanges_ACU(source, startBoundary, endBoundary);
  if (matchedRanges.length === 0) return source;
  return removeBoundaryRangesFromText_ACU(source, matchedRanges);
}

export function applyExcludeRulesToText_ACU(
  text: string,
  { excludeRules = [] as any[], excludeTags = "" } = {},
) {
  let result = String(text ?? "");
  const rules = normalizeExcludeRules_ACU(excludeRules, excludeTags);
  if (!result || rules.length === 0) return result;

  rules.forEach((rule) => {
    result = removeAllMatchedBoundaries_ACU(result, rule.start, rule.end);
  });

  return result.replace(/\n{3,}/g, "\n\n").trim();
}

function extractLastMatchedBoundary_ACU(
  text: string,
  startBoundary: string,
  endBoundary: string,
) {
  const source = String(text ?? "");
  const start = String(startBoundary || "");
  const end = String(endBoundary || "");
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

function applyExtractRulesToText_ACU(
  text: string,
  { extractRules = [] as any[], extractTags = "" } = {},
) {
  const source = String(text ?? "");
  const rules = normalizeExtractRules_ACU(extractRules, extractTags);
  if (!source || rules.length === 0) return source;

  const parts: string[] = [];
  rules.forEach((rule: any) => {
    const matched = extractLastMatchedBoundary_ACU(
      source,
      rule.start,
      rule.end,
    );
    if (matched !== null) parts.push(matched);
  });
  if (parts.length === 0) return source;
  return parts.join("\n\n");
}

export function applyContextTagFilters_ACU(
  text: string,
  {
    extractTags = "",
    extractRules = [] as any[],
    excludeTags = "",
    excludeRules = [] as any[],
  } = {},
) {
  let result = String(text ?? "");
  result = applyExtractRulesToText_ACU(result, { extractRules, extractTags });
  result = applyExcludeRulesToText_ACU(result, { excludeRules, excludeTags });
  return result;
}
