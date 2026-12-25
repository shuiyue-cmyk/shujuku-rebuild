/**
 * domain/worldbook/read-scope.ts — Target worldbook resolution and filtered
 * entry collection for read/context assembly.
 *
 * Zero global mutable state, zero legacy imports.
 */

import type { IHostGateway, WorldbookEntryRecord } from '../../core/contracts';
import type { CollectedWorldbookEntry, WorldbookReadConfig } from '../m4-contracts';
import {
  buildWorldbookEntryDisplayLabel,
  isDatabaseGeneratedEntry,
  stripIsolationPrefix,
} from './comment-meta';

const OUTLINE_ENTRY_COMMENT = 'TavernDB-ACU-OutlineTable';
const SUMMARY_INDEX_ENTRY_COMMENT = 'TavernDB-ACU-CustomExport-纪要索引';

function isOutlineOrSummaryIndexEntry(entry: WorldbookEntryRecord): boolean {
  const comment = typeof entry.comment === 'string' ? entry.comment.trim() : '';
  if (!comment) return false;
  const { baseComment } = stripIsolationPrefix(comment);
  return (
    comment === OUTLINE_ENTRY_COMMENT ||
    baseComment === OUTLINE_ENTRY_COMMENT ||
    comment.startsWith(OUTLINE_ENTRY_COMMENT) ||
    baseComment.startsWith(OUTLINE_ENTRY_COMMENT) ||
    comment === SUMMARY_INDEX_ENTRY_COMMENT ||
    baseComment === SUMMARY_INDEX_ENTRY_COMMENT ||
    comment.startsWith(SUMMARY_INDEX_ENTRY_COMMENT) ||
    baseComment.startsWith(SUMMARY_INDEX_ENTRY_COMMENT)
  );
}

function pushUnique(target: string[], seen: Set<string>, rawName: string | null | undefined): void {
  if (typeof rawName !== 'string') return;
  const trimmed = rawName.trim();
  if (!trimmed || seen.has(trimmed)) return;
  seen.add(trimmed);
  target.push(trimmed);
}

/**
 * Resolves the deduplicated ordered list of raw worldbook names to read
 * according to `config.sourceMode` (`'character'`, `'manual'`, or `'chat'`).
 */
export async function resolveTargetWorldbooks(
  host: IHostGateway,
  config: WorldbookReadConfig,
): Promise<string[]> {
  if (!host.isWorldbookAvailable()) {
    return [];
  }

  const resolved: string[] = [];
  const seen = new Set<string>();

  if (config.sourceMode === 'character' || config.sourceMode === 'chat') {
    const binding = await host.getCharacterWorldbookBinding();
    pushUnique(resolved, seen, binding.primary);
    for (const extra of binding.additional) {
      pushUnique(resolved, seen, extra);
    }
  }

  if (config.sourceMode === 'manual' || config.sourceMode === 'chat') {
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
 * Loads entries from resolved target worldbooks, filters disabled and optionally
 * DB-generated entries, matches constant and keyword/secondaryKey entries against
 * `matchText` (case-insensitive substring), enforces optional `maxTotalChars`,
 * and formats combined context text.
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

  const lowerMatchText = matchText.toLowerCase();
  const entries: CollectedWorldbookEntry[] = [];
  const formattedChunks: string[] = [];
  let totalChars = 0;
  let budgetExceeded = false;

  for (const bookName of targetBooks) {
    if (budgetExceeded) break;
    const bookEntries = await host.getWorldbookEntries(bookName);

    const enabledList = config.enabledEntriesByBook?.[bookName];
    const allowedUidSet = Array.isArray(enabledList)
      ? new Set(enabledList.map(id => String(id)))
      : null;

    for (const entry of bookEntries) {
      if (!entry.enabled) continue;
      if (allowedUidSet && !allowedUidSet.has(String(entry.uid))) continue;
      if (config.excludeDatabaseGenerated && isDatabaseGeneratedEntry(entry)) continue;
      if (config.excludeOutlineAndSummaryIndex && isOutlineOrSummaryIndexEntry(entry)) continue;

      let matchedBy: 'constant' | 'keyword' | null = null;
      if (entry.constant) {
        if (config.includeConstantEntries) {
          matchedBy = 'constant';
        }
      } else if (config.includeKeywordEntries && matchesKeyword(entry, lowerMatchText)) {
        matchedBy = 'keyword';
      }

      if (!matchedBy) continue;

      const displayLabel = buildWorldbookEntryDisplayLabel(entry);
      const chunk = formatCollectedEntry(bookName, displayLabel, entry);
      const separatorLen = formattedChunks.length > 0 ? 2 : 0; // '\n\n'
      const nextTotal = totalChars + separatorLen + chunk.length;

      if (maxTotalChars !== undefined && nextTotal > maxTotalChars) {
        budgetExceeded = true;
        break;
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
