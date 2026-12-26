/**
 * domain/worldbook/read-scope.ts — Target worldbook resolution and filtered
 * entry collection for read/context assembly.
 *
 * Restored legacy (`d681465c`) semantics:
 * - A book with no entry in `enabledEntriesByBook` (or a `null`/`undefined`
 *   list) means "not configured = send all enabled entries in that book";
 *   an explicitly configured empty list `[]` means the user unchecked every
 *   entry in that book and sends ZERO entries from it (P0-18 — previously
 *   `size > 0` flipped "uncheck all" into "allow all"). The `active`
 *   (story-receivable) source ignores the list for selection entirely
 *   (explicit selections only force-include), matching legacy fill.
 * - Entries blocked by the legacy block words (rules/prompts/status bars…)
 *   are excluded by default unless the user explicitly selected that uid.
 * - Protected Agent-internal entries (`TavernDB-ACU-Agent*`) and, when
 *   `excludeDatabaseGenerated` is set, DB-generated entries are excluded.
 * - `sourceMode: 'active'` resolves every story-receivable worldbook:
 *   host-reported active/global books (when the host gateway exposes them)
 *   plus the character-card binding. The `WorldbookSourceMode` contract type
 *   does not yet include `'active'`, so it is accepted at runtime.
 *
 * Zero global mutable state, zero legacy imports.
 */

import type { IHostGateway, WorldbookEntryRecord } from '../../core/contracts';
import type { CollectedWorldbookEntry, WorldbookReadConfig, WorldbookSourceMode } from '../m4-contracts';
import {
  buildWorldbookEntryDisplayLabel,
  getEntryIsolationKey,
  isDatabaseGeneratedEntry,
  isOutlineTableEntry,
  isProtectedAgentEntry,
  isSummaryIndexEntry,
  isWorldbookEntryBlockedByDefault,
} from './comment-meta';

export type WorldbookReadSourceMode = WorldbookSourceMode | 'active';

/** Normalises any persisted source value; unknown values fall back to `character` (legacy default). */
export function normalizeWorldbookSourceMode(raw: unknown): WorldbookReadSourceMode {
  if (raw === 'manual' || raw === 'chat' || raw === 'active') return raw;
  return 'character';
}

type HostActiveWorldbooksMethod = (this: unknown) => unknown;

type HostWithActiveWorldbooks = IHostGateway & {
  readonly getActiveWorldbooks?: HostActiveWorldbooksMethod;
  readonly getGlobalWorldbooks?: HostActiveWorldbooksMethod;
  readonly getActiveWorldbookNames?: HostActiveWorldbooksMethod;
  readonly getActiveWorldbookNamesForFill?: HostActiveWorldbooksMethod;
};

/**
 * Normalises a host active/global worldbook listing: plain names, a single
 * name, or (defensively) objects carrying a `name`/`bookName`/`title`.
 */
function normalizeActiveWorldbookNames(value: unknown): string[] {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
    } else if (item !== null && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      for (const key of ['name', 'bookName', 'title'] as const) {
        const candidate = record[key];
        if (typeof candidate === 'string' && candidate.trim()) {
          out.push(candidate.trim());
          break;
        }
      }
    }
  }
  return out;
}

/**
 * Collects global/story-receivable worldbook names from whichever optional
 * host methods are present (`getActiveWorldbooks` / `getGlobalWorldbooks` /
 * `getActiveWorldbookNames` / `getActiveWorldbookNamesForFill`). Each source
 * is best-effort: a throwing host method never blocks the others or the
 * character-binding fallback (P0-18, legacy `getActiveWorldbookNamesForFill`).
 */
async function collectHostActiveWorldbookNames(host: IHostGateway): Promise<string[]> {
  const hostWithActive = host as HostWithActiveWorldbooks;
  const methods: readonly HostActiveWorldbooksMethod[] = [
    hostWithActive.getActiveWorldbooks,
    hostWithActive.getGlobalWorldbooks,
    hostWithActive.getActiveWorldbookNames,
    hostWithActive.getActiveWorldbookNamesForFill,
  ].filter((method): method is HostActiveWorldbooksMethod => typeof method === 'function');
  const names: string[] = [];
  for (const method of methods) {
    try {
      names.push(...normalizeActiveWorldbookNames(await method.call(host)));
    } catch {
      // Best-effort per source; remaining sources and binding still apply.
    }
  }
  return names;
}

function isOutlineOrSummaryIndexEntry(entry: WorldbookEntryRecord): boolean {
  return isOutlineTableEntry(entry) || isSummaryIndexEntry(entry);
}

