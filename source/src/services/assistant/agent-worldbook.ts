/**
 * Agent worldbook inspection and on-demand entry access.
 *
 * Scans the worldbook scope owned by Agent mode, builds a compact metadata
 * index (honoring the configured skill-metadata policy), and exposes
 * list/read/search tools so an AI agent can select relevant entries on demand
 * without loading full entry contents into the prompt up front.
 */

import {
  AGENT_WORLDBOOK_GREENLIGHT_PREFIX,
  WORLDBOOK_COMMENT_PREFIX,
} from '../../core/constants';
import type { AiToolCall, AiToolDefinition } from '../../core/types/ai';
import type { AgentWorldbookRef, WorldbookSkillMeta } from '../../core/types/assistant';
import type { WorldbookEntry, WorldbookEntryType } from '../../core/types/host';
import type {
  AgentSkillMetadataPolicy,
  AgentWorldbookControl,
  AgentWorldbookScope,
} from '../../core/types/settings';
import { throwIfAborted } from '../../core/utils/abort';
import { logWarn } from '../../core/utils/logger';
import { estimateTokens } from '../../core/utils/token-estimate';
import {
  getCharacterExtraWorldbooks,
  getPrimaryWorldbookName,
  getWorldbookEntries,
  listWorldbookNames,
  resolveWorldbookNameFromList,
} from '../../data/gateways/index';

// ─── External contracts ─────────────────────────────────────────────────────

export const AGENT_WORLDBOOK_TOOL_NAMES = {
  list: 'list_worldbook_entries',
  read: 'read_worldbook_entry',
  search: 'search_worldbook_entries',
} as const;

export interface AgentWorldbookBinding {
  primary: string | null;
  additional: string[];
}

/** Injectable worldbook access so the service never depends on live host globals in tests. */
export interface AgentWorldbookPort {
  listBookNames(): Promise<string[]>;
  getBookEntries(bookName: string): Promise<WorldbookEntry[]>;
  getCharacterBinding(): Promise<AgentWorldbookBinding>;
}

export function createDefaultAgentWorldbookPort(): AgentWorldbookPort {
  return {
    listBookNames: () => listWorldbookNames(),
    getBookEntries: (bookName) => getWorldbookEntries(bookName),
    async getCharacterBinding() {
      const primary = await getPrimaryWorldbookName();
      return { primary, additional: getCharacterExtraWorldbooks() };
    },
  };
}

export type SkillMetadataMap =
  | ReadonlyMap<string, WorldbookSkillMeta>
  | Readonly<Record<string, WorldbookSkillMeta>>;

export interface AgentWorldbookInspectOptions {
  skillMetadataPolicy?: AgentSkillMetadataPolicy;
  /** Used only for the `settings_map` policy; keys are `${bookName}::${uid}`. */
  skillMetadataMap?: SkillMetadataMap;
  signal?: AbortSignal | null;
}

export interface AgentWorldbookServiceOptions {
  port?: AgentWorldbookPort;
}

export interface AgentWorldbookSkippedBook {
  bookName: string;
  reason: string;
}

export interface AgentWorldbookIndexEntry {
  /** 1-based position inside the index. */
  index: number;
  ref: string;
  bookName: string;
  uid: string | number;
  label: string;
  keys: string[];
  type: WorldbookEntryType;
  tokens: number;
  hasSkill: boolean;
  description: string;
  triggerWhen: string;
  skillMeta: WorldbookSkillMeta | null;
}

export interface AgentWorldbookIndex {
  scope: AgentWorldbookScope;
  policy: AgentSkillMetadataPolicy;
  books: string[];
  entries: AgentWorldbookIndexEntry[];
  skippedBooks: AgentWorldbookSkippedBook[];
  totalEntries: number;
  totalTokens: number;
  builtAt: number;
}

export interface AgentWorldbookEntryView {
  ref: string;
  bookName: string;
  uid: string | number;
  label: string;
  comment: string;
  keys: string[];
  type: WorldbookEntryType;
  tokens: number;
  content: string;
  skillMeta: WorldbookSkillMeta | null;
}

export interface AgentWorldbookSearchHit {
  entry: AgentWorldbookIndexEntry;
  score: number;
  snippet: string;
}

export interface AgentWorldbookSearchResult {
  query: string;
  total: number;
  hits: AgentWorldbookSearchHit[];
}

export interface AgentWorldbookListResult {
  total: number;
  offset: number;
  limit: number;
  entries: AgentWorldbookIndexEntry[];
}

export interface AgentWorldbookSelectedEntry extends AgentWorldbookEntryView {
  refData: AgentWorldbookRef;
}

