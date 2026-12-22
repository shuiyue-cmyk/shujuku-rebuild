/**
 * Continuation material assembly: collects chat history, table snapshots,
 * worldbook entries, character card, plot notes and custom rules into labeled,
 * filterable, token-budgeted materials, and computes per-module completion
 * state for the floor-anchored material modules.
 */

import {
  CONTINUATION_MATERIAL_MODULE_IDS,
  type AgentPendingFix,
  type ContinuationMaterialItem,
  type ContinuationMaterialModuleId,
  type ContinuationRulePair,
  type ContinuationWritableModuleId,
} from '../../core/types/continuation';
import { isPlainObject } from '../../core/utils/json';
import { estimateTokens as defaultEstimateTokens } from '../../core/utils/token-estimate';

// ─── Labels ─────────────────────────────────────────────────────────────────

/** Display names shared by the materials panel, pending fix cards and save hints. */
export const CONTINUATION_MATERIAL_MODULE_LABELS: Readonly<Record<ContinuationMaterialModuleId, string>> = {
  hooks: '伏笔账本',
  infoGap: '认知与信息差',
  constraints: '长期约束',
  storyArc: '故事总纲',
  chronology: '故事年代学账本',
  webRefs: '百科资料库',
  userRequirements: '用户要求',
};

export const CONTINUATION_WRITABLE_MODULE_IDS: readonly ContinuationWritableModuleId[] =
  CONTINUATION_MATERIAL_MODULE_IDS.filter(
    (module): module is ContinuationWritableModuleId => module !== 'userRequirements',
  );

export function isContinuationWritableModule(value: unknown): value is ContinuationWritableModuleId {
  return typeof value === 'string' && (CONTINUATION_WRITABLE_MODULE_IDS as readonly string[]).includes(value);
}

export function getContinuationModuleLabel(module: ContinuationMaterialModuleId | string): string {
  return CONTINUATION_MATERIAL_MODULE_LABELS[module as ContinuationMaterialModuleId] ?? String(module ?? '');
}

export type ContinuationContextSourceKind =
  | 'chatHistory'
  | 'tableSnapshot'
  | 'worldbook'
  | 'characterCard'
  | 'plotNotes'
  | 'customRules';

export const CONTINUATION_CONTEXT_SOURCE_LABELS: Readonly<Record<ContinuationContextSourceKind, string>> = {
  chatHistory: '最近对话',
  tableSnapshot: '表格快照',
  worldbook: '世界书',
  characterCard: '角色卡',
  plotNotes: '剧情纪要',
  customRules: '自定义规则',
};

/** Higher priority entries are admitted to the token budget first. */
export const CONTINUATION_CONTEXT_SOURCE_PRIORITY: Readonly<Record<ContinuationContextSourceKind, number>> = {
  customRules: 100,
  characterCard: 90,
  chatHistory: 80,
  plotNotes: 70,
  tableSnapshot: 60,
  worldbook: 50,
};

// ─── Material source inputs ─────────────────────────────────────────────────

export interface ContinuationChatHistoryMessage {
  index?: number;
  role?: string;
  speaker?: string;
  content?: string | null;
  isUser?: boolean;
  isSystem?: boolean;
  hidden?: boolean;
}

export interface ContinuationTableSnapshotMaterial {
  name: string;
  headers?: readonly string[];
  rows: readonly (readonly (string | null | undefined)[])[];
  note?: string;
  updatedAt?: number;
}

export interface ContinuationWorldbookMaterialEntry {
  uid?: string | number;
  title?: string;
  content?: string | null;
  keywords?: readonly string[];
  enabled?: boolean;
  order?: number;
}

export interface ContinuationCharacterCardMaterial {
  name?: string;
  description?: string;
  personality?: string;
  scenario?: string;
  firstMessage?: string;
  mesExample?: string;
  systemPrompt?: string;
}

export interface ContinuationPlotNoteMaterial {
  id?: string;
  title?: string;
  content?: string | null;
  updatedAt?: number;
}