function pushUnique(target: string[], seen: Set<string>, rawName: string | null | undefined): void {
  if (typeof rawName !== 'string') return;
  const trimmed = rawName.trim();
  if (!trimmed || seen.has(trimmed)) return;
  seen.add(trimmed);
  target.push(trimmed);
}

async function pushResolved(
  host: IHostGateway,
  target: string[],
  seen: Set<string>,
  candidate: string,
): Promise<void> {
  const trimmed = candidate.trim();
  if (!trimmed) return;
  const rawName = await host.resolveRawWorldbookName(trimmed);
  pushUnique(target, seen, rawName ?? trimmed);
}

async function pushCharacterBinding(
  host: IHostGateway,
  target: string[],
  seen: Set<string>,
): Promise<void> {
  const binding = await host.getCharacterWorldbookBinding();
  pushUnique(target, seen, binding.primary);
  for (const extra of binding.additional) {
    pushUnique(target, seen, extra);
  }
}

/**
 * Resolves the deduplicated ordered list of raw worldbook names to read
 * according to `config.sourceMode` (`'character'`, `'manual'`, `'chat'`, or
 * runtime `'active'`).
 */
export async function resolveTargetWorldbooks(
  host: IHostGateway,
  config: WorldbookReadConfig,
): Promise<string[]> {
  if (!host.isWorldbookAvailable()) {
    return [];
  }

  const mode = normalizeWorldbookSourceMode(config.sourceMode as unknown);
  const resolved: string[] = [];
  const seen = new Set<string>();

  if (mode === 'active') {
    // Story-receivable books (P0-18): global active books reported by the
    // host gateway first, merged with the character-card binding (legacy
    // `getActiveWorldbookNamesForFill` = global active + binding). Bare TT
    // without such a host method falls back to the binding alone.
    const activeNames = await collectHostActiveWorldbookNames(host);
    for (const name of activeNames) {
      await pushResolved(host, resolved, seen, name);
    }
    await pushCharacterBinding(host, resolved, seen);
    return resolved;
  }

  if (mode === 'character' || mode === 'chat') {
    await pushCharacterBinding(host, resolved, seen);
  }

  if (mode === 'manual' || mode === 'chat') {
    for (const candidate of config.manualBookNames) {
      const trimmed = candidate.trim();
      if (!trimmed) continue;
      const rawName = await host.resolveRawWorldbookName(trimmed);
      pushUnique(resolved, seen, rawName);
    }
  }

  return resolved;
}

function matchesKeyword(entry: WorldbookEntryRecord, lowerMatchText: string): boolean {
  if (!lowerMatchText) return false;

  const primaryKeys = (Array.isArray(entry.keys) ? entry.keys : [])
    .map(k => (typeof k === 'string' ? k.trim().toLowerCase() : ''))
    .filter(Boolean);
  const secondaryKeys = (Array.isArray(entry.secondaryKeys) ? entry.secondaryKeys : [])
    .map(k => (typeof k === 'string' ? k.trim().toLowerCase() : ''))
    .filter(Boolean);

  if (primaryKeys.length === 0 && secondaryKeys.length === 0) {
    return false;
  }

  const primaryMatched = primaryKeys.some(k => lowerMatchText.includes(k));
  const secondaryMatched = secondaryKeys.some(k => lowerMatchText.includes(k));

  if (entry.selective && primaryKeys.length > 0 && secondaryKeys.length > 0) {
    return primaryMatched && secondaryMatched;
  }

  return primaryMatched || secondaryMatched;
}

function formatCollectedEntry(bookName: string, displayLabel: string, entry: WorldbookEntryRecord): string {
  const content = entry.content.trim();
  return `[${bookName} | ${displayLabel}]\n${content}`;
}

/**
 * Reads an optional runtime isolation key from the config (the contract type
 * has no isolation field yet). `'*'` means "no isolation filtering".
 */
function readRuntimeIsolationKey(config: WorldbookReadConfig): string | undefined {
  const raw = (config as unknown as Record<string, unknown>)['isolationKey'];
  return typeof raw === 'string' ? raw.trim() : undefined;
}

/**
 * Loads entries from resolved target worldbooks, filters disabled, blocked,
 * DB-generated (when excluded) and protected Agent entries, applies the
 * per-mode `enabledEntriesByBook` selection semantics, matches constant and
 * keyword/secondaryKey entries against `matchText` (case-insensitive
 * substring), enforces optional `maxTotalChars` (oversize entries are skipped
 * and scanning continues), and formats combined context text.
 */