export type AgentWorldbookRejectionReason =
  | 'not_found'
  | 'out_of_scope'
  | 'duplicate'
  | 'limit_exceeded'
  | 'budget_exceeded';

export interface AgentWorldbookRejectedRef {
  bookName: string;
  uid: string | number;
  reason: AgentWorldbookRejectionReason;
}

export interface AgentWorldbookSelection {
  entries: AgentWorldbookSelectedEntry[];
  rejected: AgentWorldbookRejectedRef[];
  totalEntries: number;
  totalTokens: number;
}

export interface AgentWorldbookSelectOptions {
  maxEntries?: number;
  maxTokens?: number;
}

export interface AgentWorldbookToolExecution {
  ok: boolean;
  tool: string;
  text: string;
  data?: unknown;
}

// ─── Comment / skill metadata codec ─────────────────────────────────────────

// Factories (not shared instances): the `g` flag keeps lastIndex across exec calls.
export function createSkillMetaPattern(): RegExp {
  return /\n?<!--\s*ACU_SKILL_META_START\s*\n([\s\S]*?)\nACU_SKILL_META_END\s*-->\n?/g;
}

export function createTakeoverMetaPattern(): RegExp {
  return /\n?<!--\s*ACU_AGENT_WORLDBOOK_TAKEOVER_META_START\s*\n([\s\S]*?)\nACU_AGENT_WORLDBOOK_TAKEOVER_META_END\s*-->\n?/g;
}

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Removes any `ACU_SKILL_META` HTML-comment block from a comment or content string. */
export function stripWorldbookSkillMetaBlock(text: unknown): string {
  return normalizeText(text)
    .replace(createSkillMetaPattern(), '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Strict strip: only removes valid version-1 takeover metadata blocks. */
export function stripAgentTakeoverMetaBlock(comment: unknown): string {
  return normalizeText(comment)
    .replace(createTakeoverMetaPattern(), (block, rawMeta: string) => {
      try {
        const meta = JSON.parse(rawMeta.trim()) as Record<string, unknown>;
        return meta.version === 1 && meta.kind === 'agent_worldbook_takeover' ? '\n' : block;
      } catch {
        return block;
      }
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function parseWorldbookSkillMeta(raw: unknown): WorldbookSkillMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) return null;
  const updatedBy = record.updatedBy === 'agent-skillify' ? 'agent-skillify' : 'manual';
  const rawTk = Number(record.tk);
  const tk = Number.isFinite(rawTk) ? Math.max(0, Math.trunc(rawTk)) : 0;
  const updatedAt = Number(record.updatedAt);
  const meta: WorldbookSkillMeta = {
    version: 1,
    description: normalizeText(record.description).trim(),
    triggerWhen: normalizeText(record.triggerWhen).trim(),
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
    updatedBy,
  };
  if (tk > 0) meta.tk = tk;
  return meta;
}

function extractSkillMetaFromText(text: unknown): WorldbookSkillMeta | null {
  const match = createSkillMetaPattern().exec(normalizeText(text));
  if (!match) return null;
  try {
    return parseWorldbookSkillMeta(JSON.parse(match[1].trim()));
  } catch {
    return null;
  }
}

export function parseWorldbookSkillMetaFromComment(comment: unknown): WorldbookSkillMeta | null {
  return extractSkillMetaFromText(comment);
}

export function parseWorldbookSkillMetaFromContent(content: unknown): WorldbookSkillMeta | null {
  return extractSkillMetaFromText(content);
}

export function hasUsableWorldbookSkillMeta(meta: WorldbookSkillMeta | null | undefined): boolean {
  if (!meta) return false;
  return Boolean(meta.description) || Boolean(meta.triggerWhen) || (meta.tk ?? 0) > 0;
}

export function buildWorldbookEntryLabel(comment: unknown, uid: unknown, fallbackName?: unknown): string {
  const raw = normalizeText(comment).trim() || normalizeText(fallbackName).trim();
  const cleaned = stripWorldbookSkillMetaBlock(stripAgentTakeoverMetaBlock(raw))
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || `条目 ${uid}`;
}

export function skillMetadataKey(bookName: string, uid: string | number): string {
  return `${bookName}::${uid}`;
}

function readSkillMetadataFromMap(
  map: SkillMetadataMap | undefined,
  bookName: string,
  uid: string | number,
): WorldbookSkillMeta | null {
  if (!map) return null;
  const keys = [skillMetadataKey(bookName, uid), `${bookName}#${uid}`];
  if (typeof (map as ReadonlyMap<string, WorldbookSkillMeta>).get === 'function') {
    const getter = map as ReadonlyMap<string, WorldbookSkillMeta>;
    for (const key of keys) {
      const value = getter.get(key);
      if (value) return parseWorldbookSkillMeta(value);
    }
    return null;
  }
  const record = map as Readonly<Record<string, WorldbookSkillMeta>>;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key]) {
      return parseWorldbookSkillMeta(record[key]);
    }
  }
  return null;
}