export interface ContinuationMaterialSourceInput {
  chatHistory?: readonly ContinuationChatHistoryMessage[] | null;
  tables?: readonly ContinuationTableSnapshotMaterial[] | null;
  worldbook?: readonly ContinuationWorldbookMaterialEntry[] | null;
  characterCard?: ContinuationCharacterCardMaterial | null;
  plotNotes?: readonly ContinuationPlotNoteMaterial[] | string | null;
  customRules?: readonly ContinuationRulePair[] | string | null;
}

export interface ContinuationMaterialFilters {
  /** Keep only the last boundary-delimited segment matched by each rule (legacy extract semantics). */
  extractRules?: readonly ContinuationRulePair[];
  /** Remove every boundary-delimited segment matched by each rule (legacy exclude semantics). */
  excludeRules?: readonly ContinuationRulePair[];
}

export interface ContinuationCollectedMaterial {
  source: ContinuationContextSourceKind;
  id: string;
  title: string;
  content: string;
  tokens: number;
  priority: number;
  included: boolean;
  truncated?: boolean;
  excludedReason?: 'filtered' | 'budget';
  metadata?: Record<string, unknown>;
  updatedAt?: number;
}

export interface ContinuationMaterialCollection {
  entries: ContinuationCollectedMaterial[];
  totalTokens: number;
  includedTokens: number;
  droppedSources: ContinuationContextSourceKind[];
}

export interface ContinuationMaterialCollectOptions {
  includeUserMessages?: boolean;
  includeSystemMessages?: boolean;
  includeHiddenMessages?: boolean;
  maxChatMessages?: number;
  priorities?: Partial<Record<ContinuationContextSourceKind, number>>;
  /** Truncate an overflowing entry to the remaining budget instead of skipping it. Defaults to true. */
  truncateOnOverflow?: boolean;
  estimateTokens?: (text: string) => number;
}

export interface CollectContinuationMaterialsRequest {
  sources: ContinuationMaterialSourceInput;
  filters?: ContinuationMaterialFilters;
  /** Token ceiling; undefined/0/non-positive means unlimited. */
  tokenBudget?: number;
  options?: ContinuationMaterialCollectOptions;
}

export interface ContinuationMaterialsServiceOptions {
  estimateTokens?: (text: string) => number;
  now?: () => number;
  moduleLabels?: Partial<Record<ContinuationMaterialModuleId, string>>;
  sourceLabels?: Partial<Record<ContinuationContextSourceKind, string>>;
  priorities?: Partial<Record<ContinuationContextSourceKind, number>>;
}

// ─── Module completion / module materials ───────────────────────────────────

export type ContinuationModuleCompletionState = 'complete' | 'partial' | 'failed' | 'missing' | 'legacy_unknown';

export const CONTINUATION_MODULE_COMPLETION_LABELS: Readonly<Record<ContinuationModuleCompletionState, string>> = {
  complete: '已完成',
  partial: '部分完成',
  failed: '失败',
  missing: '缺失',
  legacy_unknown: '旧记录',
};

const LEGACY_COMPLETION_STATE_MAP: Readonly<Record<string, ContinuationModuleCompletionState>> = {
  complete_changed: 'complete',
  complete_no_change: 'complete',
  complete: 'complete',
  partial: 'partial',
  failed: 'failed',
  legacy_unknown: 'legacy_unknown',
};

export interface ContinuationMaterialCompletionRecordInput {
  state?: string;
  modules?: Partial<Record<ContinuationMaterialModuleId, string>> | null;
}

export interface ContinuationModuleCompletionInput {
  modules?: Partial<Record<ContinuationMaterialModuleId, readonly ContinuationMaterialItem[]>> | null;
  materialCompletion?: ContinuationMaterialCompletionRecordInput | null;
  pendingFixes?: readonly AgentPendingFix[] | null;
}

export interface ContinuationModuleCompletion {
  module: ContinuationMaterialModuleId;
  label: string;
  state: ContinuationModuleCompletionState;
  itemCount: number;
  tokens: number;
  pendingFixCount: number;
  attempts: number;
}

export interface ContinuationModuleMaterialEntry {
  module: ContinuationMaterialModuleId;
  id: string;
  title: string;
  content: string;
  tokens: number;
  updatedAt?: number;
}

