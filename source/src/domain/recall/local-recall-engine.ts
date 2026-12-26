/**
 * domain/recall/local-recall-engine.ts — Pure local chronicle recall engine.
 *
 * Matches legacy local recall semantics: NFKC + lowercase normalization,
 * Chinese 2/3-char n-grams + whole Latin/code tokens, stop-word filtering,
 * concept synonym expansion, catalog entity alias boosting, weighted field
 * scoring (recallTags highest), exact index-code boost, signature dedup,
 * and pinning the latest `fixedCount` chronicle rows.
 *
 * Zero global mutable state, zero legacy imports.
 */

import {
  getSortedSheets,
  type TableCatalog,
  type TableCellValue,
  type TableRow,
  type TableSheet,
} from '../../core/table-model';
import type { ChronicleRecallRow, RecallHit } from '../m4-contracts';
import {
  applyExcludeRulesToText,
  parseContextBoundaryRules,
  type PlotContextBoundaryRule,
} from '../plot/plot-tag-utils';
import { DEFAULT_LOCAL_FIXED_COUNT, DEFAULT_MAX_RECALL_COUNT } from './recall-settings';

// ─── Constants ──────────────────────────────────────────────────────────────

const SUMMARY_SHEET_NAME_PATTERN = /纪要|大纲|总结|编年史|summary|chronicle|outline/i;

const STOP_WORDS: ReadonlySet<string> = new Set(
  '一个 一下 起来 什么 怎么 为什么 现在 这里 那里 他们 她们 我们 你们 自己 这个 那个 这些 那些 好像 还是 已经 只是 知道 看着 说道 说了 继续 时候 突然 然后 如果 可以 这样 那样 有些 你的 我的 他的 她的 没有 不是 有点 但是 于是 似乎 看了 一眼 了她 了他 的人 了吗 的是 的话 the and for was are you she her his that this with from'.split(' '),
);

const CONCEPT_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['约定', '誓言', '承诺', '许诺', '诺言'],
  ['失约', '违约', '背约', '食言'],
  ['背叛', '出卖', '叛变'],
  ['托付', '交托', '托管', '保管'],
  ['归还', '还给', '交还'],
  ['身世', '来历', '出身'],
  ['救命', '救下', '救了', '搭救'],
  ['告别', '分别', '道别'],
];

const PARTICLE_EDGE_PATTERN = /^[的了着过吗呢吧啊]|[的了着过吗呢吧啊]$/;
const INVALID_INDEX_CODE_PATTERN = /[<>\r\n]/;
const NOISE_TAG_NAMES = [
  'disclaimer',
  'JSONPatch',
  'Analysis',
  'UpdateVariable',
  'tucao',
  'StatusPlaceHolderImpl',
  'summary',
  'options',
  'thinking',
  'think',
  'thought',
  'review',
  'refine',
  'dm_check',
  'supplement',
] as const;

const NOISE_BLOCK_PATTERNS: readonly RegExp[] = NOISE_TAG_NAMES.map(
  tag => new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}\\s*>`, 'gi'),
);

/**
 * Built-in recall-floor exclude rules — the legacy time-recall plot preset's
 * `contextExcludeRules` (`d681465c` `DEFAULT_TIME_RECALL_PLOT_PRESET_ACU`):
 * literal `<tag` … `</tag>` boundaries for every built-in noise tag.
 */
export const DEFAULT_RECALL_CONTEXT_EXCLUDE_RULES: readonly PlotContextBoundaryRule[] =
  NOISE_TAG_NAMES.map(tag => ({ start: `<${tag}`, end: `</${tag}>` }));

export type RecallContextExcludeRule = PlotContextBoundaryRule;

/**
 * MVU variable-update blocks (legacy `stripMvuUpdateBlocks_ACU` semantics):
 * a block ends at its close tag, or — when unclosed — protects everything to
 * the end of the text so half-written variable updates never leak into recall.
 */
const MVU_UPDATE_BLOCK_PATTERN = /<(updatevariable|variableupdate|jsonpatch)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;

export interface CleanFloorTextForRecallOptions {
  /** Raw preset rules (JSON string / array / `{start,end}` objects / `"a|b"` strings). Merged with the built-in rules. */
  readonly excludeRules?: unknown;
  /** Legacy comma-separated exclude tags, used only when no explicit rules were produced. */
  readonly excludeTags?: string;
}

/**
 * Merges caller/preset exclude rules with the built-in time-recall rules,
 * deduplicated by exact `start`/`end` boundary pair (first occurrence wins).
 */
export function mergeRecallContextExcludeRules(
  presetRules?: unknown,
  legacyExcludeTags?: string,
): PlotContextBoundaryRule[] {
  const merged: PlotContextBoundaryRule[] = [];
  const seen = new Set<string>();
  const pushAll = (rules: readonly PlotContextBoundaryRule[]): void => {
    for (const rule of rules) {
      const key = `${rule.start}\u0000${rule.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({ start: rule.start, end: rule.end });
    }
  };
  pushAll(DEFAULT_RECALL_CONTEXT_EXCLUDE_RULES);
  pushAll(parseContextBoundaryRules(presetRules, legacyExcludeTags));
  return merged;
}