/** Resolves an entry's skill metadata according to the configured storage policy. */
export function resolveEntrySkillMeta(
  entry: Pick<WorldbookEntry, 'uid' | 'comment' | 'name' | 'content'>,
  bookName: string,
  policy: AgentSkillMetadataPolicy = 'comment_block',
  map?: SkillMetadataMap,
): WorldbookSkillMeta | null {
  if (policy === 'content_block') return parseWorldbookSkillMetaFromContent(entry.content);
  if (policy === 'settings_map') return readSkillMetadataFromMap(map, bookName, entry.uid);
  return parseWorldbookSkillMetaFromComment(entry.comment || entry.name || '');
}

// ─── Availability filter ────────────────────────────────────────────────────

const EXTERNAL_EXPORT_MARKER_PATTERN = /<!--\s*ACU_CUSTOM_TABLE_EXPORT_V1\s+\{[\s\S]*?\}\s*-->/;

function normalizeInternalComment(entry: Pick<WorldbookEntry, 'comment' | 'name'>): string {
  return String(entry.comment || entry.name || '')
    .replace(EXTERNAL_EXPORT_MARKER_PATTERN, '')
    .trim()
    .replace(/^ACU-\[[^\]]+\]-/, '');
}

/** Mirrors the legacy placeholder classification so database-owned entries stay hidden. */
export function isDatabaseGeneratedAgentEntry(entry: Pick<WorldbookEntry, 'comment' | 'name'>): boolean {
  const raw = String(entry.comment || entry.name || '').trim().replace(/^ACU-\[[^\]]+\]-/, '');
  if (raw.startsWith('外部导入-')) return false;
  const comment = normalizeInternalComment(entry);
  if (!comment || comment.startsWith(AGENT_WORLDBOOK_GREENLIGHT_PREFIX)) return false;
  return [WORLDBOOK_COMMENT_PREFIX, '重要人物条目', '总结条目', '小总结条目'].some((prefix) => comment.startsWith(prefix));
}

/** Enabled, non-constant, non-generated entries are the agent-selectable candidate set. */
export function isAvailableAgentEntry(entry: WorldbookEntry | null | undefined): boolean {
  if (!entry) return false;
  if (entry.enabled === false) return false;
  if (String(entry.type || '').trim().toLowerCase() === 'constant') return false;
  if (isDatabaseGeneratedAgentEntry(entry)) return false;
  return true;
}

// ─── Tool definitions ───────────────────────────────────────────────────────

const LIST_LIMIT_DEFAULT = 50;
const LIST_LIMIT_MAX = 200;
const SEARCH_LIMIT_DEFAULT = 10;
const SEARCH_LIMIT_MAX = 50;

