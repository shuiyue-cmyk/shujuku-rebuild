/**
 * domain/continuation/agent/worldbook-snapshot.ts — Read-only worldbook
 * snapshot for the continuation agent (#18), ported from upstream
 * `d681465c` `agent/agent-worldbook-read.ts` + `worldbook-context.ts`.
 *
 * At run start the enabled entries are pre-fetched once through
 * `IHostGateway` into an immutable in-run snapshot, so catalog / search /
 * close reads all see the same frozen view. Capture is strictly read-only:
 * it only ever calls `getCharacterWorldbookBinding`,
 * `resolveRawWorldbookName`, `isWorldbookAvailable`, and
 * `getWorldbookEntries` — it never creates/updates/deletes worldbook entries.
 *
 * Enabled semantics mirror the injection pipeline (`read-scope`): entry
 * `enabled`, plugin-side `enabledEntriesByBook` allowlist (missing/empty
 * list = select all), and default-blocked entries excluded unless the user
 * explicitly selected that uid. Summary entries and the summary index are
 * presented by their own digests, so they stay out of the readable domain.
 */

import type { IHostGateway, Logger, WorldbookEntryRecord } from '../../../core/contracts';
import { NOOP_LOGGER } from '../../../core/contracts';
import {
  buildWorldbookEntryDisplayLabel,
  isEntryExplicitlySelected,
  isSummaryIndexEntry,
  isWorldbookEntryBlockedByDefault,
  stripIsolationPrefix,
} from '../../worldbook/comment-meta';
import { normalizeWorldbookSourceMode, resolveTargetWorldbooks } from '../../worldbook/read-scope';

/** One enabled worldbook entry as frozen into a snapshot. */
export interface ContinuationWorldbookEntryView {
  readonly bookName: string;
  readonly uid: string;
  readonly title: string;
  readonly keys: readonly string[];
  readonly constant: boolean;
  /** Mirrors worldbook `preventRecursion`: body stays out of later-keyword scans. */
  readonly preventRecursion?: boolean;
  /** Mirrors worldbook `excludeRecursion`: only the base scan text counts. */
  readonly excludeRecursion?: boolean;
  readonly content: string;
  /** Token estimate for read-budget decisions (see `estimateWorldbookTokens`). */
  readonly tokens: number;
}

/** One continuation run's immutable worldbook snapshot. */
export interface ContinuationWorldbookSnapshot {
  readonly entries: readonly ContinuationWorldbookEntryView[];
  /** False when the host could not be read at all (binding unavailable or every book failed). */
  readonly available: boolean;
  /** Resolved raw book names that were attempted, in read order. */
  readonly bookNames: readonly string[];
  /** Books whose fetch failed (partial snapshots stay usable; see `available`). */
  readonly failedBookNames: readonly string[];
}

/** Worldbook source modes honored by the snapshot (CT-33; mirrors read-scope). */
export type ContinuationWorldbookSourceMode = 'character' | 'manual' | 'chat' | 'active';

/** Minimal persisted worldbook-read config accepted by the snapshot (CT-33). */
export interface ContinuationWorldbookSourceConfig {
  readonly sourceMode?: ContinuationWorldbookSourceMode | WorldbookSourceModeString;
  readonly manualBookNames?: readonly string[];
  readonly enabledEntriesByBook?: Readonly<Record<string, readonly (number | string)[]>>;
  readonly includeConstantEntries?: boolean;
  readonly includeKeywordEntries?: boolean;
  readonly excludeDatabaseGenerated?: boolean;
}

type WorldbookSourceModeString = string;

export interface CaptureContinuationWorldbookSnapshotOptions {
  /** Explicit books to read; wins over the character binding when present. */
  readonly bookNames?: readonly string[];
  /**
   * Persisted worldbook source settings (CT-33): `'manual'` reads only
   * `manualBookNames`, `'active'` reads host story-receivable books plus the
   * character binding, `'character'`/`'chat'` read the binding. When set (via
   * this or `worldbookConfig`) it wins over the plain binding fallback.
   */
  readonly sourceMode?: ContinuationWorldbookSourceMode | WorldbookSourceModeString;
  /** Manual book names for `sourceMode: 'manual'` (and `'chat'` extras). */
  readonly manualBookNames?: readonly string[];
  /** Full persisted worldbook config; fields override the flat options above. */
  readonly worldbookConfig?: ContinuationWorldbookSourceConfig;
  /** Alias for `bookNames`; appended after it when both are given. */
  readonly selectedBookNames?: readonly string[];
  /** Plugin-side uid allowlist per book; missing/empty list per book = select all. */
  readonly enabledEntriesByBook?: Readonly<Record<string, readonly (number | string)[]>>;
  /** Token estimator; defaults to the deterministic CJK-aware approximation. */
  readonly tokenEstimator?: (text: string) => number;
  /** Keep summary / summary-index entries in the readable domain (default false). */
  readonly includeSummaryEntries?: boolean;
  readonly logger?: Logger;
  readonly signal?: AbortSignal;
}