export interface ContinuationModuleMaterial {
  module: ContinuationMaterialModuleId;
  label: string;
  completion: ContinuationModuleCompletion;
  entries: ContinuationModuleMaterialEntry[];
  tokens: number;
  content: string;
}

export interface ContinuationModuleMaterialsOptions {
  estimateTokens?: (text: string) => number;
  moduleLabels?: Partial<Record<ContinuationMaterialModuleId, string>>;
}

export interface FormatModuleMaterialsOptions {
  /** Append `（完成状态）` to each section heading. */
  includeCompletion?: boolean;
  /** Emit headings for modules that have no items. */
  includeEmpty?: boolean;
}

// ─── Filtering helpers ──────────────────────────────────────────────────────

function asText(value: unknown): string {
  return typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);
}

function normalizeRuleText(value: unknown): string {
  return asText(value);
}

function extractLastBoundary(text: string, start: string, end: string): string | null {
  if (!text || !start || !end) return null;
  const lowerText = text.toLowerCase();
  const lowerStart = start.toLowerCase();
  const lowerEnd = end.toLowerCase();
  const endIndex = lowerText.lastIndexOf(lowerEnd);
  if (endIndex === -1) return null;
  const startIndex = lowerText.lastIndexOf(lowerStart, Math.max(0, endIndex - 1));
  if (startIndex === -1) return null;
  const rangeEnd = endIndex + end.length;
  if (rangeEnd <= startIndex) return null;
  return text.slice(startIndex, rangeEnd);
}

function removeBoundary(text: string, start: string, end: string): string {
  if (!text || !start || !end) return text;
  const lowerText = text.toLowerCase();
  const lowerStart = start.toLowerCase();
  const lowerEnd = end.toLowerCase();
  let output = '';
  let cursor = 0;
  while (cursor < lowerText.length) {
    const startIndex = lowerText.indexOf(lowerStart, cursor);
    if (startIndex === -1) break;
    const endIndex = lowerText.indexOf(lowerEnd, startIndex + lowerStart.length);
    if (endIndex === -1) break;
    output += text.slice(cursor, startIndex);
    cursor = endIndex + lowerEnd.length;
  }
  return output + text.slice(cursor);
}

export function applyContinuationMaterialFilters(
  content: string,
  filters?: ContinuationMaterialFilters | null,
): string {
  const source = asText(content);
  if (!source) return '';
  let result = source;

  const extractRules = filters?.extractRules ?? [];
  if (extractRules.length > 0) {
    const parts: string[] = [];
    for (const rule of extractRules) {
      const matched = extractLastBoundary(source, normalizeRuleText(rule?.start), normalizeRuleText(rule?.end));
      if (matched !== null) parts.push(matched);
    }
    if (parts.length > 0) result = parts.join('\n\n');
  }

  const excludeRules = filters?.excludeRules ?? [];
  if (excludeRules.length > 0) {
    for (const rule of excludeRules) {
      result = removeBoundary(result, normalizeRuleText(rule?.start), normalizeRuleText(rule?.end));
    }
    result = result.replace(/\n{3,}/g, '\n\n').trim();
  }

  return result.trim();
}

// ─── Source collectors ──────────────────────────────────────────────────────

interface RawMaterialCandidate {
  source: ContinuationContextSourceKind;
  id: string;
  title: string;
  content: string;
  metadata?: Record<string, unknown>;
  updatedAt?: number;
}

