/**
 * domain/plot/plot-tag-utils.ts — Pure tag parsing, last-closed extraction,
 * template rendering, final directive assembly, and injection marker utilities.
 *
 * Zero global mutable state, zero side effects, zero `any`, zero `replaceAll`.
 */

export const PLOT_MARKER_START = '<!-- UDB_PLOT_START -->';
export const PLOT_MARKER_END = '<!-- UDB_PLOT_END -->';

/** Master default final directive when a preset has neither template nor directive. */
export const DEFAULT_PLOT_FINAL_DIRECTIVE =
  '[SYSTEM_DIRECTIVE: You are a storyteller. The following <plot> block is your absolute script for this turn. You MUST follow the <directive> within it to generate the story.]';

/**
 * Normalizes a prompt-segment role the master way
 * (`getNormalizedPlotMessageRole_ACU`): legacy `AI`/`ASSISTANT` become
 * `assistant` (never `user`), `SYSTEM`/`USER` map by upper-case compare,
 * anything else is lower-cased verbatim with `user` as the fallback.
 */
export function normalizePlotPromptRole(role: unknown): 'system' | 'user' | 'assistant' {
  const raw = typeof role === 'string' ? role : '';
  const upper = raw.trim().toUpperCase();
  if (upper === 'AI' || upper === 'ASSISTANT') return 'assistant';
  if (upper === 'SYSTEM') return 'system';
  if (upper === 'USER') return 'user';
  const lowered = raw.trim().toLowerCase();
  if (lowered === 'assistant' || lowered === 'system' || lowered === 'user') return lowered;
  return 'user';
}

const LEGACY_MARKER_BLOCK_PATTERNS: readonly RegExp[] = [
  /<!--\s*UDB_PLOT_START\s*-->[\s\S]*?<!--\s*UDB_PLOT_END\s*-->/gi,
  /<!--\s*UDB_PLOT_INJECT_START\s*-->[\s\S]*?<!--\s*UDB_PLOT_INJECT_END\s*-->/gi,
  /<!--\s*ACU_PLOT_START\s*-->[\s\S]*?<!--\s*ACU_PLOT_END\s*-->/gi,
  /<!--\s*PLOT_INJECTION_START\s*-->[\s\S]*?<!--\s*PLOT_INJECTION_END\s*-->/gi,
  /<!--\s*PLOT_START\s*-->[\s\S]*?<!--\s*PLOT_END\s*-->/gi,
];

const LEGACY_STRAY_MARKER_PATTERN =
  /<!--\s*(?:UDB_PLOT|UDB_PLOT_INJECT|ACU_PLOT|PLOT_INJECTION|PLOT)_(?:START|END)\s*-->/gi;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeTagToken(raw: string): string {
  let token = raw.trim();
  if (token.startsWith('<') && token.endsWith('>') && token.length > 2) {
    token = token.slice(1, -1).trim();
    if (token.startsWith('/')) {
      token = token.slice(1).trim();
    }
    if (token.endsWith('/')) {
      token = token.slice(0, -1).trim();
    }
  }
  return token;
}

/**
 * Splits a tag list string by ASCII/Chinese commas, semicolons, or whitespace,
 * trims tokens, and deduplicates case-insensitively while preserving first-seen casing.
 */
export function parseTagList(csv?: string): string[] {
  if (!csv || typeof csv !== 'string') return [];

  const seenLower = new Set<string>();
  const result: string[] = [];
  const parts = csv.split(/[,，;；\s]+/);

  for (const part of parts) {
    const tag = normalizeTagToken(part);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seenLower.has(key)) continue;
    seenLower.add(key);
    result.push(tag);
  }

  return result;
}

/**
 * Extracts the content of the LAST closed `<tag>...</tag>` block case-insensitively.
 * Returns `''` when no closed tag block is found.
 */