export interface SearchWorldbookSnapshotOptions {
  readonly limit?: number;
  readonly caseSensitive?: boolean;
}

export type ContinuationWorldbookMatchField = 'title' | 'keys' | 'content';

export interface ContinuationWorldbookSearchHit {
  readonly bookName: string;
  readonly uid: string;
  readonly title: string;
  readonly keys: readonly string[];
  readonly constant: boolean;
  readonly tokens: number;
  readonly snippet: string;
  readonly matchedIn: ContinuationWorldbookMatchField;
  readonly score: number;
}

const SEARCH_SNIPPET_RADIUS = 60;
const MAX_TRIGGER_ROUNDS = 10;

/** Empty snapshot; `available=false` marks a host read failure (not "no entries"). */
export function buildEmptyContinuationWorldbookSnapshot(available: boolean = true): ContinuationWorldbookSnapshot {
  return Object.freeze({
    entries: Object.freeze([]) as readonly ContinuationWorldbookEntryView[],
    available,
    bookNames: Object.freeze([]) as readonly string[],
    failedBookNames: Object.freeze([]) as readonly string[],
  });
}

function abortError(): Error {
  const error: Error = new Error('Worldbook snapshot capture aborted');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal?: AbortSignal | null): void {
  if (signal?.aborted) throw abortError();
}

/**
 * Deterministic token approximation: CJK ideographs/kana/hangul count ~1
 * token each, everything else ~4 chars per token. Stable across runs (no
 * tokenizer dependency), which is all the read-budget labelling needs.
 */
export function estimateWorldbookTokens(text: string): number {
  if (!text) return 0;
  let weighted = 0;
  for (const ch of text) {
    const cp: number = ch.codePointAt(0) ?? 0;
    const isCjk: boolean =
      (cp >= 0x3040 && cp <= 0x30ff)
      || (cp >= 0x3400 && cp <= 0x9fff)
      || (cp >= 0xac00 && cp <= 0xd7af)
      || (cp >= 0xf900 && cp <= 0xfaff);
    weighted += isCjk ? 1 : 0.25;
  }
  return Math.max(1, Math.ceil(weighted));
}

/** Summary-entry display name (`总结条目3` / `小总结条目12`) after isolation stripping. */
export function isContinuationSummaryEntryTitle(title: string): boolean {
  return /^(?:总结条目|小总结条目)\d+$/.test(title.trim());
}