/** Removes every MVU update block (closed or unclosed-to-end). */
export function stripMvuUpdateBlocksForRecall(text: string): string {
  if (!text || typeof text !== 'string') return '';
  MVU_UPDATE_BLOCK_PATTERN.lastIndex = 0;
  const result = text.replace(MVU_UPDATE_BLOCK_PATTERN, ' ');
  MVU_UPDATE_BLOCK_PATTERN.lastIndex = 0;
  return result.trim();
}

/** Alias emphasising the unclosed-block-to-end behaviour. */
export const stripUnclosedMvuBlocksForRecall: typeof stripMvuUpdateBlocksForRecall =
  stripMvuUpdateBlocksForRecall;

const HTML_TAG_PATTERN = /<\/?[a-zA-Z][\w:.-]*(?:\s[^<>]*|\/)?>/g;
const LOCAL_RECALL_YIELD_INTERVAL_MS = 10;

/**
 * Strips reasoning/thinking blocks, status bars, MVU update blocks, and residual
 * HTML tags from a recent AI floor before tokenizing for local recall.
 *
 * Legacy `cleanDecisionRecallFloorText_ACU` order: preset `contextExcludeRules`
 * (merged with the built-in time-recall noise rules) first, then MVU blocks
 * (unclosed ones run to end of text), then any residual tags. Closed noise
 * blocks with whitespace variants (`</thinking >`, attributes) that literal
 * boundary matching misses are removed by the tag-pattern pass as before.
 */
export function cleanFloorTextForRecall(
  text: string,
  options?: CleanFloorTextForRecallOptions,
): string {
  if (!text || typeof text !== 'string') return '';
  let cleaned = text;
  const rules = mergeRecallContextExcludeRules(options?.excludeRules, options?.excludeTags);
  if (rules.length > 0) {
    cleaned = applyExcludeRulesToText(cleaned, rules);
  }
  for (const pattern of NOISE_BLOCK_PATTERNS) {
    cleaned = cleaned.replace(pattern, ' ');
  }
  cleaned = stripMvuUpdateBlocksForRecall(cleaned);
  cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, ' ');
  cleaned = cleaned.replace(HTML_TAG_PATTERN, ' ');
  return cleaned.replace(/\s+/g, ' ').trim();
}

/** Minimal chat-floor shape needed to recognise AI floors (宿主 `mes` records). */
export interface RecallChatFloorLike {
  readonly mes?: unknown;
  readonly is_user?: unknown;
  readonly is_system?: unknown;
  readonly role?: unknown;
}

/**
 * Wide-档 AI-floor test (legacy `isAiFloor`): not user, not system/hidden,
 * and not a `{role:'tool'}` tool-result floor. Narrator floors count as AI.
 */
export function isAiFloorForRecall(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const floor = message as RecallChatFloorLike;
  if (floor.is_user === true) return false;
  if (floor.is_system === true) return false;
  if (typeof floor.role === 'string' && floor.role.trim().toLowerCase() === 'tool') return false;
  return true;
}

/**
 * Last `count` AI floors of a chat, cleaned, chronological. User/system/tool
 * floors are skipped — `count` counts AI replies only, never arbitrary
 * mixed messages (the current user floor must not consume a slot).
 */
export function collectRecentAiFloors(
  chat: readonly unknown[] | null | undefined,
  count: number,
  options?: CleanFloorTextForRecallOptions,
): string[] {
  const limit = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (limit === 0 || !Array.isArray(chat)) return [];
  const floors: string[] = [];
  for (let index = chat.length - 1; index >= 0 && floors.length < limit; index -= 1) {
    const message: unknown = chat[index];
    if (!isAiFloorForRecall(message)) continue;
    const text = cleanFloorTextForRecall(String((message as RecallChatFloorLike).mes ?? ''), options);
    if (text) floors.unshift(text);
  }
  return floors;
}

function yieldToHost(): Promise<void> {
  return new Promise<void>(resolve => {
    if (typeof setTimeout === 'function') {
      setTimeout(resolve, 0);
    } else {
      resolve();
    }
  });
}
const TOKEN_SEGMENT_PATTERN = /[a-z0-9_]+|[\u3400-\u9fff]+|[\u3040-\u30ff\uac00-\ud7af]+/g;
const LATIN_START_PATTERN = /^[a-z0-9_]/;
const CODE_MENTION_PATTERN = /[a-z0-9_-]+/g;

const ENTITY_NAME_HEADER_PATTERN =
  /^(姓名|名字|名称|人名|人物名|角色名|人物姓名|角色姓名|物品名|物品名称|物品|地点名|地点名称|地点|组织名|组织名称|势力|阵营|name)$/;
const ENTITY_ALIAS_HEADER_PATTERN =
  /^(别名|别称|昵称|称呼|称号|绰号|外号|alias|aliases)$/;
const PLACEHOLDER_ENTITY_PATTERN = /^(未知|暂无|不详|无名|none|null|不明|n\/a)$/;

/** Legacy `d681465c` local-recall field weights (`local-recall.ts` `fields()`). */
const FIELD_WEIGHTS = {
  recallTags: 2.3,
  summary: 2.0,
  location: 1.8,
  dialogue: 1.4,
  timeSpan: 1.2,
  chronicle: 1.0,
} as const;