function collectChatHistory(
  messages: readonly ContinuationChatHistoryMessage[] | null | undefined,
  options: ContinuationMaterialCollectOptions,
): RawMaterialCandidate[] {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const includeUser = options.includeUserMessages !== false;
  const includeSystem = options.includeSystemMessages === true;
  const includeHidden = options.includeHiddenMessages === true;

  const filtered: RawMaterialCandidate[] = [];
  messages.forEach((message, position) => {
    if (!message || typeof message !== 'object') return;
    if (message.hidden === true && !includeHidden) return;
    const role = asText(message.role).trim().toLowerCase();
    if (role === 'tool') return;
    const isUser = message.isUser === true || role === 'user';
    const isSystem = message.isSystem === true || role === 'system';
    if (isUser && !includeUser) return;
    if (isSystem && !includeSystem) return;
    const payload = asText(message.content).trim();
    if (!payload) return;
    const speaker = asText(message.speaker).trim() || (isUser ? '用户' : isSystem ? '系统' : '助手');
    const index = typeof message.index === 'number' && Number.isFinite(message.index) ? message.index : position;
    filtered.push({
      source: 'chatHistory',
      id: `chat:${index}`,
      title: `${speaker} #${index}`,
      content: payload,
      metadata: { role: role || undefined, index },
    });
  });

  const maxMessages = options.maxChatMessages;
  if (typeof maxMessages === 'number' && Number.isFinite(maxMessages) && maxMessages > 0 && filtered.length > maxMessages) {
    return filtered.slice(filtered.length - Math.floor(maxMessages));
  }
  return filtered;
}

function collectTables(
  tables: readonly ContinuationTableSnapshotMaterial[] | null | undefined,
): RawMaterialCandidate[] {
  if (!Array.isArray(tables)) return [];
  const candidates: RawMaterialCandidate[] = [];
  tables.forEach((table, index) => {
    if (!table || typeof table !== 'object') return;
    const name = asText(table.name).trim() || `表格 ${index + 1}`;
    const lines: string[] = [];
    const note = asText(table.note).trim();
    if (note) lines.push(note);
    const headers = Array.isArray(table.headers) ? table.headers.map((cell: string) => asText(cell)) : [];
    if (headers.length > 0 && headers.some((cell: string) => cell.trim())) {
      lines.push(headers.join(' | '));
    }
    const rows: readonly (readonly (string | null | undefined)[])[] = Array.isArray(table.rows) ? table.rows : [];
    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      const cells = row.map(cell => asText(cell));
      if (cells.some(cell => cell.trim())) lines.push(cells.join(' | '));
    }
    const content = lines.join('\n').trim();
    if (!content) return;
    candidates.push({
      source: 'tableSnapshot',
      id: `table:${name}`,
      title: name,
      content,
      metadata: { rowCount: rows.length },
      updatedAt: table.updatedAt,
    });
  });
  return candidates;
}

function collectWorldbook(
  entries: readonly ContinuationWorldbookMaterialEntry[] | null | undefined,
): RawMaterialCandidate[] {
  if (!Array.isArray(entries)) return [];
  const ordered = entries
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => {
      const leftOrder = typeof left.entry?.order === 'number' ? left.entry.order : 0;
      const rightOrder = typeof right.entry?.order === 'number' ? right.entry.order : 0;
      return leftOrder - rightOrder || left.index - right.index;
    });
  const candidates: RawMaterialCandidate[] = [];
  for (const { entry, index } of ordered) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.enabled === false) continue;
    const content = asText(entry.content).trim();
    if (!content) continue;
    const uid = entry.uid === undefined || entry.uid === null ? '' : String(entry.uid);
    const title = asText(entry.title).trim() || (uid ? `世界书条目 ${uid}` : `世界书条目 ${index + 1}`);
    candidates.push({
      source: 'worldbook',
      id: `worldbook:${uid || index}`,
      title,
      content,
      metadata: {
        uid: uid || undefined,
        keywords: Array.isArray(entry.keywords) ? [...entry.keywords] : undefined,
      },
    });
  }
  return candidates;
}

const CHARACTER_CARD_FIELDS: ReadonlyArray<readonly [keyof ContinuationCharacterCardMaterial, string]> = [
  ['systemPrompt', '系统提示词'],
  ['description', '角色描述'],
  ['personality', '性格'],
  ['scenario', '场景'],
  ['firstMessage', '开场白'],
  ['mesExample', '对话示例'],
];

