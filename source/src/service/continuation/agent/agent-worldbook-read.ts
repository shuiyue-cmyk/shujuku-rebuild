
import { getIsolationPrefix_ACU } from '../../worldbook/injection-engine-state';
import { getLorebookEntriesByNames_ACU, getWorldbookEntryKeywords_ACU } from '../../worldbook/pipeline';
import { getCurrentWorldbookConfig_ACU } from '../../settings/settings-readers';
import { isEntryBlocked_ACU, logWarn_ACU } from '../../../shared/utils';
import { isEntryExplicitlySelected_ACU } from '../../../shared/worldbook-entry-selection';
import {
  isSummaryIndexEntryComment_ACU,
  isSummaryEntryComment_ACU,
  normalizeGeneratedComment_ACU,
  resolveRelevantBookNames_ACU,
} from '../worldbook-context';
import { countAgentTokens_ACU } from './agent-token-budget';

export interface AgentWorldbookEntryView_ACU {
  bookName: string;
  uid: string;
  title: string;
  keys: string[];
  constant: boolean;
  preventRecursion?: boolean;
  excludeRecursion?: boolean;
  content: string;
  tokens: number;
}

export interface AgentWorldbookSnapshot_ACU {
  entries: AgentWorldbookEntryView_ACU[];
  available: boolean;
}

export function buildEmptyAgentWorldbookSnapshot_ACU(available = true): AgentWorldbookSnapshot_ACU {
  return { entries: [], available };
}