/** Flat entity-name hit weight (legacy `hits.set('@' + name, 2)`), independent of the matched field. */
const ENTITY_HIT_WEIGHT = 2;

const INDEX_CODE_HEADERS = ['编码索引', '索引编码', '纪要编码', 'index_code', 'code_index', '事件编码'] as const;
const SUMMARY_HEADERS = ['概要', '概览', '概述', '摘要', 'summary'] as const;
const CHRONICLE_HEADERS = ['纪要', '纪要内容', '纪要正文', '事件纪要', '详细纪要', '正文', 'chronicle'] as const;
const DIALOGUE_HEADERS = ['关键对话', '重要对话', '关键台词', '关键对白', 'key_dialogue'] as const;
const RECALL_TAG_HEADERS = ['召回标签', '召回锚点', 'recall_tags'] as const;
const TIME_SPAN_HEADERS = ['时间跨度', '时间', '阶段', '时段', 'time_span'] as const;
const LOCATION_HEADERS = ['地点', '位置', '场景', '场所', 'location'] as const;

// ─── Public Types ───────────────────────────────────────────────────────────

export interface ReadChronicleRowsResult {
  readonly rows: ChronicleRecallRow[];
  readonly sheetKey: string | null;
  readonly error?: string;
}

export interface LocalChronicleRecallOptions {
  readonly userInput: string;
  readonly recentMessages?: readonly string[];
  readonly catalog: TableCatalog | null | undefined;
  readonly fixedCount?: number;
  readonly maxRecallCount?: number;
  /** Active plot/time-recall preset `contextExcludeRules` (merged with built-in noise rules when cleaning floors). */
  readonly contextExcludeRules?: unknown;
  readonly contextExcludeTags?: string;
  readonly signal?: AbortSignal;
}

export interface LocalChronicleRecallResult {
  readonly hits: RecallHit[];
  readonly error?: string;
  /** Non-pinned candidate pool size (fixed rows excluded). */
  readonly candidateCount?: number;
  /** All scored non-pinned hits before the maxRecallCount cap / signature dedup. */
  readonly scored?: readonly RecallHit[];
  readonly fixed?: readonly RecallHit[];
}

// ─── Internal Helpers ───────────────────────────────────────────────────────

interface QueryTerm {
  readonly weight: number;
  readonly reason: string;
  readonly context: boolean;
}

interface ColumnLayout {
  readonly code: number;
  readonly summary: number;
  readonly chronicle: number;
  readonly dialogue: number;
  readonly recallTags: number;
  readonly timeSpan: number;
  readonly location: number;
}

function createAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error(
    typeof reason === 'string' && reason.length > 0 ? reason : 'Operation aborted',
  );
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

function normalizeText(value: unknown): string {
  return String(value ?? '').normalize('NFKC').toLowerCase().trim();
}

function normalizeHeader(value: unknown): string {
  return normalizeText(value).replace(/\s+/g, '');
}