function readEntryKeys(entry: WorldbookEntryRecord): string[] {
  const seen: Set<string> = new Set<string>();
  const keys: string[] = [];
  const pushAll = (list: readonly string[] | undefined): void => {
    for (const raw of list ?? []) {
      const key: string = String(raw ?? '').trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
  };
  pushAll(entry.keys);
  pushAll(entry.secondaryKeys);
  return keys;
}

/**
 * Allowlist for one book; null = book absent from the panel map = select all.
 * A present-but-empty list means the user unchecked every entry in that book
 * and must send ZERO entries (P0-18/CT-33) — it must never flip to allow-all.
 */
function allowlistForBook(
  enabledEntriesByBook: Readonly<Record<string, readonly (number | string)[]>> | undefined,
  bookName: string,
): ReadonlySet<string> | null {
  if (!enabledEntriesByBook || typeof enabledEntriesByBook !== 'object') return null;
  for (const key of Object.keys(enabledEntriesByBook)) {
    if (key.trim() !== bookName) continue;
    const list: readonly (number | string)[] | undefined = enabledEntriesByBook[key];
    if (!Array.isArray(list)) return new Set<string>();
    return new Set<string>(list.map((item: number | string): string => String(item).trim()));
  }
  return null;
}

async function resolveSnapshotBookNames(
  host: IHostGateway,
  options: CaptureContinuationWorldbookSnapshotOptions,
): Promise<string[]> {
  const explicit: string[] = [];
  const pushCandidate = (raw: string | null | undefined): void => {
    if (typeof raw !== 'string') return;
    const trimmed: string = raw.trim();
    if (trimmed) explicit.push(trimmed);
  };
  for (const name of options.bookNames ?? []) pushCandidate(name);
  for (const name of options.selectedBookNames ?? []) pushCandidate(name);

  let candidates: string[] = explicit;
  if (candidates.length === 0) {
    // CT-33: honor persisted source settings (manual/active/character/chat)
    // through the shared read-scope resolver instead of always reading only
    // the character binding.
    const cfg = options.worldbookConfig;
    const sourceModeRaw = cfg?.sourceMode ?? options.sourceMode;
    const manualBookNames = cfg?.manualBookNames ?? options.manualBookNames;
    if (sourceModeRaw !== undefined || manualBookNames !== undefined || cfg !== undefined) {
      const resolved = await resolveTargetWorldbooks(host, {
        // `normalizeWorldbookSourceMode` also yields the runtime-only 'active'
        // mode, which the shared resolver accepts at runtime (CT-33).
        sourceMode: normalizeWorldbookSourceMode(sourceModeRaw) as unknown as 'character',
        manualBookNames: manualBookNames ?? [],
        includeConstantEntries: cfg?.includeConstantEntries ?? true,
        includeKeywordEntries: cfg?.includeKeywordEntries ?? true,
        excludeDatabaseGenerated: cfg?.excludeDatabaseGenerated ?? false,
        ...(options.enabledEntriesByBook ?? cfg?.enabledEntriesByBook
          ? { enabledEntriesByBook: options.enabledEntriesByBook ?? cfg?.enabledEntriesByBook }
          : {}),
      });
      // resolveTargetWorldbooks already returns raw host names; seed the
      // dedupe/resolve loop below with them (resolve is idempotent).
      candidates = resolved;
    } else {
      const binding: { readonly primary: string | null; readonly additional: readonly string[] } =
        await host.getCharacterWorldbookBinding();
      candidates = [];
      if (binding.primary) candidates.push(binding.primary);
      candidates.push(...binding.additional);
    }
  }

  const resolved: string[] = [];
  const seen: Set<string> = new Set<string>();
  for (const candidate of candidates) {
    throwIfAborted(options.signal);
    const trimmed: string = candidate.trim();
    if (!trimmed) continue;
    let rawName: string | null = null;
    try {
      rawName = await host.resolveRawWorldbookName(trimmed);
    } catch {
      rawName = null; // Best effort: fall back to the candidate name itself.
    }
    const finalName: string = (rawName && rawName.trim()) || trimmed;
    if (seen.has(finalName)) continue;
    seen.add(finalName);
    resolved.push(finalName);
  }
  return resolved;
}

/**
 * Captures the enabled worldbook entries into a frozen read-only snapshot.
 *
 * Books come from `options.bookNames`/`selectedBookNames` when given,
 * otherwise the character binding (primary + additional), each resolved to
 * its raw host name. Entries are filtered to enabled + selected +
 * not-default-blocked, summary/index entries excluded, bodies preserved
 * verbatim (only the emptiness check trims). Host failures degrade to an
 * `available=false` (or partial, see `failedBookNames`) snapshot instead of
 * throwing; an aborted signal throws `AbortError`.
 */
export async function captureContinuationWorldbookSnapshot(
  host: IHostGateway,
  options: CaptureContinuationWorldbookSnapshotOptions = {},
): Promise<ContinuationWorldbookSnapshot> {
  const logger: Logger = options.logger ?? NOOP_LOGGER;
  throwIfAborted(options.signal);
  let hostAvailable = false;
  try {
    hostAvailable = host.isWorldbookAvailable();
  } catch {
    hostAvailable = false;
  }
  if (!hostAvailable) return buildEmptyContinuationWorldbookSnapshot(false);

  let bookNames: string[];
  try {
    bookNames = await resolveSnapshotBookNames(host, options);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    logger.warn(`Continuation worldbook snapshot: book resolution failed: ${error instanceof Error ? error.message : String(error)}`);
    return buildEmptyContinuationWorldbookSnapshot(false);
  }
  if (bookNames.length === 0) {
    return Object.freeze({
      entries: Object.freeze([]) as readonly ContinuationWorldbookEntryView[],
      available: true,
      bookNames: Object.freeze([]) as readonly string[],
      failedBookNames: Object.freeze([]) as readonly string[],
    });
  }

  const estimate: (text: string) => number = options.tokenEstimator ?? estimateWorldbookTokens;
  const effectiveEnabledEntries = options.enabledEntriesByBook ?? options.worldbookConfig?.enabledEntriesByBook;
  const entries: ContinuationWorldbookEntryView[] = [];
  const failedBookNames: string[] = [];

  for (const bookName of bookNames) {
    throwIfAborted(options.signal);
    let rawEntries: readonly WorldbookEntryRecord[];
    try {
      rawEntries = await host.getWorldbookEntries(bookName);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      logger.warn(`Continuation worldbook snapshot: reading "${bookName}" failed: ${error instanceof Error ? error.message : String(error)}`);
      failedBookNames.push(bookName);
      continue;
    }
    const allowlist: ReadonlySet<string> | null = allowlistForBook(effectiveEnabledEntries, bookName);
    for (const raw of rawEntries ?? []) {
      if (!raw || typeof raw !== 'object') continue;
      if (raw.enabled !== true) continue;
      const uid: string = String(raw.uid ?? '').trim();
      if (!uid) continue;
      const content: string = String(raw.content ?? '');
      if (!content.trim()) continue;
      if (allowlist !== null && !allowlist.has(uid)) continue;
      if (!options.includeSummaryEntries) {
        const baseTitle: string = stripIsolationPrefix(String(raw.comment ?? '')).baseComment.trim();
        if (isSummaryIndexEntry(raw) || isContinuationSummaryEntryTitle(baseTitle)) continue;
      }
      if (
        isWorldbookEntryBlockedByDefault(raw)
        && !isEntryExplicitlySelected(effectiveEnabledEntries, bookName, uid)
      ) continue;
      const rawType: string = String((raw.raw ?? {})['type'] ?? '');
      const entry: ContinuationWorldbookEntryView = Object.freeze({
        bookName,
        uid,
        title: buildWorldbookEntryDisplayLabel(raw),
        keys: Object.freeze(readEntryKeys(raw)),
        constant: raw.constant === true || rawType === 'constant',
        ...(raw.preventRecursion === true ? { preventRecursion: true } : {}),
        ...(raw.excludeRecursion === true ? { excludeRecursion: true } : {}),
        content,
        tokens: Math.max(0, Math.floor(estimate(content)) || 0),
      });
      entries.push(entry);
    }
  }

  const available: boolean = !(failedBookNames.length > 0 && failedBookNames.length >= bookNames.length);
  return Object.freeze({
    entries: Object.freeze(entries),
    available,
    bookNames: Object.freeze(bookNames.slice()),
    failedBookNames: Object.freeze(failedBookNames.slice()),
  });
}

function countOccurrences(haystackLower: string, needleLower: string): number {
  if (!needleLower) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const idx: number = haystackLower.indexOf(needleLower, from);
    if (idx < 0) return count;
    count += 1;
    from = idx + Math.max(1, needleLower.length);
  }
}