function collectCharacterCard(
  card: ContinuationCharacterCardMaterial | null | undefined,
): RawMaterialCandidate[] {
  if (!card || typeof card !== 'object') return [];
  const sections: string[] = [];
  for (const [field, label] of CHARACTER_CARD_FIELDS) {
    const value = asText(card[field]).trim();
    if (value) sections.push(`【${label}】\n${value}`);
  }
  if (sections.length === 0) return [];
  const name = asText(card.name).trim();
  return [
    {
      source: 'characterCard',
      id: 'character-card',
      title: name || '角色卡',
      content: sections.join('\n\n'),
      metadata: { name: name || undefined },
    },
  ];
}

function collectPlotNotes(
  plotNotes: readonly ContinuationPlotNoteMaterial[] | string | null | undefined,
): RawMaterialCandidate[] {
  if (typeof plotNotes === 'string') {
    const content = plotNotes.trim();
    if (!content) return [];
    return [{ source: 'plotNotes', id: 'plot-notes', title: '剧情纪要', content }];
  }
  if (!Array.isArray(plotNotes)) return [];
  const candidates: RawMaterialCandidate[] = [];
  plotNotes.forEach((note, index) => {
    if (!note || typeof note !== 'object') return;
    const content = asText(note.content).trim();
    if (!content) return;
    const id = asText(note.id).trim() || String(index + 1);
    const title = asText(note.title).trim() || `纪要 ${index + 1}`;
    candidates.push({
      source: 'plotNotes',
      id: `plot-note:${id}`,
      title,
      content,
      updatedAt: note.updatedAt,
    });
  });
  return candidates;
}

function collectCustomRules(
  customRules: readonly ContinuationRulePair[] | string | null | undefined,
): RawMaterialCandidate[] {
  if (typeof customRules === 'string') {
    const content = customRules.trim();
    if (!content) return [];
    return [{ source: 'customRules', id: 'custom-rules', title: '自定义规则', content }];
  }
  if (!Array.isArray(customRules)) return [];
  const lines: string[] = [];
  for (const rule of customRules) {
    const start = normalizeRuleText(rule?.start).trim();
    const end = normalizeRuleText(rule?.end).trim();
    if (!start && !end) continue;
    lines.push(start && end ? `- ${start} … ${end}` : start ? `- ${start}` : `- ${end}`);
  }
  if (lines.length === 0) return [];
  return [{ source: 'customRules', id: 'custom-rules', title: '自定义规则', content: lines.join('\n') }];
}

// ─── Collection & budget ────────────────────────────────────────────────────

interface ResolvedCollectOptions extends ContinuationMaterialCollectOptions {
  estimateTokens: (text: string) => number;
  priorities: Readonly<Record<ContinuationContextSourceKind, number>>;
}

function resolveCollectOptions(
  options: ContinuationMaterialCollectOptions | undefined,
  defaults: ContinuationMaterialsServiceOptions | undefined,
): ResolvedCollectOptions {
  const priorities = {
    ...CONTINUATION_CONTEXT_SOURCE_PRIORITY,
    ...(defaults?.priorities ?? {}),
    ...(options?.priorities ?? {}),
  };
  return {
    ...options,
    estimateTokens: options?.estimateTokens ?? defaults?.estimateTokens ?? defaultEstimateTokens,
    priorities,
  };
}

function collectCandidates(
  sources: ContinuationMaterialSourceInput,
  options: ResolvedCollectOptions,
): RawMaterialCandidate[] {
  return [
    ...collectChatHistory(sources.chatHistory, options),
    ...collectTables(sources.tables),
    ...collectWorldbook(sources.worldbook),
    ...collectCharacterCard(sources.characterCard),
    ...collectPlotNotes(sources.plotNotes),
    ...collectCustomRules(sources.customRules),
  ];
}

function truncateTextToTokenBudget(
  text: string,
  maxTokens: number,
  estimateTokens: (text: string) => number,
): string {
  if (!text || maxTokens <= 0) return '';
  if (estimateTokens(text) <= maxTokens) return text;
  const chars = Array.from(text);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(chars.slice(0, mid).join('')) <= maxTokens) low = mid;
    else high = mid - 1;
  }
  return chars.slice(0, low).join('');
}

/**
 * Assigns entries to the token budget by priority. Entries that exceed the remaining
 * budget are truncated to fit when `truncateOnOverflow` is enabled (default), else skipped.
 */
