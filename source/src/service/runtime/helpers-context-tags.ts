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

function extractContextTags_ACU(
  text: string,
  tagNames: string[],
  excludeUserMessages = false,
) {
  if (!text || !tagNames || tagNames.length === 0) {
    return text;
  }

  let result = text;

  if (excludeUserMessages) {
    const lines = result.split("\n");
    const processedLines = lines.map((line: string) => {
      if (
        line.includes("[User]") ||
        line.includes("User:") ||
        line.includes("用户:")
      ) {
        return line;
      }
      return extractTagsFromLine(line, tagNames);
    });
    result = processedLines.join("\n");
  } else {
    result = extractTagsFromLine(result, tagNames);
  }

  return result;
}

function extractTagsFromLine(text: string, tagNames: string[]) {
  if (!text || !tagNames || tagNames.length === 0) {
    return text;
  }

  let result = text;
  const extractedParts: string[] = [];

  tagNames.forEach((tagName: string) => {
    const content = extractLastTagContent(text, tagName);
    if (content !== null) {
      extractedParts.push(`<${tagName}>${content}</${tagName}>`);
    }
  });

  if (extractedParts.length > 0) {
    result = extractedParts.join("\n\n");
  }

  return result;
}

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