function collectionSnippet(text: string, needle: string, caseSensitive: boolean): string {
  const flat: string = text.replace(/\s+/g, ' ').trim();
  const haystack: string = caseSensitive ? flat : flat.toLowerCase();
  const needleNorm: string = caseSensitive ? needle : needle.toLowerCase();
  const idx: number = haystack.indexOf(needleNorm);
  if (idx < 0) return flat.slice(0, SEARCH_SNIPPET_RADIUS * 2);
  const start: number = Math.max(0, idx - SEARCH_SNIPPET_RADIUS);
  const end: number = Math.min(flat.length, idx + needleNorm.length + SEARCH_SNIPPET_RADIUS);
  const head: string = start > 0 ? '…' : '';
  const tail: string = end < flat.length ? '…' : '';
  return `${head}${flat.slice(start, end)}${tail}`;
}

/**
 * Structured keyword search over a snapshot (title > keys > content).
 * Case-insensitive unless `caseSensitive` is set; empty query returns [].
 * Hits are score-ordered (stable by snapshot order on ties) and limited.
 */
export function searchWorldbookSnapshot(
  snapshot: ContinuationWorldbookSnapshot,
  query: string,
  options: SearchWorldbookSnapshotOptions = {},
): ContinuationWorldbookSearchHit[] {
  const needleRaw: string = String(query ?? '').trim();
  if (!needleRaw) return [];
  const caseSensitive: boolean = options.caseSensitive === true;
  const needle: string = caseSensitive ? needleRaw : needleRaw.toLowerCase();
  const limit: number = options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0
    ? Math.floor(options.limit)
    : 20;
  const scored: Array<{ hit: ContinuationWorldbookSearchHit; index: number }> = [];

  snapshot.entries.forEach((entry: ContinuationWorldbookEntryView, index: number): void => {
    const norm = (value: string): string => (caseSensitive ? value : value.toLowerCase());
    const titleHits: number = countOccurrences(norm(entry.title), needle);
    const keyHits: number = entry.keys.reduce(
      (sum: number, key: string): number => sum + countOccurrences(norm(key), needle),
      0,
    );
    const contentHits: number = countOccurrences(norm(entry.content), needle);
    if (titleHits === 0 && keyHits === 0 && contentHits === 0) return;
    const score: number = titleHits * 100 + keyHits * 40 + Math.min(contentHits, 20);
    const matchedIn: ContinuationWorldbookMatchField = titleHits > 0 ? 'title' : keyHits > 0 ? 'keys' : 'content';
    const snippetSource: string = matchedIn === 'content'
      ? entry.content
      : matchedIn === 'keys'
        ? entry.keys.join('、')
        : entry.title;
    scored.push({
      index,
      hit: {
        bookName: entry.bookName,
        uid: entry.uid,
        title: entry.title,
        keys: entry.keys,
        constant: entry.constant,
        tokens: entry.tokens,
        snippet: collectionSnippet(snippetSource, needleRaw, caseSensitive),
        matchedIn,
        score,
      },
    });
  });

  scored.sort((a: { hit: ContinuationWorldbookSearchHit; index: number }, b: { hit: ContinuationWorldbookSearchHit; index: number }): number => {
    if (b.hit.score !== a.hit.score) return b.hit.score - a.hit.score;
    return a.index - b.index;
  });
  return scored.slice(0, limit).map((item: { hit: ContinuationWorldbookSearchHit; index: number }): ContinuationWorldbookSearchHit => item.hit);
}