export function extractLastTagContent(rawText: string, tagName: string): string {
  if (!rawText || typeof rawText !== 'string' || !tagName.trim()) {
    return '';
  }
  const escaped = escapeRegExp(normalizeTagToken(tagName));
  const regex = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</${escaped}\\s*>`, 'gi');
  let lastInner = '';
  let match: RegExpExecArray | null = regex.exec(rawText);
  while (match !== null) {
    lastInner = (match[1] ?? '').trim();
    match = regex.exec(rawText);
  }
  return lastInner;
}

/**
 * Extracts the last closed `<tag>...</tag>` block for each tag name (default plot behavior).
 * Only tags with non-empty extracted content are included.
 */
export function extractLastTagsFromText(
  rawText: string,
  tagNames: readonly string[],
): Record<string, string> {
  const extracted: Record<string, string> = {};
  if (!rawText || typeof rawText !== 'string' || tagNames.length === 0) {
    return extracted;
  }

  const normalizedTags = parseTagList(tagNames.join(','));
  for (const tag of normalizedTags) {
    const inner = extractLastTagContent(rawText, tag);
    if (inner) {
      extracted[tag] = inner;
    }
  }

  return extracted;
}

/**
 * Extracts `<tag>...</tag>` blocks case-insensitively from `rawText`.
 * Multiple occurrences of the same tag are joined cleanly with `\n\n`.
 * Only tags with non-empty extracted content are included in the result.
 */
export function extractTagsFromText(
  rawText: string,
  tagNames: readonly string[],
): Record<string, string> {
  const extracted: Record<string, string> = {};
  if (!rawText || typeof rawText !== 'string' || tagNames.length === 0) {
    return extracted;
  }

  const normalizedTags = parseTagList(tagNames.join(','));
  for (const tag of normalizedTags) {
    const escaped = escapeRegExp(tag);
    const regex = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</${escaped}>`, 'gi');
    const chunks: string[] = [];
    let match: RegExpExecArray | null = regex.exec(rawText);
    while (match !== null) {
      const inner = (match[1] ?? '').trim();
      if (inner) {
        chunks.push(inner);
      }
      match = regex.exec(rawText);
    }
    if (chunks.length > 0) {
      extracted[tag] = chunks.join('\n\n');
    }
  }

  return extracted;
}

/**
 * Checks whether `rawText` contains at least one closed `<tag>...</tag>` block
 * (even if empty, for `allowEmptyTags` / `<=1` AI floor recall checks).
 */
export function hasClosedTagBlock(rawText: string, tagName: string): boolean {
  if (!rawText || typeof rawText !== 'string' || !tagName.trim()) {
    return false;
  }
  const escaped = escapeRegExp(normalizeTagToken(tagName));
  const regex = new RegExp(`<${escaped}(?:\\s[^>]*)?>[\\s\\S]*?</${escaped}\\s*>`, 'i');
  return regex.test(rawText);
}

/**
 * Strips outer `<本轮用户输入>` / `<user_input>` wrapper tags from user input
 * to avoid nested tag corruption when interpolating `$8`.
 */
export function unwrapUserInput(rawInput: string): string {
  if (!rawInput || typeof rawInput !== 'string') return '';
  let text = rawInput.trim();
  const wrapperPatterns: readonly RegExp[] = [
    /^<本轮用户输入>\s*([\s\S]*?)\s*<\/本轮用户输入>$/i,
    /^<用户本轮输入>\s*([\s\S]*?)\s*<\/用户本轮输入>$/i,
    /^<user_input>\s*([\s\S]*?)\s*<\/user_input>$/i,
  ];
  for (const pattern of wrapperPatterns) {
    const match = pattern.exec(text);
    if (match && typeof match[1] === 'string') {
      text = match[1].trim();
    }
  }
  return text;
}

/**
 * Immutably merges `incoming` tag entries into `base`, matching keys
 * case-insensitively while preserving first-seen casing.
 * Identical blocks are not duplicated; distinct blocks are joined with `\n\n`.
 */