function cellText(row: readonly TableCellValue[], colIndex: number): string {
  if (colIndex < 0 || colIndex >= row.length) return '';
  const value = row[colIndex];
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function findColumnIndex(headers: readonly string[], candidates: readonly string[]): number {
  for (let i = 0; i < headers.length; i += 1) {
    const h = headers[i];
    if (h !== undefined && candidates.includes(h)) {
      return i;
    }
  }
  return -1;
}

function detectColumns(headerRow: readonly TableCellValue[]): ColumnLayout {
  const headers = headerRow.map(normalizeHeader);
  return {
    code: findColumnIndex(headers, INDEX_CODE_HEADERS),
    summary: findColumnIndex(headers, SUMMARY_HEADERS),
    chronicle: findColumnIndex(headers, CHRONICLE_HEADERS),
    dialogue: findColumnIndex(headers, DIALOGUE_HEADERS),
    recallTags: findColumnIndex(headers, RECALL_TAG_HEADERS),
    timeSpan: findColumnIndex(headers, TIME_SPAN_HEADERS),
    location: findColumnIndex(headers, LOCATION_HEADERS),
  };
}

function hasContentColumn(layout: ColumnLayout): boolean {
  return Math.max(layout.summary, layout.chronicle, layout.dialogue, layout.recallTags) >= 0;
}

/** Strict chronicle-sheet priority (legacy `pickSummarySheetKeyByPriority_ACU`). */
const CHRONICLE_SHEET_PRIORITY: readonly string[] = ['纪要表', '总结表', '总体大纲'];

function findChronicleSheet(
  catalog: TableCatalog,
): { readonly sheetKey: string; readonly sheet: TableSheet } | null {
  const sheets = getSortedSheets(catalog);

  // Pass 0: exact-name priority 纪要表 > 总结表 > 总体大纲 (same-priority
  // keeps sorted order). A valid higher-priority sheet always wins, even
  // when orderNo would otherwise surface an outline/summary sheet first.
  for (const priorityName of CHRONICLE_SHEET_PRIORITY) {
    for (const entry of sheets) {
      if (entry.sheet.name.trim() !== priorityName) continue;
      const headerRow = entry.sheet.content[0];
      if (!Array.isArray(headerRow)) continue;
      const layout = detectColumns(headerRow);
      if (layout.code >= 0 && hasContentColumn(layout)) {
        return entry;
      }
    }
  }

  // Pass 1: sheet whose name matches chronicle/summary convention AND has valid columns.
  for (const entry of sheets) {
    if (!SUMMARY_SHEET_NAME_PATTERN.test(entry.sheet.name)) continue;
    const headerRow = entry.sheet.content[0];
    if (!Array.isArray(headerRow)) continue;
    const layout = detectColumns(headerRow);
    if (layout.code >= 0 && hasContentColumn(layout)) {
      return entry;
    }
  }

  // Pass 2: any sheet with valid index code + searchable content columns.
  for (const entry of sheets) {
    const headerRow = entry.sheet.content[0];
    if (!Array.isArray(headerRow)) continue;
    const layout = detectColumns(headerRow);
    if (layout.code >= 0 && hasContentColumn(layout)) {
      return entry;
    }
  }

  // Pass 3: sheet matching chronicle/summary name even if headers are broken (for diagnostics).
  for (const entry of sheets) {
    if (SUMMARY_SHEET_NAME_PATTERN.test(entry.sheet.name)) {
      return entry;
    }
  }

  return null;
}

function visitTokens(text: string, visit: (token: string) => void): void {
  const matches = text.match(TOKEN_SEGMENT_PATTERN);
  if (!matches) return;

  for (const part of matches) {
    if (LATIN_START_PATTERN.test(part)) {
      if (part.length > 1 && !STOP_WORDS.has(part)) {
        visit(part);
      }
      continue;
    }
    for (let i = 0; i < part.length - 1; i += 1) {
      const bigram = part.slice(i, i + 2);
      if (!STOP_WORDS.has(bigram)) {
        visit(bigram);
      }
      if (i + 2 < part.length) {
        visit(part.slice(i, i + 3));
      }
    }
  }
}

function extractEntityAliasGroups(
  catalog: TableCatalog | null | undefined,
  chronicleSheetKey?: string | null,
): string[][] {
  if (!catalog || typeof catalog !== 'object') return [];

  const groups: string[][] = [];
  const sheets = getSortedSheets(catalog);

  for (const { sheetKey, sheet } of sheets) {
    if (chronicleSheetKey && sheetKey === chronicleSheetKey) continue;
    const headerRow = sheet.content[0];
    if (!Array.isArray(headerRow)) continue;

    // Skip an obvious chronicle table if caller omitted chronicleSheetKey.
    if (!chronicleSheetKey) {
      const layout = detectColumns(headerRow);
      if (layout.code >= 0 && (layout.chronicle >= 0 || layout.recallTags >= 0)) {
        continue;
      }
    }

    const headers = headerRow.map(normalizeHeader);
    const nameCol = headers.findIndex(h => ENTITY_NAME_HEADER_PATTERN.test(h));
    const aliasCols: number[] = [];
    for (let i = 0; i < headers.length; i += 1) {
      const h = headers[i];
      if (h !== undefined && ENTITY_ALIAS_HEADER_PATTERN.test(h)) {
        aliasCols.push(i);
      }
    }

    if (nameCol < 0 && aliasCols.length === 0) continue;

    for (let r = 1; r < sheet.content.length; r += 1) {
      const row = sheet.content[r];
      if (!Array.isArray(row)) continue;

      const rawNames: string[] = [];
      if (nameCol >= 0) {
        rawNames.push(normalizeText(cellText(row, nameCol)));
      }
      for (const aliasCol of aliasCols) {
        const aliasRaw = normalizeText(cellText(row, aliasCol));
        if (!aliasRaw) continue;
        for (const piece of aliasRaw.split(/[,，、;|/\n]/)) {
          rawNames.push(piece);
        }
      }

      const unique = new Set<string>();
      for (const candidate of rawNames) {
        const cleaned = candidate.trim();
        if (cleaned.length < 2 || cleaned.length > 24) continue;
        if (PLACEHOLDER_ENTITY_PATTERN.test(cleaned)) continue;
        unique.add(cleaned);
      }
      if (unique.size > 0) {
        groups.push(Array.from(unique));
      }
    }
  }

  return groups;
}

function buildRowFields(row: ChronicleRecallRow): readonly (readonly [string, number])[] {
  return [
    [normalizeText(row.recallTags), FIELD_WEIGHTS.recallTags],
    [normalizeText(row.summary), FIELD_WEIGHTS.summary],
    [normalizeText(row.location), FIELD_WEIGHTS.location],
    [normalizeText(row.dialogue), FIELD_WEIGHTS.dialogue],
    [normalizeText(row.timeSpan), FIELD_WEIGHTS.timeSpan],
    [normalizeText(row.chronicle), FIELD_WEIGHTS.chronicle],
  ];
}

function buildRowSignature(row: ChronicleRecallRow): Set<string> {
  const sig = new Set<string>();
  const combined = normalizeText(`${row.summary} ${row.chronicle}`).slice(0, 1200);
  visitTokens(combined, word => {
    sig.add(word);
  });
  return sig;
}

function areSignaturesSimilar(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size === 0 || right.size === 0) return false;
  const minSize = Math.min(left.size, right.size);
  const maxSize = Math.max(left.size, right.size);
  if (minSize < 0.8 * maxSize) return false;

  let overlap = 0;
  for (const token of left) {
    if (right.has(token)) overlap += 1;
  }
  return overlap >= 0.8 * (left.size + right.size - overlap);
}