/** Reads one snapshot entry by book + uid (number or string uid); null when absent/disabled. */
export function readWorldbookSnapshotEntry(
  snapshot: ContinuationWorldbookSnapshot,
  bookName: string,
  uid: number | string,
): ContinuationWorldbookEntryView | null {
  const book: string = String(bookName ?? '').trim();
  const targetUid: string = String(uid ?? '').trim();
  if (!book || !targetUid) return null;
  return snapshot.entries.find((entry: ContinuationWorldbookEntryView): boolean => entry.bookName === book && entry.uid === targetUid) ?? null;
}

/** Reads several snapshot entries of one book by uid list, in snapshot order. */
export function readWorldbookSnapshotEntries(
  snapshot: ContinuationWorldbookSnapshot,
  bookName: string,
  uids: readonly (number | string)[],
): ContinuationWorldbookEntryView[] {
  const book: string = String(bookName ?? '').trim();
  const wanted: Set<string> = new Set<string>(uids.map((uid: number | string): string => String(uid ?? '').trim()).filter((uid: string): boolean => uid.length > 0));
  if (!book || wanted.size === 0) return [];
  return snapshot.entries.filter((entry: ContinuationWorldbookEntryView): boolean => entry.bookName === book && wanted.has(entry.uid));
}

/** Catalog excerpt: whitespace-flattened first 10 chars of the body. */
function entryExcerpt(content: string): string {
  const flat: string = content.replace(/\s+/g, ' ').trim();
  return flat.length <= 10 ? flat : `${flat.slice(0, 10)}…`;
}

/** Renders the enabled-entries catalog (one line per entry, with read addresses). */
export function renderContinuationWorldbookCatalog(snapshot: ContinuationWorldbookSnapshot): string {
  if (!snapshot.available) return '本轮世界书读取失败，目录不可用；请勿臆测世界书内容，可照常使用其他资料域。';
  if (snapshot.entries.length === 0) return '当前没有已启用的世界书条目。';
  const lines: string[] = snapshot.entries.map((entry: ContinuationWorldbookEntryView): string => {
    const keys: string = entry.keys.length ? entry.keys.join('、') : '（无）';
    return `- ${entry.title}｜关键词：${keys}｜摘要：${entryExcerpt(entry.content)}｜约 ${entry.tokens} token → 读取地址 $WORLDBOOK:${entry.bookName}:${entry.uid}`;
  });
  return `## 已启用的世界书条目（共 ${snapshot.entries.length} 条，只有这里列出的可读；行尾 token 数用于估算读取预算）\n${lines.join('\n')}`;
}