export function mergeExtractedTags(
  base: Readonly<Record<string, string>>,
  incoming: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  const lowerToCanonical = new Map<string, string>();

  const addEntry = (rawKey: string, rawVal: string): void => {
    const key = rawKey.trim();
    const val = rawVal.trim();
    if (!key || !val) return;
    const lower = key.toLowerCase();
    const existingKey = lowerToCanonical.get(lower);
    if (!existingKey) {
      lowerToCanonical.set(lower, key);
      merged[key] = val;
      return;
    }
    const existingVal = merged[existingKey] ?? '';
    if (!existingVal) {
      merged[existingKey] = val;
      return;
    }
    if (existingVal === val) {
      return;
    }
    const existingBlocks = existingVal.split(/\n{2,}/);
    if (existingBlocks.includes(val)) {
      return;
    }
    merged[existingKey] = `${existingVal}\n\n${val}`;
  };

  for (const [k, v] of Object.entries(base)) {
    addEntry(k, v);
  }
  for (const [k, v] of Object.entries(incoming)) {
    addEntry(k, v);
  }

  return merged;
}

/**
 * Renders merged plot tags using an optional `template` containing `{{tag}}`
 * placeholders, or falls back to formatted `<tag>\ncontent\n</tag>` blocks.
 *
 * When `options.injectOnlyTags` is supplied, tags listed ONLY in `injectOnlyTags`
 * (i.e. `extractInjectTags` not present in `extractTags`) are used strictly for
 * placeholder substitution and are NEVER appended at the end if unreferenced.
 */
export function formatMergedPlotInjection(
  mergedTags: Readonly<Record<string, string>>,
  template?: string,
  options?: {
    readonly userInput?: string;
    readonly injectOnlyTags?: ReadonlySet<string>;
    readonly appendUnreferenced?: boolean;
    /** Raw task-response fallback used when no tags were extracted (legacy master parity). */
    readonly rawFallbackText?: string;
    /**
     * Master final-directive semantics: a referenced `{{tag}}` placeholder is
     * replaced by its wrapped `<tag>content</tag>` block. Off by default so
     * `injectTemplate`-style templates keep raw substitution.
     */
    readonly wrapTemplateTags?: boolean;
    /** Preset `contextExcludeRules` applied to the `$8`/`{{userInput}}` value. */
    readonly contextExcludeRules?: unknown;
    /** Legacy preset `contextExcludeTags`, used when no explicit exclude rules. */
    readonly contextExcludeTags?: string;
  },
): string {
  const entries: Array<[string, string]> = [];
  const lowerLookup = new Map<string, string>();

  for (const [key, value] of Object.entries(mergedTags)) {
    const trimmedKey = key.trim();
    const trimmedValue = typeof value === 'string' ? value.trim() : '';
    if (!trimmedKey || !trimmedValue) continue;
    entries.push([trimmedKey, trimmedValue]);
    lowerLookup.set(trimmedKey.toLowerCase(), trimmedValue);
  }

  const trimmedTemplate = typeof template === 'string' ? template.trim() : '';
  const trimmedFallback = typeof options?.rawFallbackText === 'string' ? options.rawFallbackText.trim() : '';
  const injectOnly = options?.injectOnlyTags;
  const visibleEntries = injectOnly
    ? entries.filter(([tag]) => !injectOnly.has(tag.toLowerCase()))
    : entries;

  if (visibleEntries.length === 0 && !trimmedFallback && options?.userInput === undefined) {
    return '';
  }

  if (trimmedTemplate) {
    // `$8` is one of the placeholders master's `contextExcludeRules` filter
    // applies to (PW-06), so filter the unwrapped value before substitution.
    let safeInput = options?.userInput !== undefined ? unwrapUserInput(options.userInput) : undefined;
    if (safeInput !== undefined) {
      const excludeRules = parseContextBoundaryRules(options?.contextExcludeRules, options?.contextExcludeTags);
      if (excludeRules.length > 0) {
        safeInput = applyExcludeRulesToText(safeInput, excludeRules);
      }
    }
    const referencedTags = new Set<string>();

    let rendered = trimmedTemplate;
    if (safeInput !== undefined) {
      rendered = rendered
        .replace(/\$8(?![0-9A-Za-z_])/g, () => safeInput)
        .replace(/\{\{\s*userInput\s*\}\}/gi, () => safeInput);
    }

    rendered = rendered.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_match, rawName: string) => {
      const name = rawName.trim();
      if (!name) return '';
      referencedTags.add(name.toLowerCase());
      let value = '';
      if (Object.prototype.hasOwnProperty.call(mergedTags, name)) {
        const direct = mergedTags[name];
        value = typeof direct === 'string' ? direct.trim() : '';
      } else {
        value = lowerLookup.get(name.toLowerCase()) ?? '';
      }
      if (!value) return '';
      return options?.wrapTemplateTags ? `<${name}>${value}</${name}>` : value;
    });

    if (options?.appendUnreferenced) {
      if (visibleEntries.length > 0) {
        const extras = visibleEntries
          .filter(([tag]) => !referencedTags.has(tag.toLowerCase()))
          .map(([tag, content]) => `<${tag}>\n${content}\n</${tag}>`);
        if (extras.length > 0) {
          rendered = `${rendered.trimEnd()}\n\n${extras.join('\n\n')}`;
        }
      } else if (trimmedFallback) {
        rendered = `${rendered.trimEnd()}\n\n${trimmedFallback}`;
      }
    }

    return rendered.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  if (visibleEntries.length === 0) {
    return trimmedFallback;
  }

  return visibleEntries
    .map(([tag, content]) => `<${tag}>\n${content}\n</${tag}>`)
    .join('\n\n');
}