function buildQuery(
  userInput: string,
  recentMessages: readonly string[],
  entityGroups: readonly (readonly string[])[],
  cleanOptions?: CleanFloorTextForRecallOptions,
): {
  readonly terms: Map<string, QueryTerm>;
  readonly entities: readonly (readonly [string, QueryTerm])[];
  readonly normalizedQuery: string;
} {
  const terms = new Map<string, QueryTerm>();

  const addTerm = (
    term: string,
    weight: number,
    reason: string,
    context: boolean,
    allowParticleEdge: boolean,
  ): void => {
    if (!term || STOP_WORDS.has(term)) return;
    if (!allowParticleEdge && PARTICLE_EDGE_PATTERN.test(term)) return;
    const existing = terms.get(term);
    if (!existing || existing.weight < weight) {
      terms.set(term, { weight, reason, context });
    }
  };

  const normalizedQuery = normalizeText(userInput).slice(-4096);
  const floors = recentMessages.map(msg => normalizeText(cleanFloorTextForRecall(msg, cleanOptions)).slice(-1200));

  visitTokens(normalizedQuery, word => {
    addTerm(word, 1.0, word, false, false);
  });

  for (let i = 0; i < floors.length; i += 1) {
    const floorText = floors[i];
    if (!floorText) continue;
    const floorWeight = 0.22 / (floors.length - i);
    visitTokens(floorText, word => {
      addTerm(word, floorWeight, `前文·${word}`, true, false);
    });
  }

  // Concept synonym expansion
  for (const group of CONCEPT_SYNONYM_GROUPS) {
    const matched = group.find(word => normalizedQuery.includes(word));
    if (!matched) continue;
    for (const synonym of group) {
      addTerm(synonym, 0.46, `${matched}关联${synonym}`, false, true);
    }
  }

  // Entity & alias boosting from non-chronicle tables
  const entityTerms = new Map<string, QueryTerm>();
  for (const group of entityGroups) {
    const directMatch = group.find(name => normalizedQuery.includes(name));
    const matched = directMatch ?? group.find(name => floors.some(floor => floor.includes(name)));
    if (!matched) continue;

    const isDirect = directMatch !== undefined;
    const weight = isDirect ? 2.4 : 0.5;
    for (const name of group) {
      const existing = entityTerms.get(name);
      if (existing && existing.weight >= weight) continue;
      const prefix = isDirect ? '' : '前文·';
      const label = name === matched ? name : `${matched}→${name}`;
      entityTerms.set(name, {
        weight,
        context: !isDirect,
        reason: `${prefix}${label}`,
      });
    }
  }

  const rankedEntities = Array.from(entityTerms.entries())
    .sort((a, b) => b[1].weight - a[1].weight)
    .slice(0, 48);

  return { terms, entities: rankedEntities, normalizedQuery };
}