export async function collectWorldbookEntries(
  host: IHostGateway,
  config: WorldbookReadConfig,
  matchText = '',
): Promise<{ entries: CollectedWorldbookEntry[]; formattedText: string }> {
  const targetBooks = await resolveTargetWorldbooks(host, config);
  if (targetBooks.length === 0) {
    return { entries: [], formattedText: '' };
  }

  const maxTotalChars =
    config.maxTotalChars !== undefined && Number.isFinite(config.maxTotalChars)
      ? Math.max(0, Math.floor(config.maxTotalChars))
      : undefined;

  if (maxTotalChars === 0) {
    return { entries: [], formattedText: '' };
  }

  const mode = normalizeWorldbookSourceMode(config.sourceMode as unknown);
  const runtimeIsolationKey = readRuntimeIsolationKey(config);

  // Resolve enabledEntriesByBook keys to raw book names so alias/trimmed
  // panel keys still match the resolved target book (P2-1).
  const enabledByBook = config.enabledEntriesByBook ?? {};
  const allowedByRawBook = new Map<string, Set<string>>();
  for (const [key, list] of Object.entries(enabledByBook)) {
    if (!Array.isArray(list)) continue;
    const trimmedKey = key.trim();
    if (!trimmedKey) continue;
    const rawName = (await host.resolveRawWorldbookName(trimmedKey)) ?? trimmedKey;
    const existing = allowedByRawBook.get(rawName) ?? new Set<string>();
    for (const id of list) {
      existing.add(String(id));
    }
    allowedByRawBook.set(rawName, existing);
  }

  const lowerMatchText = matchText.toLowerCase();
  const entries: CollectedWorldbookEntry[] = [];
  const formattedChunks: string[] = [];
  let totalChars = 0;

  for (const bookName of targetBooks) {
    const bookEntries = await host.getWorldbookEntries(bookName);
    const allowedUidSet = allowedByRawBook.get(bookName) ?? null;
    // P0-18: presence of a (resolved) list for this book is what counts, not
    // its size. Missing/`null` = not configured = select all; an explicit
    // empty list `[]` = user unchecked every entry in this book = ZERO.
    // (`active` still never filters; see `isSelected` below.)
    const hasAllowlist = allowedUidSet !== null;
    // The resolved allowlist only contains uids the user listed under a key
    // for this (raw) book, so membership is exactly an explicit selection.
    const isExplicitlySelected = (uid: number | string): boolean =>
      allowedUidSet !== null && allowedUidSet.has(String(uid));
    const isSelected = (uid: number | string): boolean => {
      if (mode === 'active') return true;
      if (!hasAllowlist) return true;
      return allowedUidSet!.has(String(uid));
    };

    for (const entry of bookEntries) {
      if (!entry.enabled) continue;
      if (isProtectedAgentEntry(entry)) continue;
      if (!isSelected(entry.uid)) continue;

      const explicitlySelected = isExplicitlySelected(entry.uid);
      if (isWorldbookEntryBlockedByDefault(entry) && !explicitlySelected) continue;

      const dbGenerated = isDatabaseGeneratedEntry(entry);
      if (config.excludeDatabaseGenerated && dbGenerated) continue;
      if (dbGenerated && runtimeIsolationKey !== undefined && runtimeIsolationKey !== '*') {
        // Even when generated entries are included, another isolation
        // slot's entries must never leak into this slot's context.
        const entryIso = getEntryIsolationKey(entry);
        if (entryIso !== null && entryIso !== runtimeIsolationKey) continue;
      }
      if (config.excludeOutlineAndSummaryIndex && isOutlineOrSummaryIndexEntry(entry)) continue;

      let matchedBy: 'constant' | 'keyword' | null = null;
      if (entry.constant) {
        if (config.includeConstantEntries) {
          matchedBy = 'constant';
        }
      } else if (config.includeKeywordEntries && matchesKeyword(entry, lowerMatchText)) {
        matchedBy = 'keyword';
      }
      // Story-receivable (`active`) explicit selections are force-included
      // even without a keyword hit (legacy forceIncludeEntry semantics).
      if (!matchedBy && mode === 'active' && explicitlySelected) {
        matchedBy = entry.constant ? 'constant' : 'keyword';
      }

      if (!matchedBy) continue;

      const displayLabel = buildWorldbookEntryDisplayLabel(entry);
      const chunk = formatCollectedEntry(bookName, displayLabel, entry);
      const separatorLen = formattedChunks.length > 0 ? 2 : 0; // '\n\n'
      const nextTotal = totalChars + separatorLen + chunk.length;

      if (maxTotalChars !== undefined && nextTotal > maxTotalChars) {
        // Skip only this oversize entry; later smaller entries may still fit.
        continue;
      }

      entries.push({
        bookName,
        entry,
        displayLabel,
        matchedBy,
      });
      formattedChunks.push(chunk);
      totalChars = nextTotal;
    }
  }

  return {
    entries,
    formattedText: formattedChunks.join('\n\n'),
  };
}