/**
 * Strips vnext and legacy plot injection comment marker blocks (and stray marker tags).
 */
export function stripPlotInjectionMarkers(text: string): string {
  if (!text || typeof text !== 'string') return '';

  let cleaned = text;
  for (const pattern of LEGACY_MARKER_BLOCK_PATTERNS) {
    cleaned = cleaned.replace(pattern, '');
  }
  cleaned = cleaned.replace(LEGACY_STRAY_MARKER_PATTERN, '');

  return cleaned.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Wraps non-empty text with canonical `PLOT_MARKER_START` / `PLOT_MARKER_END`
 * HTML comment markers. Strips any existing plot markers first to remain idempotent.
 */
export function wrapPlotInjectionMarker(text: string): string {
  const cleaned = stripPlotInjectionMarkers(text);
  if (!cleaned) return '';
  return `${PLOT_MARKER_START}\n${cleaned}\n${PLOT_MARKER_END}`;
}

// ─── Context tag filters (`contextExtractRules` / `contextExcludeRules`) ─────
// Literal boundary semantics ported from legacy `d681465c`
// (`shared/boundary-ranges.ts` + `helpers-context-tags.ts`): case-insensitive
// `indexOf` matching, stack-paired non-greedy ranges, unmatched boundaries ignored.

export interface PlotContextBoundaryRule {
  readonly start: string;
  readonly end: string;
}

export interface PlotBoundaryRange {
  readonly start: number;
  readonly end: number;
}

export interface PlotContextTagFilterOptions {
  readonly extractRules?: unknown;
  readonly excludeRules?: unknown;
  readonly extractTags?: string;
  readonly excludeTags?: string;
}

export interface PlotChatMessageLike {
  readonly mes?: unknown;
  readonly is_user?: unknown;
  readonly is_system?: unknown;
  readonly role?: unknown;
  readonly _qrf_from_planning?: unknown;
  readonly [key: string]: unknown;
}

function pushBoundaryRule(
  normalized: PlotContextBoundaryRule[],
  seen: Set<string>,
  startRaw: unknown,
  endRaw: unknown,
): void {
  const start = typeof startRaw === 'string' ? startRaw.trim() : '';
  const end = typeof endRaw === 'string' ? endRaw.trim() : '';
  if (!start || !end) return;
  const key = `${start}\u0000${end}`;
  if (seen.has(key)) return;
  seen.add(key);
  normalized.push({ start, end });
}

/**
 * Normalizes context extract/exclude rules from every historical shape:
 * JSON-array strings, `{start,end}`/`{begin,close}`/`{open,finish}` objects,
 * `"start|end"` strings, a single rule object, or a legacy comma-separated tag
 * list (`"thinking, think"` -> `<thinking`..`</thinking>` boundaries).
 * Legacy tags are only consulted when no explicit rule was produced
 * (matching legacy `normalizeExcludeRules_ACU`).
 */
export function parseContextBoundaryRules(
  rawRules: unknown,
  legacyTags?: string,
): PlotContextBoundaryRule[] {
  const normalized: PlotContextBoundaryRule[] = [];
  const seen = new Set<string>();

  const pushFromItem = (item: unknown): void => {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (!trimmed) return;
      const pipeIndex = trimmed.indexOf('|');
      if (pipeIndex > 0) {
        pushBoundaryRule(normalized, seen, trimmed.slice(0, pipeIndex), trimmed.slice(pipeIndex + 1));
      }
      return;
    }
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      pushBoundaryRule(
        normalized,
        seen,
        rec['start'] ?? rec['begin'] ?? rec['open'],
        rec['end'] ?? rec['close'] ?? rec['finish'],
      );
    }
  };

  let candidate: unknown = rawRules;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (trimmed.startsWith('[')) {
      try {
        candidate = JSON.parse(trimmed) as unknown;
      } catch {
        candidate = undefined;
      }
    } else if (trimmed) {
      // A bare tag-list string such as "thinking, think" (legacy shape).
      for (const tag of parseTagList(trimmed)) {
        pushBoundaryRule(normalized, seen, `<${tag}`, `</${tag}>`);
      }
      return normalized;
    } else {
      candidate = undefined;
    }
  }

  if (Array.isArray(candidate)) {
    for (const item of candidate) {
      pushFromItem(item);
    }
  } else if (candidate !== null && typeof candidate === 'object') {
    pushFromItem(candidate);
  }

  if (normalized.length === 0 && legacyTags && legacyTags.trim()) {
    for (const tag of parseTagList(legacyTags)) {
      pushBoundaryRule(normalized, seen, `<${tag}`, `</${tag}>`);
    }
  }

  return normalized;
}