function deduplicateAndOrderRows(rows: readonly ChronicleRecallRow[]): ChronicleRecallRow[] {
  const byCode = new Map<string, ChronicleRecallRow>();
  for (const row of rows) {
    const code = normalizeText(row.indexCode);
    if (!code) continue;
    const existing = byCode.get(code);
    if (!existing || existing.rowIndex < row.rowIndex) {
      byCode.set(code, row);
    }
  }
  return Array.from(byCode.values()).sort((a, b) => a.rowIndex - b.rowIndex);
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Locates the chronicle/summary sheet inside `catalog` and extracts normalized
 * `ChronicleRecallRow` entries. Reports clear Chinese diagnostics when missing
 * headers, index code column, or searchable content columns.
 */
export function readChronicleRowsFromCatalog(
  catalog: TableCatalog | null | undefined,
): ReadChronicleRowsResult {
  if (!catalog || typeof catalog !== 'object') {
    return { rows: [], sheetKey: null, error: '没有找到纪要表。' };
  }

  const target = findChronicleSheet(catalog);
  if (!target) {
    return { rows: [], sheetKey: null, error: '没有找到纪要表。' };
  }

  const content = target.sheet.content;
  const headerRow = content[0];
  if (!Array.isArray(headerRow)) {
    return { rows: [], sheetKey: target.sheetKey, error: '纪要表没有表头。' };
  }

  const layout = detectColumns(headerRow);
  if (layout.code < 0) {
    return { rows: [], sheetKey: target.sheetKey, error: '纪要表缺少编码索引列。' };
  }
  if (!hasContentColumn(layout)) {
    return { rows: [], sheetKey: target.sheetKey, error: '纪要表没有可检索的内容列。' };
  }

  const rows: ChronicleRecallRow[] = [];
  for (let i = 1; i < content.length; i += 1) {
    const rawRow: TableRow | undefined = content[i];
    if (!Array.isArray(rawRow)) continue;

    const indexCode = cellText(rawRow, layout.code);
    if (!indexCode || INVALID_INDEX_CODE_PATTERN.test(indexCode)) continue;

    const summary = cellText(rawRow, layout.summary);
    const chronicle = cellText(rawRow, layout.chronicle);
    const dialogue = cellText(rawRow, layout.dialogue);
    const recallTags = cellText(rawRow, layout.recallTags);
    if (!(summary || chronicle || dialogue || recallTags)) continue;

    const rawRowId = layout.code !== 0 ? cellText(rawRow, 0) : '';
    const rowId = rawRowId || indexCode;

    rows.push({
      rowIndex: i - 1,
      rowId,
      indexCode,
      summary,
      chronicle,
      dialogue,
      recallTags,
      timeSpan: cellText(rawRow, layout.timeSpan),
      location: cellText(rawRow, layout.location),
    });
  }

  return { rows, sheetKey: target.sheetKey };
}

/**
 * Scans non-chronicle sheets (characters, items, locations, factions) for
 * name/alias columns and returns deduplicated normalized tokens.
 */
export function extractEntityAliasesFromCatalog(
  catalog: TableCatalog | null | undefined,
  chronicleSheetKey?: string | null,
): string[] {
  const groups = extractEntityAliasGroups(catalog, chronicleSheetKey);
  const result = new Set<string>();
  for (const group of groups) {
    for (const token of group) {
      result.add(token);
    }
  }
  return Array.from(result);
}

/**
 * Executes local chronicle recall against `catalog`.
 *
 * Always pins the latest `fixedCount` rows (`pinned: true`), selects up to
 * `maxRecallCount` top-scoring non-pinned rows, and returns the combined hits
 * sorted in ascending chronicle order (`row.rowIndex`).
 */
export function runLocalChronicleRecall(
  options: LocalChronicleRecallOptions,
): LocalChronicleRecallResult {
  throwIfAborted(options.signal);

  const parsed = readChronicleRowsFromCatalog(options.catalog);
  if (parsed.error) {
    return { hits: [], error: parsed.error, candidateCount: 0, scored: [], fixed: [] };
  }

  const ordered = deduplicateAndOrderRows(parsed.rows);
  if (ordered.length === 0) {
    return { hits: [], candidateCount: 0, scored: [], fixed: [] };
  }

  const fixedCount = Math.max(0, Math.floor(options.fixedCount ?? DEFAULT_LOCAL_FIXED_COUNT));
  const maxRecallCount = Math.max(0, Math.floor(options.maxRecallCount ?? DEFAULT_MAX_RECALL_COUNT));

  const splitIndex = Math.max(0, ordered.length - fixedCount);
  const fixedRows = ordered.slice(splitIndex);
  const poolRows = ordered.slice(0, splitIndex);

  const fixedHits: RecallHit[] = fixedRows.map(row => ({
    row,
    score: 0,
    pinned: true,
    reasons: ['近期固定'],
  }));

  if (poolRows.length === 0 || maxRecallCount === 0) {
    return { hits: fixedHits, candidateCount: poolRows.length, scored: [], fixed: fixedHits };
  }

  const entityGroups = extractEntityAliasGroups(options.catalog, parsed.sheetKey);
  const recentMessages = options.recentMessages ?? [];
  const { terms, entities, normalizedQuery } = buildQuery(
    options.userInput,
    recentMessages,
    entityGroups,
    { excludeRules: options.contextExcludeRules, excludeTags: options.contextExcludeTags },
  );

  const mentionedCodes = new Set(normalizedQuery.match(CODE_MENTION_PATTERN) ?? []);

  for (const [name, term] of entities) {
    terms.set(`@${name}`, term);
  }

  interface CandidateDoc {
    readonly row: ChronicleRecallRow;
    readonly termHits: Map<string, number>;
    readonly size: number;
    readonly exactCode: boolean;
  }

  const docFrequency = new Map<string, number>();
  const docs: CandidateDoc[] = [];
  let totalSize = 0;

  for (const row of poolRows) {
    throwIfAborted(options.signal);

    const termHits = new Map<string, number>();
    let size = 0;
    const fields = buildRowFields(row);

    for (const [fieldText, fieldWeight] of fields) {
      size += fieldText.length;
      if (!fieldText) continue;

      visitTokens(fieldText, word => {
        if (terms.has(word)) {
          termHits.set(word, (termHits.get(word) ?? 0) + fieldWeight);
        }
      });

      // Match multi-char concept synonyms directly in case a word spans >3 chars
      for (const group of CONCEPT_SYNONYM_GROUPS) {
        for (const synonym of group) {
          if (terms.has(synonym) && synonym.length >= 2 && fieldText.includes(synonym)) {
            const existing = termHits.get(synonym) ?? 0;
            if (existing === 0) {
              termHits.set(synonym, fieldWeight);
            }
          }
        }
      }
    }

    for (const [name] of entities) {
      // Legacy flat entity-hit weight (2), regardless of which field matched.
      if (fields.some(([fieldText]) => fieldText && fieldText.includes(name))) {
        termHits.set(`@${name}`, ENTITY_HIT_WEIGHT);
      }
    }

    for (const key of termHits.keys()) {
      docFrequency.set(key, (docFrequency.get(key) ?? 0) + 1);
    }

    totalSize += size;
    const exactCode = mentionedCodes.has(normalizeText(row.indexCode));
    if (termHits.size > 0 || exactCode) {
      docs.push({ row, termHits, size, exactCode });
    }
  }

  const avgSize = Math.max(1, totalSize / Math.max(1, poolRows.length));
  const idfMap = new Map<string, number>();
  for (const [key, freq] of docFrequency.entries()) {
    idfMap.set(key, Math.log(1 + (poolRows.length + 1) / (freq + 0.5)));
  }

  const latestPoolRow = poolRows[poolRows.length - 1];
  const latestPoolIndex = latestPoolRow ? latestPoolRow.rowIndex : 0;

  const scoredHits: RecallHit[] = [];
  for (const doc of docs) {
    throwIfAborted(options.signal);

    const evidence: Array<readonly [string, number]> = [];
    let queryScore = 0;
    let contextScore = 0;

    for (const [key, weightedCount] of doc.termHits.entries()) {
      const term = terms.get(key);
      const idf = idfMap.get(key);
      if (!term || idf === undefined) continue;

      const contribution =
        (term.weight * idf * (2.5 * weightedCount))
        / (weightedCount + 1.5 * (0.4 + (0.6 * doc.size) / avgSize));

      evidence.push([term.reason, contribution]);
      if (term.context) {
        contextScore += contribution;
      } else {
        queryScore += contribution;
      }
    }

    // Dampen scattered recent-context noise so explicit current-turn clues win.
    if (!doc.exactCode && queryScore === 0 && doc.termHits.size < 2 && contextScore < 0.8) {
      continue;
    }

    let finalScore = queryScore + (2 * contextScore) / (2 + contextScore);

    const reasons: string[] = [];
    evidence.sort((a, b) => b[1] - a[1]);
    for (const [reason] of evidence) {
      if (reasons.some(item => item.includes(reason) || reason.includes(item))) {
        continue;
      }
      reasons.push(reason);
      if (reasons.length >= 3) break;
    }

    if (doc.exactCode) {
      reasons.unshift('编码命中');
    }

    const age = Math.max(0, latestPoolIndex - doc.row.rowIndex);
    finalScore *= 1 + 0.08 / (1 + age / 25);
    const boundedScore = doc.exactCode
      ? 100 + Math.min(99, finalScore)
      : Math.min(99, finalScore);

    scoredHits.push({
      row: doc.row,
      score: boundedScore,
      pinned: false,
      reasons,
    });
  }

  scoredHits.sort((a, b) => b.score - a.score || b.row.rowIndex - a.row.rowIndex);

  const selectedHits: RecallHit[] = [...fixedHits];
  const acceptedSignatures: Set<string>[] = fixedRows.map(buildRowSignature);

  let nonPinnedCount = 0;
  for (const hit of scoredHits) {
    if (nonPinnedCount >= maxRecallCount) break;
    throwIfAborted(options.signal);

    const sig = buildRowSignature(hit.row);
    if (hit.score < 100 && acceptedSignatures.some(other => areSignaturesSimilar(sig, other))) {
      continue;
    }

    acceptedSignatures.push(sig);
    selectedHits.push(hit);
    nonPinnedCount += 1;
  }

  selectedHits.sort((a, b) => a.row.rowIndex - b.row.rowIndex);
  return { hits: selectedHits, candidateCount: poolRows.length, scored: scoredHits, fixed: fixedHits };
}

/**
 * Asynchronous local chronicle recall that cleans recent AI floors and yields
 * cooperatively to the host event loop every ~10ms while checking `AbortSignal`.
 */
export async function runLocalChronicleRecallAsync(
  options: LocalChronicleRecallOptions,
): Promise<LocalChronicleRecallResult> {
  throwIfAborted(options.signal);

  const parsed = readChronicleRowsFromCatalog(options.catalog);
  if (parsed.error) {
    return { hits: [], error: parsed.error, candidateCount: 0, scored: [], fixed: [] };
  }

  const ordered = deduplicateAndOrderRows(parsed.rows);
  if (ordered.length === 0) {
    return { hits: [], candidateCount: 0, scored: [], fixed: [] };
  }

  const fixedCount = Math.max(0, Math.floor(options.fixedCount ?? DEFAULT_LOCAL_FIXED_COUNT));
  const maxRecallCount = Math.max(0, Math.floor(options.maxRecallCount ?? DEFAULT_MAX_RECALL_COUNT));

  const splitIndex = Math.max(0, ordered.length - fixedCount);
  const fixedRows = ordered.slice(splitIndex);
  const poolRows = ordered.slice(0, splitIndex);

  const fixedHits: RecallHit[] = fixedRows.map(row => ({
    row,
    score: 0,
    pinned: true,
    reasons: ['近期固定'],
  }));

  if (poolRows.length === 0 || maxRecallCount === 0) {
    return { hits: fixedHits, candidateCount: poolRows.length, scored: [], fixed: fixedHits };
  }

  let lastYieldAt = Date.now();
  const maybeYield = async (): Promise<void> => {
    throwIfAborted(options.signal);
    if (Date.now() - lastYieldAt >= LOCAL_RECALL_YIELD_INTERVAL_MS) {
      await yieldToHost();
      throwIfAborted(options.signal);
      lastYieldAt = Date.now();
    }
  };

  const entityGroups = extractEntityAliasGroups(options.catalog, parsed.sheetKey);
  const recentMessages = options.recentMessages ?? [];
  const { terms, entities, normalizedQuery } = buildQuery(
    options.userInput,
    recentMessages,
    entityGroups,
    { excludeRules: options.contextExcludeRules, excludeTags: options.contextExcludeTags },
  );
  await maybeYield();

  const mentionedCodes = new Set(normalizedQuery.match(CODE_MENTION_PATTERN) ?? []);
  for (const [name, term] of entities) {
    terms.set(`@${name}`, term);
  }

  interface CandidateDoc {
    readonly row: ChronicleRecallRow;
    readonly termHits: Map<string, number>;
    readonly size: number;
    readonly exactCode: boolean;
  }

  const docFrequency = new Map<string, number>();
  const docs: CandidateDoc[] = [];
  let totalSize = 0;

  for (const row of poolRows) {
    await maybeYield();

    const termHits = new Map<string, number>();
    let size = 0;
    const fields = buildRowFields(row);

    for (const [fieldText, fieldWeight] of fields) {
      size += fieldText.length;
      if (!fieldText) continue;

      visitTokens(fieldText, word => {
        if (terms.has(word)) {
          termHits.set(word, (termHits.get(word) ?? 0) + fieldWeight);
        }
      });

      for (const group of CONCEPT_SYNONYM_GROUPS) {
        for (const synonym of group) {
          if (terms.has(synonym) && synonym.length >= 2 && fieldText.includes(synonym)) {
            const existing = termHits.get(synonym) ?? 0;
            if (existing === 0) {
              termHits.set(synonym, fieldWeight);
            }
          }
        }
      }
    }

    for (const [name] of entities) {
      // Legacy flat entity-hit weight (2), regardless of which field matched.
      if (fields.some(([fieldText]) => fieldText && fieldText.includes(name))) {
        termHits.set(`@${name}`, ENTITY_HIT_WEIGHT);
      }
    }

    for (const key of termHits.keys()) {
      docFrequency.set(key, (docFrequency.get(key) ?? 0) + 1);
    }

    totalSize += size;
    const exactCode = mentionedCodes.has(normalizeText(row.indexCode));
    if (termHits.size > 0 || exactCode) {
      docs.push({ row, termHits, size, exactCode });
    }
  }

  const avgSize = Math.max(1, totalSize / Math.max(1, poolRows.length));
  const idfMap = new Map<string, number>();
  for (const [key, freq] of docFrequency.entries()) {
    idfMap.set(key, Math.log(1 + (poolRows.length + 1) / (freq + 0.5)));
  }

  const latestPoolRow = poolRows[poolRows.length - 1];
  const latestPoolIndex = latestPoolRow ? latestPoolRow.rowIndex : 0;

  const scoredHits: RecallHit[] = [];
  for (const doc of docs) {
    await maybeYield();

    const evidence: Array<readonly [string, number]> = [];
    let queryScore = 0;
    let contextScore = 0;

    for (const [key, weightedCount] of doc.termHits.entries()) {
      const term = terms.get(key);
      const idf = idfMap.get(key);
      if (!term || idf === undefined) continue;

      const contribution =
        (term.weight * idf * (2.5 * weightedCount))
        / (weightedCount + 1.5 * (0.4 + (0.6 * doc.size) / avgSize));

      evidence.push([term.reason, contribution]);
      if (term.context) {
        contextScore += contribution;
      } else {
        queryScore += contribution;
      }
    }

    if (!doc.exactCode && queryScore === 0 && doc.termHits.size < 2 && contextScore < 0.8) {
      continue;
    }

    let finalScore = queryScore + (2 * contextScore) / (2 + contextScore);

    const reasons: string[] = [];
    evidence.sort((a, b) => b[1] - a[1]);
    for (const [reason] of evidence) {
      if (reasons.some(item => item.includes(reason) || reason.includes(item))) {
        continue;
      }
      reasons.push(reason);
      if (reasons.length >= 3) break;
    }

    if (doc.exactCode) {
      reasons.unshift('编码命中');
    }

    const age = Math.max(0, latestPoolIndex - doc.row.rowIndex);
    finalScore *= 1 + 0.08 / (1 + age / 25);
    const boundedScore = doc.exactCode
      ? 100 + Math.min(99, finalScore)
      : Math.min(99, finalScore);

    scoredHits.push({
      row: doc.row,
      score: boundedScore,
      pinned: false,
      reasons,
    });
  }

  scoredHits.sort((a, b) => b.score - a.score || b.row.rowIndex - a.row.rowIndex);

  const selectedHits: RecallHit[] = [...fixedHits];
  const acceptedSignatures: Set<string>[] = fixedRows.map(buildRowSignature);

  let nonPinnedCount = 0;
  for (const hit of scoredHits) {
    if (nonPinnedCount >= maxRecallCount) break;
    await maybeYield();

    const sig = buildRowSignature(hit.row);
    if (hit.score < 100 && acceptedSignatures.some(other => areSignaturesSimilar(sig, other))) {
      continue;
    }

    acceptedSignatures.push(sig);
    selectedHits.push(hit);
    nonPinnedCount += 1;
  }

  selectedHits.sort((a, b) => a.row.rowIndex - b.row.rowIndex);
  return { hits: selectedHits, candidateCount: poolRows.length, scored: scoredHits, fixed: fixedHits };
}