export function buildAgentWorldbookTools(bookNames?: readonly string[]): AiToolDefinition[] {
  const scopeHint = bookNames && bookNames.length > 0
    ? `当前可用世界书：${bookNames.join('、')}。`
    : '当前可用世界书由 Agent 世界书范围决定。';
  return [
    {
      type: 'function',
      function: {
        name: AGENT_WORLDBOOK_TOOL_NAMES.list,
        description: `列出当前 Agent 世界书范围内可用条目的紧凑元数据索引（不含正文）。${scopeHint}`,
        parameters: {
          type: 'object',
          properties: {
            bookName: { type: 'string', description: '只列出指定世界书的条目（可选）。' },
            offset: { type: 'integer', minimum: 0, description: '跳过前 N 条，默认 0。' },
            limit: { type: 'integer', minimum: 1, maximum: LIST_LIMIT_MAX, description: '最多返回条数，默认 50。' },
            skillOnly: { type: 'boolean', description: '仅返回已有 Skill 元数据的条目。' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: AGENT_WORLDBOOK_TOOL_NAMES.read,
        description: '按世界书名与条目 UID 读取条目的完整正文与 Skill 元数据。',
        parameters: {
          type: 'object',
          properties: {
            bookName: { type: 'string', description: '世界书名称（必须与索引中的 bookName 一致）。' },
            uid: { type: 'string', description: '条目 UID（数字或字符串）。' },
            reason: { type: 'string', description: '简述为什么需要读取该条目（可选）。' },
          },
          required: ['bookName', 'uid'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: AGENT_WORLDBOOK_TOOL_NAMES.search,
        description: '在世界书条目索引中按关键词搜索，匹配标题、关键词、Skill 描述/触发时机与正文，返回紧凑结果与摘录。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '搜索关键词或短语。' },
            bookName: { type: 'string', description: '限定某本世界书（可选）。' },
            limit: { type: 'integer', minimum: 1, maximum: SEARCH_LIMIT_MAX, description: '最多返回条数，默认 10。' },
          },
          required: ['query'],
          additionalProperties: false,
        },
      },
    },
  ];
}

export const AGENT_WORLDBOOK_TOOLS: readonly AiToolDefinition[] = buildAgentWorldbookTools();

// ─── Internal helpers ───────────────────────────────────────────────────────

interface IndexedEntryRecord {
  meta: AgentWorldbookIndexEntry;
  comment: string;
  content: string;
  bookName: string;
  uid: string | number;
}

function normalizeBookNameList(value: readonly unknown[] | null | undefined): string[] {
  const result: string[] = [];
  if (!Array.isArray(value)) return result;
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!name || result.includes(name)) continue;
    result.push(name);
  }
  return result;
}

function normalizeEntryKeys(entry: WorldbookEntry): string[] {
  const raw = entry.keys ?? (entry as unknown as { key?: unknown }).key;
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => String(item ?? '').trim()).filter(Boolean);
}

function recordKey(bookName: string, uid: string | number): string {
  return `${bookName}\u001f${String(uid).trim()}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function optionalBookName(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function formatIndexEntryLine(entry: AgentWorldbookIndexEntry, displayIndex?: number): string {
  const keysText = entry.keys.length > 0 ? entry.keys.join(', ') : '无';
  const skillPart = entry.hasSkill
    ? ` | Skill: ${entry.description || '（无描述）'}${entry.triggerWhen ? `（触发：${entry.triggerWhen}）` : ''}`
    : '';
  return `${displayIndex ?? entry.index}. [${entry.ref}] 《${entry.bookName}》 ${entry.label} | uid=${entry.uid} | ~${entry.tokens}tk | keys: ${keysText}${skillPart}`;
}

function buildSnippet(content: string, query: string, terms: readonly string[], maxLength = 160): string {
  const normalized = String(content ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  const lower = normalized.toLowerCase();
  let pos = query ? lower.indexOf(query) : -1;
  if (pos < 0) {
    for (const term of terms) {
      const index = lower.indexOf(term);
      if (index >= 0) {
        pos = index;
        break;
      }
    }
  }
  if (pos < 0) {
    return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1)}…` : normalized;
  }
  const start = Math.max(0, pos - 50);
  const end = Math.min(normalized.length, pos + 110);
  return `${start > 0 ? '…' : ''}${normalized.slice(start, end)}${end < normalized.length ? '…' : ''}`;
}

