/**
 * domain/plot/plot-tag-utils.ts — Pure tag parsing, last-closed extraction,
 * template rendering, final directive assembly, and injection marker utilities.
 *
 * Zero global mutable state, zero side effects, zero `any`, zero `replaceAll`.
 */

export const PLOT_MARKER_START = '<!-- UDB_PLOT_START -->';
export const PLOT_MARKER_END = '<!-- UDB_PLOT_END -->';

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
  const injectOnly = options?.injectOnlyTags;
  const visibleEntries = injectOnly
    ? entries.filter(([tag]) => !injectOnly.has(tag.toLowerCase()))
    : entries;

  if (visibleEntries.length === 0 && options?.userInput === undefined) {
    return '';
  }

  if (trimmedTemplate) {
    const safeInput = options?.userInput !== undefined ? unwrapUserInput(options.userInput) : undefined;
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
      if (Object.prototype.hasOwnProperty.call(mergedTags, name)) {
        const direct = mergedTags[name];
        return typeof direct === 'string' ? direct.trim() : '';
      }
      return lowerLookup.get(name.toLowerCase()) ?? '';
    });

    if (options?.appendUnreferenced) {
      const extras = visibleEntries
        .filter(([tag]) => !referencedTags.has(tag.toLowerCase()))
        .map(([tag, content]) => `<${tag}>\n${content}\n</${tag}>`);
      if (extras.length > 0) {
        rendered = `${rendered.trimEnd()}\n\n${extras.join('\n\n')}`;
      }
    }

    return rendered.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  if (visibleEntries.length === 0) {
    return '';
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