export function applyContinuationMaterialBudget(
  entries: readonly ContinuationCollectedMaterial[],
  tokenBudget: number | undefined | null,
  options: { truncateOnOverflow?: boolean; estimateTokens?: (text: string) => number } = {},
): ContinuationMaterialCollection {
  const estimator = options.estimateTokens ?? defaultEstimateTokens;
  const truncate = options.truncateOnOverflow !== false;
  const cloned: ContinuationCollectedMaterial[] = entries.map(entry => {
    const filtered = entry.excludedReason === 'filtered';
    return {
      ...entry,
      included: !filtered,
      truncated: false,
      excludedReason: filtered ? 'filtered' : undefined,
    };
  });

  for (const entry of cloned) {
    entry.tokens = estimator(entry.content);
  }

  const unlimited =
    tokenBudget === undefined ||
    tokenBudget === null ||
    !Number.isFinite(tokenBudget) ||
    tokenBudget <= 0;

  if (unlimited) {
    for (const entry of cloned) entry.included = entry.excludedReason !== 'filtered';
  } else {
    let remaining = Math.floor(tokenBudget);
    const candidates = cloned.filter(entry => entry.excludedReason !== 'filtered');
    for (const entry of candidates) entry.included = false;
    const order = candidates
      .map((entry, index) => ({ entry, index }))
      .sort((left, right) => right.entry.priority - left.entry.priority || left.index - right.index);
    for (const { entry } of order) {
      const tokens = entry.tokens;
      if (tokens <= remaining) {
        entry.included = true;
        entry.excludedReason = undefined;
        remaining -= tokens;
        continue;
      }
      if (truncate && remaining > 0) {
        const truncated = truncateTextToTokenBudget(entry.content, remaining, estimator);
        if (truncated.trim()) {
          entry.content = truncated;
          entry.tokens = estimator(truncated);
          entry.included = true;
          entry.truncated = true;
          entry.excludedReason = undefined;
          remaining = Math.max(0, remaining - entry.tokens);
          continue;
        }
      }
      entry.included = false;
      entry.truncated = false;
      entry.excludedReason = 'budget';
    }
  }

  const droppedSources = [...new Set(
    cloned.filter(entry => !entry.included).map(entry => entry.source),
  )];

  return {
    entries: cloned,
    totalTokens: cloned.reduce((sum, entry) => sum + entry.tokens, 0),
    includedTokens: cloned.reduce((sum, entry) => sum + (entry.included ? entry.tokens : 0), 0),
    droppedSources,
  };
}

export function collectContinuationMaterials(
  request: CollectContinuationMaterialsRequest,
  serviceDefaults?: ContinuationMaterialsServiceOptions,
): ContinuationMaterialCollection {
  const options = resolveCollectOptions(request.options, serviceDefaults);
  const rawCandidates = collectCandidates(request.sources ?? {}, options);
  const priorities = options.priorities;

  const entries: ContinuationCollectedMaterial[] = [];
  for (const candidate of rawCandidates) {
    const filteredContent = applyContinuationMaterialFilters(candidate.content, request.filters);
    const entry: ContinuationCollectedMaterial = {
      source: candidate.source,
      id: candidate.id,
      title: candidate.title,
      content: filteredContent,
      tokens: options.estimateTokens(filteredContent),
      priority: priorities[candidate.source] ?? 0,
      included: true,
      metadata: candidate.metadata,
      updatedAt: candidate.updatedAt,
    };
    if (!filteredContent) {
      entry.included = false;
      entry.excludedReason = 'filtered';
    }
    entries.push(entry);
  }

  return applyContinuationMaterialBudget(entries, request.tokenBudget, {
    truncateOnOverflow: request.options?.truncateOnOverflow,
    estimateTokens: options.estimateTokens,
  });
}