function parseToolArguments(rawArgs: unknown): Record<string, unknown> | null {
  if (rawArgs === undefined || rawArgs === null) return {};
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) return {};
    try {
      return asRecord(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  return asRecord(rawArgs);
}

// ─── Service ────────────────────────────────────────────────────────────────

export class AgentWorldbookService {
  private readonly port: AgentWorldbookPort;
  private currentIndex: AgentWorldbookIndex | null = null;
  private currentRecords = new Map<string, IndexedEntryRecord>();

  constructor(options: AgentWorldbookServiceOptions = {}) {
    this.port = options.port ?? createDefaultAgentWorldbookPort();
  }

  /** Resolves the host worldbook names covered by the scope (deduplicated, order preserved). */
  async resolveScopeBookNames(scope: AgentWorldbookScope): Promise<string[]> {
    return (await this.resolveScope(scope)).bookNames;
  }

  /** Builds a fresh compact metadata index for the scope. */
  async inspect(scope: AgentWorldbookScope, options: AgentWorldbookInspectOptions = {}): Promise<AgentWorldbookIndex> {
    const policy: AgentSkillMetadataPolicy = options.skillMetadataPolicy ?? 'comment_block';
    const signal = options.signal ?? null;
    throwIfAborted(signal);

    const { bookNames, missing } = await this.resolveScope(scope);
    const skippedBooks: AgentWorldbookSkippedBook[] = missing.map((bookName) => ({
      bookName,
      reason: 'not_found',
    }));
    const entries: AgentWorldbookIndexEntry[] = [];
    const records = new Map<string, IndexedEntryRecord>();

    for (const bookName of bookNames) {
      throwIfAborted(signal);
      let rawEntries: WorldbookEntry[];
      try {
        rawEntries = await this.port.getBookEntries(bookName);
      } catch (error) {
        skippedBooks.push({
          bookName,
          reason: error instanceof Error ? error.message : String(error ?? '读取失败'),
        });
        continue;
      }
      throwIfAborted(signal);
      if (!Array.isArray(rawEntries)) continue;
      for (const entry of rawEntries) {
        if (!isAvailableAgentEntry(entry)) continue;
        const uid = entry.uid;
        const rawComment = String(entry.comment || entry.name || '').trim();
        const skillMeta = resolveEntrySkillMeta(entry, bookName, policy, options.skillMetadataMap);
        const content = stripWorldbookSkillMetaBlock(entry.content ?? '');
        const label = buildWorldbookEntryLabel(rawComment, uid, entry.name);
        const keys = normalizeEntryKeys(entry);
        const tokens = estimateTokens(content || rawComment || label);
        const meta: AgentWorldbookIndexEntry = {
          index: entries.length + 1,
          ref: `${bookName}#${uid}`,
          bookName,
          uid,
          label,
          keys,
          type: entry.type,
          tokens,
          hasSkill: hasUsableWorldbookSkillMeta(skillMeta),
          description: skillMeta?.description ?? '',
          triggerWhen: skillMeta?.triggerWhen ?? '',
          skillMeta,
        };
        entries.push(meta);
        records.set(recordKey(bookName, uid), {
          meta,
          comment: rawComment,
          content,
          bookName,
          uid,
        });
      }
    }

    const totalTokens = entries.reduce((sum, entry) => sum + entry.tokens, 0);
    const index: AgentWorldbookIndex = {
      scope: { source: scope?.source === 'manual' ? 'manual' : 'character', manualSelection: normalizeBookNameList(scope?.manualSelection) },
      policy,
      books: bookNames,
      entries,
      skippedBooks,
      totalEntries: entries.length,
      totalTokens,
      builtAt: Date.now(),
    };
    this.currentIndex = index;
    this.currentRecords = records;
    return index;
  }

  /** Alias for `inspect`: both refresh and return the compact index. */
  buildIndex(scope: AgentWorldbookScope, options: AgentWorldbookInspectOptions = {}): Promise<AgentWorldbookIndex> {
    return this.inspect(scope, options);
  }

  /** Convenience wrapper that reads scope and policy straight from persisted control. */
  async inspectForControl(
    control: Pick<AgentWorldbookControl, 'worldbookScope' | 'skillMetadataPolicy'>,
    options: Omit<AgentWorldbookInspectOptions, 'skillMetadataPolicy'> = {},
  ): Promise<AgentWorldbookIndex> {
    return this.inspect(control.worldbookScope, {
      ...options,
      skillMetadataPolicy: control.skillMetadataPolicy,
    });
  }

  getIndex(): AgentWorldbookIndex | null {
    return this.currentIndex;
  }

  getToolDefinitions(): AiToolDefinition[] {
    return buildAgentWorldbookTools(this.currentIndex?.books);
  }

  listEntries(options: { bookName?: string; offset?: number; limit?: number; skillOnly?: boolean } = {}): AgentWorldbookListResult {
    const index = this.currentIndex;
    if (!index) return { total: 0, offset: 0, limit: LIST_LIMIT_DEFAULT, entries: [] };
    const bookName = optionalBookName(options.bookName);
    const offset = clampInt(options.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = clampInt(options.limit, LIST_LIMIT_DEFAULT, 1, LIST_LIMIT_MAX);
    let filtered = index.entries;
    if (bookName) filtered = filtered.filter((entry) => entry.bookName === bookName);
    if (options.skillOnly === true) filtered = filtered.filter((entry) => entry.hasSkill);
    return {
      total: filtered.length,
      offset,
      limit,
      entries: filtered.slice(offset, offset + limit),
    };
  }

  searchEntries(query: string, options: { bookName?: string; limit?: number } = {}): AgentWorldbookSearchResult {
    const rawQuery = String(query ?? '').trim();
    const index = this.currentIndex;
    if (!index || !rawQuery) return { query: rawQuery, total: 0, hits: [] };
    const bookName = optionalBookName(options.bookName);
    const limit = clampInt(options.limit, SEARCH_LIMIT_DEFAULT, 1, SEARCH_LIMIT_MAX);
    const lowerQuery = rawQuery.toLowerCase();
    const terms = lowerQuery.split(/[\s,，、;；]+/).filter(Boolean);

    const scored: AgentWorldbookSearchHit[] = [];
    for (const record of this.currentRecords.values()) {
      if (bookName && record.bookName !== bookName) continue;
      const { meta } = record;
      const label = meta.label.toLowerCase();
      const keys = meta.keys.map((key) => key.toLowerCase());
      const description = record.meta.description.toLowerCase();
      const triggerWhen = record.meta.triggerWhen.toLowerCase();
      const content = record.content.toLowerCase();
      const book = record.bookName.toLowerCase();

      let score = 0;
      if (label.includes(lowerQuery)) score += 6;
      if (keys.some((key) => key === lowerQuery)) score += 8;
      else if (keys.some((key) => key.includes(lowerQuery))) score += 4;
      if (description.includes(lowerQuery)) score += 4;
      if (triggerWhen.includes(lowerQuery)) score += 3;
      if (content.includes(lowerQuery)) score += 2;
      if (book.includes(lowerQuery)) score += 1;
      for (const term of terms) {
        if (label.includes(term)) score += 2;
        if (keys.some((key) => key.includes(term))) score += 2;
        if (description.includes(term) || triggerWhen.includes(term)) score += 1;
        if (content.includes(term)) score += 1;
      }
      if (score <= 0) continue;
      scored.push({
        entry: meta,
        score,
        snippet: buildSnippet(record.content || meta.label, lowerQuery, terms),
      });
    }
    scored.sort((left, right) => right.score - left.score || left.entry.index - right.entry.index);
    return { query: rawQuery, total: scored.length, hits: scored.slice(0, limit) };
  }

  readEntry(bookName: string, uid: string | number): AgentWorldbookEntryView | null {
    const record = this.findRecord(bookName, uid);
    if (!record) return null;
    return this.toEntryView(record);
  }

  /**
   * Resolves agent-selected references into full entry payloads for injection.
   * Entries outside the current scope or unavailable are rejected, never leaked.
   */
  selectEntries(refs: readonly AgentWorldbookRef[], options: AgentWorldbookSelectOptions = {}): AgentWorldbookSelection {
    const maxEntries = typeof options.maxEntries === 'number' && Number.isFinite(options.maxEntries)
      ? Math.max(0, Math.trunc(options.maxEntries))
      : Number.POSITIVE_INFINITY;
    const maxTokens = typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens)
      ? Math.max(0, Math.trunc(options.maxTokens))
      : Number.POSITIVE_INFINITY;
    const entries: AgentWorldbookSelectedEntry[] = [];
    const rejected: AgentWorldbookRejectedRef[] = [];
    const seen = new Set<string>();
    let totalTokens = 0;

    for (const ref of Array.isArray(refs) ? refs : []) {
      if (!ref || typeof ref !== 'object') continue;
      const bookName = optionalBookName(ref.bookName);
      const uid = ref.uid;
      const key = recordKey(bookName, uid);
      if (seen.has(key)) {
        rejected.push({ bookName, uid, reason: 'duplicate' });
        continue;
      }
      const record = this.findRecord(bookName, uid);
      if (!record) {
        const inScope = this.currentIndex?.books.includes(bookName) ?? false;
        rejected.push({ bookName, uid, reason: inScope ? 'not_found' : 'out_of_scope' });
        continue;
      }
      if (entries.length >= maxEntries) {
        rejected.push({ bookName, uid, reason: 'limit_exceeded' });
        continue;
      }
      if (totalTokens + record.meta.tokens > maxTokens) {
        rejected.push({ bookName, uid, reason: 'budget_exceeded' });
        continue;
      }
      seen.add(key);
      totalTokens += record.meta.tokens;
      const view = this.toEntryView(record);
      entries.push({
        ...view,
        refData: {
          ...ref,
          bookName: record.bookName,
          uid: record.uid,
          index: record.meta.index,
          tk: record.meta.tokens,
        },
      });
    }

    return { entries, rejected, totalEntries: entries.length, totalTokens };
  }

  async executeToolCall(toolName: string, rawArgs?: unknown): Promise<AgentWorldbookToolExecution> {
    const name = String(toolName ?? '').trim();
    if (name !== AGENT_WORLDBOOK_TOOL_NAMES.list
      && name !== AGENT_WORLDBOOK_TOOL_NAMES.read
      && name !== AGENT_WORLDBOOK_TOOL_NAMES.search) {
      return {
        ok: false,
        tool: name,
        text: `未知工具「${name}」。可用工具：${Object.values(AGENT_WORLDBOOK_TOOL_NAMES).join('、')}。`,
      };
    }
    const index = this.currentIndex;
    if (!index) {
      return {
        ok: false,
        tool: name,
        text: '尚未检查 Agent 世界书范围，请先调用 inspect() 构建条目索引。',
      };
    }
    const args = parseToolArguments(rawArgs);
    if (args === null) {
      return { ok: false, tool: name, text: '错误：工具参数必须是合法的 JSON 对象。' };
    }

    const requestedBook = optionalBookName(args.bookName);
    if (requestedBook && !index.books.includes(requestedBook)) {
      const available = index.books.length > 0 ? index.books.join('、') : '无';
      return {
        ok: false,
        tool: name,
        text: `世界书「${requestedBook}」不在当前 Agent 世界书范围内。可用的世界书：${available}。`,
      };
    }

    if (name === AGENT_WORLDBOOK_TOOL_NAMES.list) return this.runListTool(args);
    if (name === AGENT_WORLDBOOK_TOOL_NAMES.search) return this.runSearchTool(args);
    return this.runReadTool(args);
  }

  async executeToolCalls(calls: readonly AiToolCall[]): Promise<AgentWorldbookToolExecution[]> {
    const results: AgentWorldbookToolExecution[] = [];
    for (const call of Array.isArray(calls) ? calls : []) {
      results.push(await this.executeToolCall(call.name, call.arguments));
    }
    return results;
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private async resolveScope(scope: AgentWorldbookScope): Promise<{ bookNames: string[]; missing: string[] }> {
    if (scope?.source === 'manual') {
      const requested = normalizeBookNameList(scope.manualSelection);
      if (requested.length === 0) return { bookNames: [], missing: [] };
      let available: string[] = [];
      let listLoaded = false;
      try {
        available = normalizeBookNameList(await this.port.listBookNames());
        listLoaded = true;
      } catch (error) {
        logWarn('[AgentWorldbook] 世界书列表读取失败，手动范围按原始名称尝试读取。', error);
      }
      const bookNames: string[] = [];
      const missing: string[] = [];
      for (const name of requested) {
        if (listLoaded) {
          const resolved = resolveWorldbookNameFromList(name, available);
          if (!resolved) {
            missing.push(name);
            continue;
          }
          if (!bookNames.includes(resolved)) bookNames.push(resolved);
          continue;
        }
        if (!bookNames.includes(name)) bookNames.push(name);
      }
      return { bookNames, missing };
    }

    let binding: AgentWorldbookBinding | null = null;
    try {
      binding = await this.port.getCharacterBinding();
    } catch (error) {
      logWarn('[AgentWorldbook] 角色世界书绑定读取失败，角色范围按空处理。', error);
    }
    const names = normalizeBookNameList([binding?.primary ?? '', ...(binding?.additional ?? [])]);
    return { bookNames: names, missing: [] };
  }

  private findRecord(bookName: string, uid: string | number): IndexedEntryRecord | null {
    const trimmedBook = optionalBookName(bookName);
    if (!trimmedBook || uid === undefined || uid === null || String(uid).trim() === '') return null;
    return this.currentRecords.get(recordKey(trimmedBook, uid)) ?? null;
  }

  private toEntryView(record: IndexedEntryRecord): AgentWorldbookEntryView {
    return {
      ref: record.meta.ref,
      bookName: record.bookName,
      uid: record.uid,
      label: record.meta.label,
      comment: record.comment,
      keys: [...record.meta.keys],
      type: record.meta.type,
      tokens: record.meta.tokens,
      content: record.content,
      skillMeta: record.meta.skillMeta ? { ...record.meta.skillMeta } : null,
    };
  }

  private runListTool(args: Record<string, unknown>): AgentWorldbookToolExecution {
    const bookName = optionalBookName(args.bookName);
    const result = this.listEntries({
      bookName: bookName || undefined,
      offset: clampInt(args.offset, 0, 0, Number.MAX_SAFE_INTEGER),
      limit: clampInt(args.limit, LIST_LIMIT_DEFAULT, 1, LIST_LIMIT_MAX),
      skillOnly: args.skillOnly === true,
    });
    if (result.total === 0) {
      const text = bookName
        ? `世界书「${bookName}」当前没有可用的世界书条目。`
        : '当前 Agent 世界书范围内没有可用的世界书条目。';
      return { ok: true, tool: AGENT_WORLDBOOK_TOOL_NAMES.list, text, data: result };
    }
    const shownEnd = Math.min(result.total, result.offset + result.entries.length);
    const lines = result.entries.map((entry, offset) => formatIndexEntryLine(entry, result.offset + offset + 1));
    const header = `世界书条目共 ${result.total} 条（显示第 ${result.offset + 1}～${shownEnd} 条）。使用 read_worldbook_entry 按 bookName 与 uid 读取正文。`;
    return {
      ok: true,
      tool: AGENT_WORLDBOOK_TOOL_NAMES.list,
      text: [header, ...lines].join('\n'),
      data: result,
    };
  }

  private runSearchTool(args: Record<string, unknown>): AgentWorldbookToolExecution {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query) {
      return { ok: false, tool: AGENT_WORLDBOOK_TOOL_NAMES.search, text: '搜索关键词不能为空。' };
    }
    const bookName = optionalBookName(args.bookName);
    const result = this.searchEntries(query, {
      bookName: bookName || undefined,
      limit: clampInt(args.limit, SEARCH_LIMIT_DEFAULT, 1, SEARCH_LIMIT_MAX),
    });
    if (result.total === 0) {
      return {
        ok: true,
        tool: AGENT_WORLDBOOK_TOOL_NAMES.search,
        text: `未找到与「${query}」匹配的世界书条目。可调用 list_worldbook_entries 查看全部可用条目。`,
        data: result,
      };
    }
    const lines: string[] = [`找到 ${result.total} 条匹配条目（显示前 ${result.hits.length} 条）。`];
    for (const hit of result.hits) {
      lines.push(formatIndexEntryLine(hit.entry));
      if (hit.snippet) lines.push(`   摘录：${hit.snippet}`);
    }
    return {
      ok: true,
      tool: AGENT_WORLDBOOK_TOOL_NAMES.search,
      text: lines.join('\n'),
      data: result,
    };
  }

  private runReadTool(args: Record<string, unknown>): AgentWorldbookToolExecution {
    const bookName = optionalBookName(args.bookName);
    const rawUid = args.uid;
    if (!bookName || rawUid === undefined || rawUid === null || String(rawUid).trim() === '') {
      return {
        ok: false,
        tool: AGENT_WORLDBOOK_TOOL_NAMES.read,
        text: '读取条目需要同时提供 bookName 与 uid。',
      };
    }
    const view = this.readEntry(bookName, typeof rawUid === 'string' ? rawUid.trim() : typeof rawUid === 'number' ? rawUid : String(rawUid));
    if (!view) {
      return {
        ok: false,
        tool: AGENT_WORLDBOOK_TOOL_NAMES.read,
        text: `未在当前 Agent 世界书范围内找到可用条目 ${bookName}#${String(rawUid).trim()}。可先调用 list_worldbook_entries 或 search_worldbook_entries 查看可用条目。`,
      };
    }
    const lines = [
      '=== 世界书条目 ===',
      `世界书：${view.bookName}`,
      `UID：${view.uid}`,
      `标题：${view.label}`,
      `关键词：${view.keys.length > 0 ? view.keys.join(', ') : '无'}`,
      `估算 Token：${view.tokens}`,
    ];
    if (view.skillMeta && (view.skillMeta.description || view.skillMeta.triggerWhen)) {
      if (view.skillMeta.description) lines.push(`Skill 描述：${view.skillMeta.description}`);
      if (view.skillMeta.triggerWhen) lines.push(`触发时机：${view.skillMeta.triggerWhen}`);
    } else {
      lines.push('Skill 元数据：无');
    }
    lines.push('正文：', view.content || '（空）');
    return {
      ok: true,
      tool: AGENT_WORLDBOOK_TOOL_NAMES.read,
      text: lines.join('\n'),
      data: { entry: view },
    };
  }
}

/** Formats a compact metadata index for prompt injection or debugging. */
export function formatAgentWorldbookIndex(
  index: AgentWorldbookIndex,
  options: { maxEntries?: number } = {},
): string {
  const maxEntries = typeof options.maxEntries === 'number' && options.maxEntries > 0
    ? Math.trunc(options.maxEntries)
    : index.entries.length;
  const entries = index.entries.slice(0, maxEntries);
  const bookList = index.books.length > 0 ? index.books.join('、') : '无';
  const lines = [
    `【Agent 世界书条目索引】共 ${index.totalEntries} 条，约 ${index.totalTokens} tk（世界书：${bookList}）`,
  ];
  for (const entry of entries) lines.push(formatIndexEntryLine(entry));
  if (entries.length < index.totalEntries) lines.push(`……其余 ${index.totalEntries - entries.length} 条未显示`);
  return lines.join('\n');
}

export function createAgentWorldbookService(options: AgentWorldbookServiceOptions = {}): AgentWorldbookService {
  return new AgentWorldbookService(options);
}