function isRecord_ACU(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readEntryKeys_ACU(entry: Record<string, unknown>): string[] {
  return getWorldbookEntryKeywords_ACU(entry);
}

function isEntrySelected_ACU(bookName: string, uid: string, enabledEntriesMap: unknown): boolean {
  if (!isRecord_ACU(enabledEntriesMap) || !Object.keys(enabledEntriesMap).length) return true;
  const list = enabledEntriesMap[bookName];
  if (typeof list === 'undefined' || !Array.isArray(list)) return true;
  return list.some(item => String(item) === uid);
}

const entryTokenCache_ACU = new Map<string, { content: string; tokens: number }>();
const ENTRY_TOKEN_CACHE_BUDGET_CHARS_ACU = 512 * 1024;
let entryTokenCacheChars_ACU = 0;

export function readEntryTokenCacheStats_ACU(): { entries: number; retainedChars: number; maxRetainedChars: number } {
  return {
    entries: entryTokenCache_ACU.size,
    retainedChars: entryTokenCacheChars_ACU,
    maxRetainedChars: ENTRY_TOKEN_CACHE_BUDGET_CHARS_ACU,
  };
}

async function countEntryTokens_ACU(bookName: string, uid: string, content: string): Promise<number> {
  const key = JSON.stringify([bookName, uid]);
  const cached = entryTokenCache_ACU.get(key);
  if (cached?.content === content) return cached.tokens;
  const counted = await countAgentTokens_ACU(content);
  if (content.length > ENTRY_TOKEN_CACHE_BUDGET_CHARS_ACU) return counted;
  if (entryTokenCacheChars_ACU + content.length > ENTRY_TOKEN_CACHE_BUDGET_CHARS_ACU) {
    entryTokenCache_ACU.clear();
    entryTokenCacheChars_ACU = 0;
  }
  const stale = entryTokenCache_ACU.get(key);
  if (stale) entryTokenCacheChars_ACU -= stale.content.length;
  entryTokenCache_ACU.set(key, { content, tokens: counted });
  entryTokenCacheChars_ACU += content.length;
  return counted;
}

export async function loadAgentWorldbookSnapshot_ACU(): Promise<AgentWorldbookSnapshot_ACU> {
  try {
    const bookNames = await resolveRelevantBookNames_ACU();
    if (!bookNames.length) return buildEmptyAgentWorldbookSnapshot_ACU();
    const entriesByBook = await getLorebookEntriesByNames_ACU(bookNames);
    const isolationPrefix = getIsolationPrefix_ACU();
    const enabledEntriesMap = getCurrentWorldbookConfig_ACU()?.enabledEntries;

    const entries: AgentWorldbookEntryView_ACU[] = [];
    const pendingTokens: Array<{ index: number; bookName: string; uid: string; content: string }> = [];
    for (const bookName of bookNames) {
      for (const raw of entriesByBook[bookName] ?? []) {
        if (!isRecord_ACU(raw)) continue;
        if (raw.enabled !== true) continue;
        const uid = String(raw.uid ?? '').trim();
        const title = normalizeGeneratedComment_ACU(raw, isolationPrefix);
        const content = String(raw.content ?? '');
        if (isSummaryEntryComment_ACU(title)) continue;
        if (!uid || !content.trim()) continue;
        if (!isEntrySelected_ACU(bookName, uid, enabledEntriesMap)) continue;
        if (isEntryBlocked_ACU(raw) && !isEntryExplicitlySelected_ACU(enabledEntriesMap, bookName, uid)) continue;
        if (isSummaryIndexEntryComment_ACU(title)) continue;
        pendingTokens.push({ index: entries.length, bookName, uid, content });
        entries.push({
          bookName,
          uid,
          title: title || `条目 ${uid}`,
          keys: readEntryKeys_ACU(raw),
          constant: raw.type === 'constant',
          preventRecursion: raw.prevent_recursion === true,
          excludeRecursion: raw.exclude_recursion === true,
          content,
          tokens: 0,
        });
      }
    }
    const countedTokens = await Promise.all(
      pendingTokens.map(pending => countEntryTokens_ACU(pending.bookName, pending.uid, pending.content)),
    );
    for (let i = 0; i < pendingTokens.length; i++) {
      entries[pendingTokens[i].index].tokens = countedTokens[i];
    }
    return { entries, available: true };
  } catch (error) {
    logWarn_ACU('[Continuation][Agent] 世界书快照预取失败，本轮目录与搜索将不含世界书。', { error: error instanceof Error ? error.message : String(error) });
    return buildEmptyAgentWorldbookSnapshot_ACU(false);
  }
}

function entryExcerpt_ACU(content: string): string {
  const flat = content.replace(/\s+/g, ' ').trim();
  return flat.length <= 10 ? flat : `${flat.slice(0, 10)}…`;
}

export function renderAgentWorldbookCatalog_ACU(snapshot: AgentWorldbookSnapshot_ACU): string {
  if (!snapshot.available) return '本轮世界书读取失败，目录不可用；请勿臆测世界书内容，可照常使用其他资料域。';
  if (!snapshot.entries.length) return '当前没有已启用的世界书条目。';
  const lines = snapshot.entries.map(entry => {
    const keys = entry.keys.length ? entry.keys.join('、') : '（无）';
    return `- ${entry.title}｜关键词：${keys}｜摘要：${entryExcerpt_ACU(entry.content)}｜约 ${entry.tokens} token → 读取地址 $WORLDBOOK:${entry.bookName}:${entry.uid}`;
  });
  return `## 已启用的世界书条目（共 ${snapshot.entries.length} 条，只有这里列出的可读；行尾 token 数用于估算读取预算）\n${lines.join('\n')}`;
}

export function selectTriggeredWorldbookEntries_ACU(
  entries: readonly AgentWorldbookEntryView_ACU[],
  scanText: string,
  options?: { includeConstantContentInBaseScan?: boolean },
): AgentWorldbookEntryView_ACU[] {
  const includeConstantContent = options?.includeConstantContentInBaseScan !== false;
  let baseScanText = String(scanText ?? '').toLowerCase();
  const constantEntries = entries.filter(entry => entry.constant);
  let keywordEntries = entries.filter(entry => !entry.constant);
  if (includeConstantContent) {
    const constantBaseText = constantEntries
      .filter(entry => entry.preventRecursion !== true)
      .map(entry => entry.content)
      .join('\n')
      .toLowerCase();
    if (constantBaseText) baseScanText = [baseScanText, constantBaseText].filter(Boolean).join('\n');
  }
  const triggered = new Set<AgentWorldbookEntryView_ACU>(constantEntries);
  for (let depth = 0; depth < 10; depth += 1) {
    const recursionSource = [...triggered]
      .filter(entry => entry.preventRecursion !== true)
      .map(entry => entry.content)
      .join('\n')
      .toLowerCase();
    const fullSearchText = `${baseScanText}\n${recursionSource}`;
    let changed = false;
    const remaining: AgentWorldbookEntryView_ACU[] = [];
    for (const entry of keywordEntries) {
      const keywords = entry.keys.map(key => key.toLowerCase()).filter(Boolean);
      const haystack = entry.excludeRecursion === true ? baseScanText : fullSearchText;
      if (keywords.length > 0 && keywords.some(keyword => haystack.includes(keyword))) {
        triggered.add(entry);
        changed = true;
      } else {
        remaining.push(entry);
      }
    }
    keywordEntries = remaining;
    if (!changed) break;
  }
  return entries.filter(entry => triggered.has(entry));
}

export function renderAgentWorldbookHits_ACU(snapshot: AgentWorldbookSnapshot_ACU, scanText: string): string {
  if (!snapshot.available) return '本轮世界书读取失败，无法给出命中提示；请勿臆测世界书内容。';
  if (!snapshot.entries.length) return '当前没有已启用的世界书条目，无命中提示。';
  const hits = selectTriggeredWorldbookEntries_ACU(snapshot.entries, scanText);
  if (!hits.length) return '本轮语境没有命中任何世界书条目的关键词，也没有常开条目。需要设定时从世界书目录挑选精读。';
  const lines = hits.map(entry =>
    `- ${entry.title}（${entry.constant ? '常开' : '关键词命中'}｜约 ${entry.tokens} token）→ $WORLDBOOK:${entry.bookName}:${entry.uid}`);
  return `以下条目与本轮语境直接相关（常开条目 + 按级联规则触发关键词的条目，规则与剧情推进、填表相同），本轮涉及对应设定时应精读：\n${lines.join('\n')}`;
}

export const WORLDBOOK_BROWSE_NOTE_ACU = '这是全部已启用世界书条目的目录，不是命中清单，没有注入条目全文。需要哪一条就按行尾地址 read。也可以用 search，scope 设为 ["worldbook"]，按关键词在世界书域里检索。';

export function renderAgentWorldbookBrowseCatalog_ACU(snapshot: AgentWorldbookSnapshot_ACU): string {
  return `${WORLDBOOK_BROWSE_NOTE_ACU}\n${renderAgentWorldbookCatalog_ACU(snapshot)}`;
}

export function renderAgentWorldbookEntries_ACU(snapshot: AgentWorldbookSnapshot_ACU, bookName: string, uids: readonly string[]): string {
  if (!snapshot.available) return '本轮世界书读取失败，无法精读条目。';
  const book = String(bookName ?? '').trim();
  const wanted = uids.map(uid => String(uid ?? '').trim()).filter(Boolean);
  if (!book || !wanted.length) return '世界书读取地址不完整：需要 $WORLDBOOK:书名:uid（逗号分隔多个 uid）。地址请从世界书目录复制。';
  const inBook = snapshot.entries.filter(entry => entry.bookName === book);
  if (!inBook.length) return `已启用条目中不存在世界书「${book}」。可用地址见世界书目录；未启用的条目不可读。`;
  const found = inBook.filter(entry => wanted.includes(entry.uid));
  const missing = wanted.filter(uid => !inBook.some(entry => entry.uid === uid));
  const parts: string[] = found.map(entry => `### ${entry.title}（${entry.bookName}#${entry.uid}）\n${entry.content}`);
  if (missing.length) parts.push(`以下 uid 不存在于「${book}」的已启用条目中：${missing.join('、')}。地址请从世界书目录复制。`);
  return parts.join('\n\n');
}