/** Alias kept for readability at call sites that think in legacy terms. */
export const normalizeContextBoundaryRules: typeof parseContextBoundaryRules = parseContextBoundaryRules;

/** Merges overlapping/touching `[start, end)` ranges (sorted by start, then end). */
export function mergeBoundaryRanges(ranges: readonly PlotBoundaryRange[]): PlotBoundaryRange[] {
  const sorted = [...ranges].sort((a, b) => (a.start !== b.start ? a.start - b.start : a.end - b.end));
  const merged: PlotBoundaryRange[] = [];
  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (!previous || range.start > previous.end) {
      merged.push({ start: range.start, end: range.end });
      continue;
    }
    if (range.end > previous.end) {
      merged[merged.length - 1] = { start: previous.start, end: range.end };
    }
  }
  return merged;
}

/**
 * Collects all stack-paired `startBoundary`..`endBoundary` ranges (both
 * boundaries included), case-insensitively and literally. Unmatched orphan
 * boundaries never form a range.
 */
export function collectMatchedBoundaryRanges(
  text: string,
  startBoundary: string,
  endBoundary: string,
): PlotBoundaryRange[] {
  const source = typeof text === 'string' ? text : '';
  const start = typeof startBoundary === 'string' ? startBoundary : '';
  const end = typeof endBoundary === 'string' ? endBoundary : '';
  if (!source || !start || !end) return [];
  const lowerSource = source.toLowerCase();
  const lowerStart = start.toLowerCase();
  const lowerEnd = end.toLowerCase();
  const openStartIndexes: number[] = [];
  const matchedRanges: PlotBoundaryRange[] = [];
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
      if (matchedEndIdx > matchedStartIdx) {
        matchedRanges.push({ start: matchedStartIdx, end: matchedEndIdx });
      }
    }
    searchIndex = nextEndIdx + lowerEnd.length;
  }

  if (matchedRanges.length === 0) return [];
  return mergeBoundaryRanges(matchedRanges);
}