export function formatContinuationMaterials(
  collection: ContinuationMaterialCollection,
  options: { sourceLabels?: Partial<Record<ContinuationContextSourceKind, string>>; includeFiltered?: boolean } = {},
): string {
  const labels = { ...CONTINUATION_CONTEXT_SOURCE_LABELS, ...(options.sourceLabels ?? {}) };
  return collection.entries
    .filter(entry => entry.included || (options.includeFiltered && entry.content))
    .filter(entry => entry.content.trim() !== '')
    .map(entry => {
      const label = labels[entry.source];
      const heading = entry.title && entry.title !== label ? `${label} · ${entry.title}` : label;
      return `【${heading}】\n${entry.content}`;
    })
    .join('\n\n');
}

// ─── Module completion & module materials ───────────────────────────────────

/** Legacy snapshots may carry string entries (e.g. userRequirements); only material item objects are counted. */
function normalizeModuleItems(raw: readonly unknown[] | null | undefined): ContinuationMaterialItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is ContinuationMaterialItem => !!item && typeof item === 'object');
}

function itemContent(item: ContinuationMaterialItem): string {
  if (typeof item.content === 'string' && item.content.trim()) return item.content;
  if (item.data !== undefined) {
    if (typeof item.data === 'string') return item.data;
    try {
      return JSON.stringify(item.data, null, 2);
    } catch {
      return String(item.data);
    }
  }
  return '';
}

function resolveModuleState(
  module: ContinuationMaterialModuleId,
  input: ContinuationModuleCompletionInput,
  pendingFixes: readonly AgentPendingFix[],
): { state: ContinuationModuleCompletionState; pendingFixCount: number; attempts: number } {
  const moduleFixes = pendingFixes.filter(fix => fix.module === module);
  if (moduleFixes.length > 0) {
    const state: ContinuationModuleCompletionState =
      moduleFixes.some(fix => fix.completion === 'failed') ? 'failed' : 'partial';
    return {
      state,
      pendingFixCount: moduleFixes.length,
      attempts: Math.max(...moduleFixes.map(fix => fix.attempts)),
    };
  }

  const modulesProvided = input.modules !== null && input.modules !== undefined;
  const completion = input.materialCompletion ?? null;
  const completionModuleState = completion?.modules?.[module];
  if (typeof completionModuleState === 'string') {
    const mapped = LEGACY_COMPLETION_STATE_MAP[completionModuleState];
    if (mapped) return { state: mapped, pendingFixCount: 0, attempts: 0 };
  }

  if (modulesProvided && Object.prototype.hasOwnProperty.call(input.modules, module)) {
    return { state: 'complete', pendingFixCount: 0, attempts: 0 };
  }

  if (completion && completion.state === 'legacy_unknown') {
    return { state: 'legacy_unknown', pendingFixCount: 0, attempts: 0 };
  }
  if (modulesProvided || completion) {
    return { state: 'missing', pendingFixCount: 0, attempts: 0 };
  }
  return { state: 'legacy_unknown', pendingFixCount: 0, attempts: 0 };
}

export function computeContinuationModuleCompletions(
  input: ContinuationModuleCompletionInput,
  options: { estimateTokens?: (text: string) => number; moduleLabels?: Partial<Record<ContinuationMaterialModuleId, string>> } = {},
): ContinuationModuleCompletion[] {
  const estimator = options.estimateTokens ?? defaultEstimateTokens;
  const pendingFixes = input.pendingFixes ?? [];
  return CONTINUATION_MATERIAL_MODULE_IDS.map(module => {
    const items = normalizeModuleItems(input.modules?.[module]);
    const resolved = resolveModuleState(module, input, pendingFixes);
    const itemTokens = items.reduce((sum, item) => sum + estimator(itemContent(item)), 0);
    return {
      module,
      label: options.moduleLabels?.[module] ?? getContinuationModuleLabel(module),
      state: resolved.state,
      itemCount: items.length,
      tokens: itemTokens,
      pendingFixCount: resolved.pendingFixCount,
      attempts: resolved.attempts,
    };
  });
}

