
export interface BoundaryRange_ACU {
  start: number;
  end: number;
}

export function mergeBoundaryRanges_ACU(
  ranges: BoundaryRange_ACU[],
): BoundaryRange_ACU[] {
  const sorted = [...(ranges || [])].sort(
    (left, right) => left.start - right.start || left.end - right.end,
  );
  const merged: BoundaryRange_ACU[] = [];
  sorted.forEach((range) => {
    const previousRange = merged[merged.length - 1];
    if (!previousRange || range.start > previousRange.end) {
      merged.push({ ...range });
      return;
    }
    previousRange.end = Math.max(previousRange.end, range.end);
  });
  return merged;
}

export function collectMatchedBoundaryRanges_ACU(
  text: string,
  startBoundary: string,
  endBoundary: string,
): BoundaryRange_ACU[] {
  const source = String(text ?? "");
  const start = String(startBoundary || "");
  const end = String(endBoundary || "");
  if (!source || !start || !end) return [];

  const lowerSource = source.toLowerCase();
  const lowerStart = start.toLowerCase();
  const lowerEnd = end.toLowerCase();
  const openStartIndexes: number[] = [];
  const matchedRanges: BoundaryRange_ACU[] = [];
  let searchIndex = 0;

  while (searchIndex < lowerSource.length) {
    const nextStartIdx = lowerSource.indexOf(lowerStart, searchIndex);
    const nextEndIdx = lowerSource.indexOf(lowerEnd, searchIndex);
    if (nextStartIdx === -1 && nextEndIdx === -1) break;

    const isStartBoundary = nextStartIdx !== -1
      && (nextEndIdx === -1 || nextStartIdx <= nextEndIdx);
    if (isStartBoundary) {
      openStartIndexes.push(nextStartIdx);
      searchIndex = nextStartIdx + lowerStart.length;
      continue;
    }

    if (openStartIndexes.length > 0) {
      const matchedStartIdx = openStartIndexes.pop()!;
      const matchedEndIdx = nextEndIdx + lowerEnd.length;
      if (matchedEndIdx > matchedStartIdx) {
        matchedRanges.push({ start: matchedStartIdx, end: matchedEndIdx });
      }
    }
    searchIndex = nextEndIdx + lowerEnd.length;
  }

  if (matchedRanges.length === 0) return [];
  return mergeBoundaryRanges_ACU(matchedRanges);
}

export function collectExcludeRanges_ACU(
  text: string,
  rules: Array<{ start?: string; end?: string } | null | undefined> = [],
): BoundaryRange_ACU[] {
  const source = String(text ?? "");
  if (!source || !Array.isArray(rules) || rules.length === 0) return [];

  const collected: BoundaryRange_ACU[] = [];
  rules.forEach((rule) => {
    if (!rule) return;
    collected.push(
      ...collectMatchedBoundaryRanges_ACU(source, rule.start as string, rule.end as string),
    );
  });

  if (collected.length === 0) return [];
  return mergeBoundaryRanges_ACU(collected);
}

export function boundaryRangesOverlap_ACU(
  left: BoundaryRange_ACU,
  right: BoundaryRange_ACU,
): boolean {
  return left.start < right.end && right.start < left.end;
}

export function findOverlappingBoundaryRange_ACU(
  ranges: BoundaryRange_ACU[],
  start: number,
  end: number,
): BoundaryRange_ACU | null {
  if (!Array.isArray(ranges) || ranges.length === 0) return null;
  if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) return null;

  for (let index = 0; index < ranges.length; index++) {
    const range = ranges[index];
    if (boundaryRangesOverlap_ACU(range, { start, end })) return range;
  }
  return null;
}

export function removeBoundaryRangesFromText_ACU(
  text: string,
  ranges: BoundaryRange_ACU[],
): string {
  const source = String(text ?? "");
  if (!source || !Array.isArray(ranges) || ranges.length === 0) return source;

  let result = source;
  for (let rangeIndex = ranges.length - 1; rangeIndex >= 0; rangeIndex--) {
    const range = ranges[rangeIndex];
    result = result.slice(0, range.start) + result.slice(range.end);
  }
  return result;
}