export const WORLDBOOK_BROWSE_NOTE =
  '这是全部已启用世界书条目的目录，不是命中清单，没有注入条目全文。需要哪一条就按行尾地址 read。也可以用 search，scope 设为 ["worldbook"]，按关键词在世界书域里检索。';

/** Browse catalog for outline-level agents: the note plus the catalog, never bodies. */
export function renderContinuationWorldbookBrowseCatalog(snapshot: ContinuationWorldbookSnapshot): string {
  return `${WORLDBOOK_BROWSE_NOTE}\n${renderContinuationWorldbookCatalog(snapshot)}`;
}

/** Renders full bodies for `$WORLDBOOK:book:uid1,uid2` close reads from a snapshot. */
export function renderContinuationWorldbookEntries(
  snapshot: ContinuationWorldbookSnapshot,
  bookName: string,
  uids: readonly (number | string)[],
): string {
  if (!snapshot.available) return '本轮世界书读取失败，无法精读条目。';
  const book: string = String(bookName ?? '').trim();
  const wanted: string[] = uids.map((uid: number | string): string => String(uid ?? '').trim()).filter((uid: string): boolean => uid.length > 0);
  if (!book || wanted.length === 0) return '世界书读取地址不完整：需要 $WORLDBOOK:书名:uid（逗号分隔多个 uid）。地址请从世界书目录复制。';
  const inBook: readonly ContinuationWorldbookEntryView[] = snapshot.entries.filter((entry: ContinuationWorldbookEntryView): boolean => entry.bookName === book);
  if (inBook.length === 0) return `已启用条目中不存在世界书「${book}」。可用地址见世界书目录；未启用的条目不可读。`;
  const parts: string[] = readWorldbookSnapshotEntries(snapshot, book, wanted)
    .map((entry: ContinuationWorldbookEntryView): string => `### ${entry.title}（${entry.bookName}#${entry.uid}）\n${entry.content}`);
  const missing: string[] = wanted.filter((uid: string): boolean => !inBook.some((entry: ContinuationWorldbookEntryView): boolean => entry.uid === uid));
  if (missing.length > 0) parts.push(`以下 uid 不存在于「${book}」的已启用条目中：${missing.join('、')}。地址请从世界书目录复制。`);
  return parts.join('\n\n');
}

/**
 * Trigger selection with the pipeline's cascade semantics: constants always
 * in; keyword entries matched iteratively (max 10 rounds) over base scan +
 * triggered, recursion-allowed bodies. Constant bodies join the base scan
 * unless `includeConstantContentInBaseScan` is false.
 */
export function selectTriggeredWorldbookEntries(
  entries: readonly ContinuationWorldbookEntryView[],
  scanText: string,
  options: { readonly includeConstantContentInBaseScan?: boolean } = {},
): ContinuationWorldbookEntryView[] {
  const includeConstantContent: boolean = options.includeConstantContentInBaseScan !== false;
  let baseScanText: string = String(scanText ?? '').toLowerCase();
  const constantEntries: ContinuationWorldbookEntryView[] = entries.filter((entry: ContinuationWorldbookEntryView): boolean => entry.constant);
  let keywordEntries: ContinuationWorldbookEntryView[] = entries.filter((entry: ContinuationWorldbookEntryView): boolean => !entry.constant);
  if (includeConstantContent) {
    const constantBaseText: string = constantEntries
      .filter((entry: ContinuationWorldbookEntryView): boolean => entry.preventRecursion !== true)
      .map((entry: ContinuationWorldbookEntryView): string => entry.content)
      .join('\n')
      .toLowerCase();
    if (constantBaseText) baseScanText = [baseScanText, constantBaseText].filter(Boolean).join('\n');
  }
  const triggered: Set<ContinuationWorldbookEntryView> = new Set<ContinuationWorldbookEntryView>(constantEntries);
  for (let depth = 0; depth < MAX_TRIGGER_ROUNDS; depth += 1) {
    const recursionSource: string = [...triggered]
      .filter((entry: ContinuationWorldbookEntryView): boolean => entry.preventRecursion !== true)
      .map((entry: ContinuationWorldbookEntryView): string => entry.content)
      .join('\n')
      .toLowerCase();
    const fullSearchText: string = `${baseScanText}\n${recursionSource}`;
    let changed = false;
    const remaining: ContinuationWorldbookEntryView[] = [];
    for (const entry of keywordEntries) {
      const keywords: string[] = entry.keys.map((key: string): string => key.toLowerCase()).filter((key: string): boolean => key.length > 0);
      const haystack: string = entry.excludeRecursion === true ? baseScanText : fullSearchText;
      if (keywords.length > 0 && keywords.some((keyword: string): boolean => haystack.includes(keyword))) {
        triggered.add(entry);
        changed = true;
      } else {
        remaining.push(entry);
      }
    }
    keywordEntries = remaining;
    if (!changed) break;
  }
  return entries.filter((entry: ContinuationWorldbookEntryView): boolean => triggered.has(entry));
}