/** Removes every matched boundary range from `text` (backwards splice). */
export function removeBoundaryRangesFromText(
  text: string,
  ranges: readonly PlotBoundaryRange[],
): string {
  const source = typeof text === 'string' ? text : '';
  if (!source || ranges.length === 0) return source;
  let result = source;
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    const range = ranges[i] as PlotBoundaryRange;
    result = result.slice(0, range.start) + result.slice(range.end);
  }
  return result;
}

/** Removes every `start`..`end` block from `text` for each rule, then tidies whitespace. */
export function applyExcludeRulesToText(
  text: string,
  rules: readonly PlotContextBoundaryRule[],
): string {
  let result = typeof text === 'string' ? text : '';
  if (!result || rules.length === 0) return result;
  for (const rule of rules) {
    const ranges = collectMatchedBoundaryRanges(result, rule.start, rule.end);
    if (ranges.length > 0) {
      result = removeBoundaryRangesFromText(result, ranges);
    }
  }
  return result.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Returns the last matched `start`..`end` slice (boundaries included), or `null`. */
export function extractLastMatchedBoundary(
  text: string,
  startBoundary: string,
  endBoundary: string,
): string | null {
  const source = typeof text === 'string' ? text : '';
  const start = typeof startBoundary === 'string' ? startBoundary : '';
  const end = typeof endBoundary === 'string' ? endBoundary : '';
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

/**
 * Keeps only the last matched boundary block per extract rule (joined with
 * `\n\n`). When no rule matches, the source text is returned unchanged
 * (legacy semantics).
 */
export function applyExtractRulesToText(
  text: string,
  rules: readonly PlotContextBoundaryRule[],
): string {
  const source = typeof text === 'string' ? text : '';
  if (!source || rules.length === 0) return source;
  const parts: string[] = [];
  for (const rule of rules) {
    const matched = extractLastMatchedBoundary(source, rule.start, rule.end);
    if (matched !== null) parts.push(matched);
  }
  if (parts.length === 0) return source;
  return parts.join('\n\n');
}

/**
 * Applies preset context filters to one message: extract rules first, then
 * exclude rules (legacy `applyContextTagFilters_ACU` order). Rule inputs may
 * be raw preset values (JSON strings / arrays / legacy tag strings).
 */
export function applyContextTagFilters(
  text: string,
  options?: PlotContextTagFilterOptions,
): string {
  let result = typeof text === 'string' ? text : '';
  if (!result) return result;
  const extractRules = parseContextBoundaryRules(options?.extractRules, options?.extractTags);
  if (extractRules.length > 0) {
    result = applyExtractRulesToText(result, extractRules);
  }
  const excludeRules = parseContextBoundaryRules(options?.excludeRules, options?.excludeTags);
  if (excludeRules.length > 0) {
    result = applyExcludeRulesToText(result, excludeRules);
  }
  return result;
}

/** True for genuine AI story floors: not user/system/tool, with non-empty `mes`. */
export function isPlotAiChatMessage(message: PlotChatMessageLike | null | undefined): boolean {
  if (!message || typeof message !== 'object') return false;
  if (message.is_user === true || message.is_system === true) return false;
  if (typeof message.role === 'string' && message.role.trim().toLowerCase() === 'tool') return false;
  if (message._qrf_from_planning === true) return false;
  return typeof message.mes === 'string' && message.mes.trim().length > 0;
}

export interface CollectRecentAiMessagesOptions extends PlotContextTagFilterOptions {
  /** Number of recent AI replies to keep (`preset.contextTurns`); `0` keeps none. */
  readonly contextTurns?: number;
  /** Current user input; a trailing identical user floor is excluded from the window. */
  readonly currentUserInput?: string;
}

/**
 * Builds the `$7` source list from raw chat records: the last
 * `contextTurns` AI floors only (user/system/tool/planning floors skipped,
 * a trailing current-user floor excluded), each passed through the preset's
 * extract/exclude context filters, in chronological order.
 */
export function collectRecentAiMessages(
  chat: readonly PlotChatMessageLike[],
  options?: CollectRecentAiMessagesOptions,
): string[] {
  if (!Array.isArray(chat) || chat.length === 0) return [];
  const turns = options?.contextTurns === undefined
    ? 3
    : Math.max(0, Math.floor(options.contextTurns) || 0);
  if (turns === 0) return [];

  let endIndex = chat.length - 1;
  const currentInput = options?.currentUserInput ?? '';
  if (endIndex >= 0 && currentInput) {
    const tail = chat[endIndex] as PlotChatMessageLike;
    if (tail && tail.is_user === true && typeof tail.mes === 'string' && tail.mes === currentInput) {
      endIndex -= 1;
    }
  }

  const collected: string[] = [];
  for (let i = endIndex; i >= 0 && collected.length < turns; i -= 1) {
    const message = chat[i] as PlotChatMessageLike;
    if (!isPlotAiChatMessage(message)) continue;
    const rawText = typeof message.mes === 'string' ? message.mes : '';
    const filtered = options
      ? applyContextTagFilters(rawText, options)
      : rawText;
    if (!filtered.trim()) continue;
    collected.unshift(filtered);
  }
  return collected;
}

/**
 * Legacy plot-history save content (`buildPlotSaveContentFromTaskResults_ACU`
 * -> `buildPlotRawFallbackText_ACU`): the RAW successful task responses —
 * a single response verbatim, multiple responses labelled per task.
 * Never the final injected directive text.
 */
export function buildPlotHistoryTextFromTaskResults(
  taskResults: readonly {
    readonly taskId?: string;
    readonly taskName?: string;
    readonly status?: string;
    readonly rawResponse?: string;
  }[],
): string {
  const successful = (taskResults ?? []).filter((result) => {
    const status = result?.status ?? 'ok';
    if (status !== 'ok' && status !== 'delegated_recall') return false;
    return typeof result.rawResponse === 'string' && result.rawResponse.trim().length > 0;
  });
  if (successful.length === 0) return '';
  if (successful.length === 1) {
    return String((successful[0] as { rawResponse: string }).rawResponse).trim();
  }
  return successful
    .map((result) => `【剧情任务：${result.taskName || result.taskId || '未命名任务'}】\n${String(result.rawResponse).trim()}`)
    .join('\n\n');
}

/** Legacy-named alias of {@link buildPlotHistoryTextFromTaskResults}. */
export const buildPlotSaveContentFromTaskResults: typeof buildPlotHistoryTextFromTaskResults =
  buildPlotHistoryTextFromTaskResults;

// ─── Master `$7` formatting + worldbook wrapping (PW-06) ─────────────────────

/**
 * HTML-sanitizes one AI message exactly like master's plot `sanitizeHtml`:
 * `<br>` becomes a newline, remaining tags are stripped, and the common HTML
 * entities are decoded (in master's order).
 */
export function sanitizePlotHtmlText(text: string): string {
  if (!text) return '';
  return String(text)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?[^>]+(>|$)/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim();
}

/** Alias matching the master helper's naming (`sanitizeHtml` in plot context). */
export const sanitizeHtmlForPlot: typeof sanitizePlotHtmlText = sanitizePlotHtmlText;

/** Header prefix master prepends to the formatted `$7` history text. */
export const PLOT_RECENT_HISTORY_HEADER = '以下是前文的故事发展（AI输出），给你用作参考：';

/**
 * Formats recent AI messages as master's `$7` injection text:
 * `以下是前文的故事发展（AI输出），给你用作参考：\n assistant："<sanitized>"` blocks
 * joined with `' \n '`. Already-formatted entries (a leading header or an
 * `assistant："` prefix from a caller) pass through instead of double-wrapping.
 * Returns `''` when there is nothing to format.
 */
export function formatRecentAiMessagesForPlot(messages: readonly string[] | undefined): string {
  const entries = (messages ?? []).filter(message => typeof message === 'string' && message.trim().length > 0);
  if (entries.length === 0) return '';
  if (entries.length === 1 && entries[0]!.trim().startsWith(PLOT_RECENT_HISTORY_HEADER)) {
    return entries[0]!.trim();
  }
  const parts = entries.map((message) => {
    const trimmed = message.trim();
    if (trimmed.startsWith('assistant：') || trimmed.startsWith('assistant:"')) {
      return trimmed;
    }
    return `assistant："${sanitizePlotHtmlText(message)}"`;
  });
  return `${PLOT_RECENT_HISTORY_HEADER}\n ${parts.join(' \n ')}`;
}

/** Aliases for the `$7` formatter under other plausible call-site names. */
export const formatPlotRecentMessages: typeof formatRecentAiMessagesForPlot = formatRecentAiMessagesForPlot;
export const formatRecentMessagesForPlotContext: typeof formatRecentAiMessagesForPlot =
  formatRecentAiMessagesForPlot;

/**
 * Wraps non-empty worldbook injection text in master's
 * `<worldbook_context>...</worldbook_context>` shell (PW-06). Empty content
 * yields `''` so `$1`/`$9` placeholders disappear rather than injecting an
 * empty shell.
 */
export function wrapWorldbookContextForPlot(content: string): string {
  return content ? `\n<worldbook_context>\n${content}\n</worldbook_context>\n` : '';
}

/** Alias under master's helper name. */
export const wrapPlotWorldbookContext: typeof wrapWorldbookContextForPlot = wrapWorldbookContextForPlot;

export interface CollectRecentUserMessagesOptions {
  /** Number of recent user floors to keep (`preset.contextTurns`); default 3. */
  readonly limit?: number;
  /** Current user input; a trailing identical user floor is excluded (the active floor). */
  readonly currentUserInput?: string;
}

/**
 * Collects the most recent user floors from raw chat records (chronological
 * order) for the task worldbook trigger window (PW-07), excluding a trailing
 * active user floor that repeats `currentUserInput`.
 */
export function collectRecentUserMessages(
  chat: readonly PlotChatMessageLike[],
  options?: CollectRecentUserMessagesOptions,
): string[] {
  if (!Array.isArray(chat) || chat.length === 0) return [];
  const limit = options?.limit === undefined
    ? 3
    : Math.max(0, Math.floor(options.limit) || 0);
  if (limit === 0) return [];

  let endIndex = chat.length - 1;
  const currentInput = options?.currentUserInput ?? '';
  if (endIndex >= 0 && currentInput) {
    const tail = chat[endIndex] as PlotChatMessageLike;
    if (tail && tail.is_user === true && typeof tail.mes === 'string' && tail.mes === currentInput) {
      endIndex -= 1;
    }
  }

  const collected: string[] = [];
  for (let i = endIndex; i >= 0 && collected.length < limit; i -= 1) {
    const message = chat[i] as PlotChatMessageLike;
    if (!message || message.is_user !== true) continue;
    if (message._qrf_from_planning === true) continue;
    const text = typeof message.mes === 'string' ? message.mes : '';
    if (!text.trim()) continue;
    collected.unshift(text);
  }
  return collected;
}