export function collectContinuationModuleMaterials(
  input: ContinuationModuleCompletionInput,
  options: ContinuationModuleMaterialsOptions = {},
): ContinuationModuleMaterial[] {
  const estimator = options.estimateTokens ?? defaultEstimateTokens;
  const completions = computeContinuationModuleCompletions(input, {
    estimateTokens: estimator,
    moduleLabels: options.moduleLabels,
  });
  return completions.map(completion => {
    const items = normalizeModuleItems(input.modules?.[completion.module]);
    const entries: ContinuationModuleMaterialEntry[] = items.map(item => {
      const content = itemContent(item);
      return {
        module: completion.module,
        id: item.id,
        title: item.title?.trim() || item.id,
        content,
        tokens: estimator(content),
        updatedAt: item.updatedAt,
      };
    });
    const content = entries
      .filter(entry => entry.content.trim() !== '')
      .map(entry => `- ${entry.title}：${entry.content}`)
      .join('\n');
    return {
      module: completion.module,
      label: completion.label,
      completion,
      entries,
      tokens: entries.reduce((sum, entry) => sum + entry.tokens, 0),
      content,
    };
  });
}

export function formatContinuationModuleMaterials(
  materials: readonly ContinuationModuleMaterial[],
  options: FormatModuleMaterialsOptions = {},
): string {
  const blocks: string[] = [];
  for (const material of materials) {
    if (!options.includeEmpty && material.entries.length === 0) continue;
    const status = options.includeCompletion
      ? `（${CONTINUATION_MODULE_COMPLETION_LABELS[material.completion.state]}）`
      : '';
    const lines = material.entries
      .filter(entry => entry.content.trim() !== '')
      .map(entry => `- ${entry.title}：${entry.content}`);
    const body = lines.join('\n');
    blocks.push(body ? `【${material.label}】${status}\n${body}` : `【${material.label}】${status}`);
  }
  return blocks.join('\n\n');
}

// ─── Service facade ─────────────────────────────────────────────────────────

export class ContinuationMaterialsService {
  private readonly defaults: ContinuationMaterialsServiceOptions;

  constructor(options: ContinuationMaterialsServiceOptions = {}) {
    this.defaults = options;
  }

  getModuleLabel(module: ContinuationMaterialModuleId | string): string {
    const id = module as ContinuationMaterialModuleId;
    return this.defaults.moduleLabels?.[id] ?? getContinuationModuleLabel(module);
  }

  getSourceLabel(source: ContinuationContextSourceKind): string {
    return this.defaults.sourceLabels?.[source] ?? CONTINUATION_CONTEXT_SOURCE_LABELS[source];
  }

  collect(request: CollectContinuationMaterialsRequest): ContinuationMaterialCollection {
    return collectContinuationMaterials(request, this.defaults);
  }

  applyBudget(
    entries: readonly ContinuationCollectedMaterial[],
    tokenBudget: number | undefined | null,
    options: { truncateOnOverflow?: boolean } = {},
  ): ContinuationMaterialCollection {
    return applyContinuationMaterialBudget(entries, tokenBudget, {
      truncateOnOverflow: options.truncateOnOverflow,
      estimateTokens: this.defaults.estimateTokens,
    });
  }

  format(
    collection: ContinuationMaterialCollection,
    options: { includeFiltered?: boolean } = {},
  ): string {
    return formatContinuationMaterials(collection, {
      sourceLabels: this.defaults.sourceLabels,
      includeFiltered: options.includeFiltered,
    });
  }

  collectAndFormat(request: CollectContinuationMaterialsRequest): {
    collection: ContinuationMaterialCollection;
    text: string;
  } {
    const collection = this.collect(request);
    return { collection, text: this.format(collection) };
  }

  computeModuleCompletions(input: ContinuationModuleCompletionInput): ContinuationModuleCompletion[] {
    return computeContinuationModuleCompletions(input, {
      estimateTokens: this.defaults.estimateTokens,
      moduleLabels: this.defaults.moduleLabels,
    });
  }

  collectModules(input: ContinuationModuleCompletionInput): ContinuationModuleMaterial[] {
    return collectContinuationModuleMaterials(input, {
      estimateTokens: this.defaults.estimateTokens,
      moduleLabels: this.defaults.moduleLabels,
    });
  }

  formatModules(
    materials: readonly ContinuationModuleMaterial[],
    options: FormatModuleMaterialsOptions = {},
  ): string {
    return formatContinuationModuleMaterials(materials, options);
  }
}