/**
 * Renders full entry bodies for direct prompt injection (CT-33): the default
 * (non-agentic) continuation path previously received only a capped title
 * catalog, so worldbook-dependent prose never saw entry text. Bodies are
 * emitted verbatim until `maxChars`; overflow is noted, never silent.
 */
export function renderContinuationWorldbookFullText(
  snapshot: ContinuationWorldbookSnapshot,
  options: { readonly maxChars?: number } = {},
): string {
  if (!snapshot.available) return '';
  if (snapshot.entries.length === 0) return '';
  const maxChars: number = options.maxChars !== undefined && Number.isFinite(options.maxChars) && options.maxChars > 0
    ? Math.floor(options.maxChars)
    : 12000;
  const parts: string[] = [];
  let used = 0;
  let truncated = false;
  for (const entry of snapshot.entries) {
    const block = `### 《${entry.bookName}》${entry.title}（uid=${entry.uid}）\n${entry.content}`;
    if (used + block.length + 2 > maxChars) {
      truncated = true;
      break;
    }
    parts.push(block);
    used += block.length + 2;
  }
  if (truncated) {
    parts.push(`（世界书全文已达 ${maxChars} 字注入上限，其余条目请用 read $WORLDBOOK:书名:uid 精读）`);
  }
  return parts.join('\n\n');
}

/**
 * Returns a copy of the snapshot with every entry body passed through
 * `filter` (CT-30 context extract/exclude rules). Titles/keys are untouched;
 * entries emptied by the filter are dropped. Token estimates recompute.
 */
export function filterContinuationWorldbookSnapshot(
  snapshot: ContinuationWorldbookSnapshot,
  filter: (text: string) => string,
  tokenEstimator: (text: string) => number = estimateWorldbookTokens,
): ContinuationWorldbookSnapshot {
  if (!snapshot.available) return snapshot;
  const entries: ContinuationWorldbookEntryView[] = [];
  for (const entry of snapshot.entries) {
    const content = filter(entry.content);
    if (!content.trim()) continue;
    entries.push(Object.freeze({
      ...entry,
      content,
      tokens: Math.max(0, Math.floor(tokenEstimator(content)) || 0),
    }));
  }
  return Object.freeze({
    entries: Object.freeze(entries),
    available: snapshot.available,
    bookNames: snapshot.bookNames,
    failedBookNames: snapshot.failedBookNames,
  });
}

/** Renders cascade hits for the current scan text (catalogue of addresses, no bodies). */
export function renderContinuationWorldbookHits(snapshot: ContinuationWorldbookSnapshot, scanText: string): string {
  if (!snapshot.available) return '本轮世界书读取失败，无法给出命中提示；请勿臆测世界书内容。';
  if (snapshot.entries.length === 0) return '当前没有已启用的世界书条目，无命中提示。';
  const hits: ContinuationWorldbookEntryView[] = selectTriggeredWorldbookEntries(snapshot.entries, scanText);
  if (hits.length === 0) return '本轮语境没有命中任何世界书条目的关键词，也没有常开条目。需要设定时从世界书目录挑选精读。';
  const lines: string[] = hits.map((entry: ContinuationWorldbookEntryView): string =>
    `- ${entry.title}（${entry.constant ? '常开' : '关键词命中'}｜约 ${entry.tokens} token）→ $WORLDBOOK:${entry.bookName}:${entry.uid}`);
  return `以下条目与本轮语境直接相关（常开条目 + 按级联规则触发关键词的条目，规则与剧情推进、填表相同），本轮涉及对应设定时应精读：\n${lines.join('\n')}`;
}
