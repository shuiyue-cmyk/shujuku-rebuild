// ── Text normalization ────────────────────────────────────────────

export function normalizeLineEndings(text: string): string {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

/** Removes leading and trailing whitespace-only lines; inner lines are untouched. */
export function trimBlankLines(text: string): string {
  const source = String(text ?? '');
  const separator = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.split(/\r?\n/);
  let start = 0;
  while (start < lines.length && lines[start].trim() === '') start += 1;
  let end = lines.length;
  while (end > start && lines[end - 1].trim() === '') end -= 1;
  return lines.slice(start, end).join(separator);
}

// ── Numeric boundary ranges ───────────────────────────────────────

export interface BoundaryRange {
  /** Inclusive lower bound. */
  start: number;
  /** Inclusive upper bound. */
  end: number;
}

/**
 * Parses inclusive integer ranges such as `"1-5,8,10-12"`.
 * Malformed fragments are ignored; reversed bounds are swapped and
 * overlapping or adjacent ranges are merged into sorted ranges.
 */
export function parseBoundaryRanges(input: string): BoundaryRange[] {
  const normalized = String(input ?? '').replace(/\s*([-~–—])\s*/g, '$1');
  const ranges: BoundaryRange[] = [];
  for (const rawPart of normalized.split(/[,，;；\s]+/)) {
    const part = rawPart.trim();
    if (!part) continue;
    const match = part.match(/^(\d+)(?:[-~–—](\d+))?$/);
    if (!match) continue;
    const first = Number(match[1]);
    const second = match[2] === undefined ? first : Number(match[2]);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(second)) continue;
    ranges.push({ start: Math.min(first, second), end: Math.max(first, second) });
  }
  if (ranges.length === 0) return [];

  ranges.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: BoundaryRange[] = [{ ...ranges[0] }];
  for (let index = 1; index < ranges.length; index += 1) {
    const range = ranges[index];
    const previous = merged[merged.length - 1];
    if (range.start <= previous.end + 1) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

// ── XML-like tag helpers ──────────────────────────────────────────

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tagInnerPattern(tag: string): RegExp {
  const escaped = escapeRegExp(tag);
  return new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}\\s*>`, 'i');
}

/** Returns the trimmed inner content of the first matching tag pair, or null. */
export function extractXmlTagContent(text: string, tag: string): string | null {
  const name = String(tag ?? '').trim();
  if (!name) return null;
  const match = String(text ?? '').match(tagInnerPattern(name));
  return match ? match[1].trim() : null;
}

/** Replaces the inner content of the first matching tag pair; returns input unchanged when absent. */
export function replaceXmlTagContent(text: string, tag: string, replacement: string): string {
  const source = String(text ?? '');
  const name = String(tag ?? '').trim();
  if (!name) return source;
  const escaped = escapeRegExp(name);
  const pattern = new RegExp(`(<${escaped}(?:\\s[^>]*)?>)([\\s\\S]*?)(<\\/${escaped}\\s*>)`, 'i');
  return source.replace(pattern, (_match, open: string, _inner: string, close: string) => `${open}${replacement}${close}`);
}

const THINKING_TAGS = ['think', 'thinking', 'reasoning', 'thought', 'analysis'] as const;

/** Strips closed reasoning blocks and any dangling reasoning tags (case-insensitive). */
export function stripThinkingTags(text: string): string {
  let result = String(text ?? '');
  for (const tag of THINKING_TAGS) {
    result = result.replace(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi'), '');
    result = result.replace(new RegExp(`<\\/?${tag}(?:\\s[^>]*)?>`, 'gi'), '');
  }
  return result;
}

// ── Chat floor classification ─────────────────────────────────────

interface ChatMessageLike {
  is_user?: unknown;
  is_system?: unknown;
  role?: unknown;
  extra?: { type?: unknown } | null;
}

function asMessage(value: unknown): ChatMessageLike | null {
  return value !== null && typeof value === 'object' ? (value as ChatMessageLike) : null;
}

/** Wide AI-floor predicate: excludes user, hidden (is_system), and tool messages; includes narrator. */
export function isAiFloor(message: unknown): boolean {
  const record = asMessage(message);
  if (!record) return false;
  if (record.is_user) return false;
  if (record.is_system) return false;
  if (record.role === 'tool') return false;
  return true;
}

export function countAiFloors(chat: readonly unknown[] | null | undefined): number {
  if (!Array.isArray(chat)) return 0;
  let count = 0;
  for (let index = 0; index < chat.length; index += 1) {
    if (isAiFloor(chat[index])) count += 1;
  }
  return count;
}

/** Returns 0-based chat message indices whose messages count as AI floors. */
export function getAiFloorPositions(chat: readonly unknown[] | null | undefined): number[] {
  if (!Array.isArray(chat)) return [];
  const positions: number[] = [];
  for (let index = 0; index < chat.length; index += 1) {
    if (isAiFloor(chat[index])) positions.push(index);
  }
  return positions;
}
