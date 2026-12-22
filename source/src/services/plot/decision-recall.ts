/**
 * Decision recall (决策召回): local chronicle ranking, model batch scoring,
 * `<recall>` tag/directive formatting, and plot-task replacement helpers.
 *
 * Pure selection/formatting/scoring functions are exported alongside the
 * decoupled `runDecisionRecall` orchestrator so callers can inject data
 * sources, fetch, and optional vector/rerank scorers.
 */

import {
  DECISION_RECALL_CODES_PLACEHOLDER,
  DECISION_RECALL_DEFAULT_BATCH_SIZE,
  DECISION_RECALL_DEFAULT_CONTEXT_AI_FLOORS,
  DECISION_RECALL_FIXED_RECENT_COUNT,
  DECISION_RECALL_INPUT_PLACEHOLDER,
  DECISION_RECALL_TIMEOUT_MS,
  DECISION_RECALL_TOTAL_TIMEOUT_MS,
} from '../../core/constants';
import {
  AIHUBMIX_DECISION_API_URL,
  DECISION_RECALL_PROVIDER_LABELS,
  OPENROUTER_DECISION_API_URL,
  SILICONFLOW_DECISION_API_URL,
  normalizeDecisionRecallSettings,
} from '../../core/defaults/decision';
import { DEFAULT_TIME_RECALL_PLOT_PRESET } from '../../core/defaults/fill-prompt';
import type {
  DecisionRecallCandidate,
  DecisionRecallConfig,
  DecisionRecallEndpoint,
  DecisionRecallResult,
  DecisionRecallScoredCandidate,
  DecisionRecallScoringContent,
} from '../../core/types/plot';
import { isDecisionRecallReplacingPlotTasks } from '../../core/defaults/decision';
import type { TableDatabase, TableSheet } from '../../core/types/table';
import { isTableSheet } from '../../core/types/table';
import {
  abortableDelay,
  combineAbortSignals,
  createAbortError,
  estimateTokens,
  isAiFloor,
  logDebug,
  logWarn,
  maskSensitiveText,
  stripThinkingTags,
  throwIfAborted,
} from '../../core/utils';

export const DECISION_RECALL_TAG_NAME = 'recall';
export const TOTAL_TIMEOUT_ERROR = '决策召回总时长超过时限，未打完分的组已跳过';

/** Five-level relevance scale used by the model-choice protocol. */
export const DECISION_RECALL_LEVELS: readonly { label: string; score: number; description: string }[] = [
  { label: '无关', score: 1, description: '这件事与接下来的剧情没有关系' },
  { label: '弱相关', score: 2, description: '只有人物、地点或物品等表面重合，对接下来的剧情几乎没有影响' },
  { label: '一般相关', score: 3, description: '与当前剧情有一定联系，可以作为背景参考' },
  { label: '较相关', score: 4, description: '会明显影响接下来的剧情，例如牵涉的人物关系、未了结的事件、承诺或线索' },
  { label: '强相关', score: 5, description: '接下来的剧情直接延续、回应或依赖这件事' },
];

const LEVEL_SCORE_BY_LABEL = new Map(DECISION_RECALL_LEVELS.map((level) => [level.label, level.score]));
const CRITERIA: Record<string, string> = Object.fromEntries(
  DECISION_RECALL_LEVELS.map((level) => [level.label, level.description]),
);

export function decisionRecallLevelLabel(score: number): string {
  return DECISION_RECALL_LEVELS.reduce((best, level) => (
    Math.abs(level.score - score) < Math.abs(best.score - score) ? level : best
  )).label;
}

// ─── Tag / directive formatting ─────────────────────────────────────────────

export function splitTagNames(value: unknown): string[] {
  return String(value ?? '')
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
}

export interface PlotTaskRecallShape {
  enabled?: boolean;
  extractTags?: string;
  extractInjectTags?: string;
  allowEmptyTags?: boolean;
}

/** A task is recall-only when its single extract tag is `recall` and inject tags are recall-only. */
export function canPlotTaskUseDecisionRecall(task: PlotTaskRecallShape | null | undefined): boolean {
  if (!task || task.enabled === false) return false;
  const tags = splitTagNames(task.extractTags);
  return tags.length === 1
    && tags[0].toLowerCase() === DECISION_RECALL_TAG_NAME
    && splitTagNames(task.extractInjectTags).every((tag) => tag.toLowerCase() === DECISION_RECALL_TAG_NAME);
}

export function isDecisionRecallPlotTask(
  task: PlotTaskRecallShape | null | undefined,
  rawSettings: unknown,
): boolean {
  return canPlotTaskUseDecisionRecall(task) && isDecisionRecallReplacingPlotTasks(rawSettings);
}

/** Recall code block in the same shape as a model response, preserving the task's own tag name. */
export function buildRecallTagBlock(codes: readonly string[], tagName = DECISION_RECALL_TAG_NAME): string {
  return `<${tagName}>\n${codes.join('\n')}\n</${tagName}>`;
}

/**
 * Standalone recall message: substitute the code block placeholder first, then
 * the user input placeholder so input text containing placeholder-like tokens
 * is never substituted twice. Appends the block when absent; prepends input
 * when the directive has no input placeholder.
 */
export function buildDecisionRecallFinalMessage(
  directive: string,
  userInput: string,
  codes: readonly string[],
): string {
  if (codes.length === 0) return userInput;
  const block = buildRecallTagBlock(codes);
  let text = String(directive || '');
  text = text.includes(DECISION_RECALL_CODES_PLACEHOLDER)
    ? text.split(DECISION_RECALL_CODES_PLACEHOLDER).join(block)
    : `${text.trimEnd()}\n${block}`;
  if (!text.includes(DECISION_RECALL_INPUT_PLACEHOLDER)) return `${userInput}\n\n${text}`;
  return text.split(DECISION_RECALL_INPUT_PLACEHOLDER).join(userInput);
}

/** Response for a plot task taken over by decision recall; honors allowEmptyTags and the task tag. */
export function buildDecisionRecallPlotTaskResponse(
  task: PlotTaskRecallShape,
  codes: readonly string[],
): string {
  if (codes.length === 0 && task.allowEmptyTags !== true) return '';
  const tagName = splitTagNames(task.extractTags)[0] || DECISION_RECALL_TAG_NAME;
  return buildRecallTagBlock(codes, tagName);
}

export function sanitizeDecisionRecallError(error: unknown, apiKey = ''): string {
  const raw = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : String((error as { message?: unknown } | null)?.message ?? error ?? '');
  let text = apiKey ? raw.split(apiKey).join('***') : raw;
  text = maskSensitiveText(text).replace(/\s+/g, ' ').trim();
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

export function describeDecisionRecallWarning(result: DecisionRecallResult): string {
  if (result.status !== 'ok') return '';
  if (result.missingKey) {
    return `决策召回还没填 ${result.providerLabel} ${result.missingField || 'Key'}，本次只带上最新 ${result.fixed.length} 条纪要。`;
  }
  if (result.batchCount > 0 && result.failedBatchCount >= result.batchCount) {
    return `决策召回全部 ${result.batchCount} 组打分都失败了，本次只带上最新 ${result.fixed.length} 条纪要。`;
  }
  if (result.failedBatchCount > 0) {
    return `决策召回有 ${result.failedBatchCount}/${result.batchCount} 组打分失败，已跳过这些组，从其余纪要里选取。`;
  }
  if (result.failedRunCount > 0) {
    return `决策召回有 ${result.failedRunCount}/${result.batchCount * result.judgeRuns} 次判定失败，已按成功的几次取平均。`;
  }
  if (result.unscoredCount > 0) {
    return `决策模型漏答了 ${result.unscoredCount} 条纪要，这些纪要本次没参与挑选。`;
  }
  return '';
}

export function describeDecisionRecallErrors(result: DecisionRecallResult): string {
  if (result.status !== 'ok' || result.errors.length === 0) return '';
  return [...new Set(result.errors)].map((error) => maskSensitiveText(error)).join('；');
}

export function describeDecisionRecallResult(result: DecisionRecallResult): string {
  if (result.status === 'aborted') return '[决策召回] 已中止。';
  if (result.status === 'skipped') return `[决策召回] 跳过：${result.message}`;
  const scoreByKey = new Map(result.scored.map((entry) => [entry.row.rowKey, entry.score]));
  const picked = result.selected
    .map((row) => (scoreByKey.has(row.rowKey) ? `${row.indexCode}(${scoreByKey.get(row.rowKey)!.toFixed(2)})` : row.indexCode))
    .join(', ');
  if (result.candidateSource === 'local') {
    return `[本地召回] 候选 ${result.candidateCount} 条，选中 ${result.selected.length} 条：${picked}`;
  }
  const source = result.candidateSource === 'crossfire_index' ? '交火纪要索引' : '全部纪要';
  return `[决策召回] 候选 ${result.candidateCount} 条（${source}），附带世界书 ${result.worldbookChars} 字，分 ${result.batchCount} 组，`
    + `失败 ${result.failedBatchCount} 组，未打上分 ${result.unscoredCount} 条${result.missingKey ? `（未填 ${result.missingField || 'Key'}）` : ''}；`
    + `带上 ${result.selected.length} 条：${picked}`;
}

export function logDecisionRecallResult(result: DecisionRecallResult): void {
  logDebug(describeDecisionRecallResult(result));
}

// ─── Endpoint resolution ────────────────────────────────────────────────────

function assertEndpointUrl(url: string): void {
  if (!/^https?:\/\//i.test(url)) throw new Error('请输入完整的 HTTP 或 HTTPS 接口地址。');
  const parsed = new URL(url);
  if (!parsed.hostname) throw new Error('请输入完整的 HTTP 或 HTTPS 接口地址。');
  if (parsed.username || parsed.password) throw new Error('请把密钥填写在 Key 栏。');
}

/**
 * Resolves the active provider endpoint. Custom endpoints may omit the key
 * (local/unauthenticated services); hosted providers require their API key.
 */
export function resolveDecisionRecallEndpoint(settings: DecisionRecallConfig): DecisionRecallEndpoint {
  const label = DECISION_RECALL_PROVIDER_LABELS[settings.provider];
  const preset = (url: string, apiKey: string, model: string): DecisionRecallEndpoint => ({
    label,
    url,
    apiKey,
    model,
    missing: apiKey ? '' : 'Key',
  });
  if (settings.provider === 'custom') {
    const url = settings.customUrl.trim();
    let endpointError: string | undefined;
    if (url) {
      try {
        assertEndpointUrl(url);
      } catch (error) {
        endpointError = error instanceof Error ? error.message : '接口地址无法使用。';
      }
    }
    const missing = !url || endpointError ? '接口地址' : (!settings.customModel ? '模型名' : '');
    return {
      label,
      url,
      apiKey: settings.customApiKey,
      model: settings.customModel,
      missing,
      ...(endpointError ? { endpointError } : {}),
    };
  }
  if (settings.provider === 'openrouter') {
    return preset(OPENROUTER_DECISION_API_URL, settings.openrouterApiKey, settings.openrouterModel);
  }
  if (settings.provider === 'aihubmix') {
    return preset(AIHUBMIX_DECISION_API_URL, settings.aihubmixApiKey, settings.aihubmixModel);
  }
  return preset(SILICONFLOW_DECISION_API_URL, settings.siliconflowApiKey, settings.siliconflowModel);
}

// ─── Selection planning ─────────────────────────────────────────────────────

export interface DecisionRecallPlan {
  fixed: DecisionRecallCandidate[];
  pool: DecisionRecallCandidate[];
  needsScoring: boolean;
}

export interface DecisionRecallPlanOptions {
  candidateCodes: ReadonlySet<string> | null;
  recallCount: number;
  /** Defaults to the fixed latest-5 rule; local mode passes `localFixedCount`. */
  fixedCount?: number;
}

const byRowOrderAsc = (left: DecisionRecallCandidate, right: DecisionRecallCandidate): number =>
  left.rowOrder - right.rowOrder;

export function planDecisionRecall(
  candidates: readonly DecisionRecallCandidate[],
  options: DecisionRecallPlanOptions,
): DecisionRecallPlan {
  const ordered = [...candidates].sort(byRowOrderAsc);
  const requestedFixed = typeof options.fixedCount === 'number' && Number.isFinite(options.fixedCount)
    ? Math.max(0, Math.floor(options.fixedCount))
    : DECISION_RECALL_FIXED_RECENT_COUNT;
  const fixedCount = Math.min(requestedFixed, ordered.length);
  const fixed = ordered.slice(ordered.length - fixedCount);
  const pool = ordered
    .slice(0, ordered.length - fixedCount)
    .filter((row) => !options.candidateCodes || options.candidateCodes.has(row.indexCode));
  return { fixed, pool, needsScoring: pool.length > options.recallCount };
}

export function pickDecisionRecallRows(
  fixed: readonly DecisionRecallCandidate[],
  scored: readonly DecisionRecallScoredCandidate[],
  recallCount: number,
): DecisionRecallCandidate[] {
  const picked = [...scored]
    .sort((left, right) => (right.score - left.score) || (right.row.rowOrder - left.row.rowOrder))
    .slice(0, Math.max(0, recallCount))
    .map((item) => item.row);
  const seen = new Set<string>();
  const merged: DecisionRecallCandidate[] = [];
  for (const row of [...fixed, ...picked]) {
    if (seen.has(row.rowKey)) continue;
    seen.add(row.rowKey);
    merged.push(row);
  }
  return merged.sort(byRowOrderAsc);
}

export function chunkRecallRows<T>(rows: readonly T[], size: number): T[][] {
  const groups: T[][] = [];
  const step = Math.max(1, Math.floor(Number(size) || 1));
  for (let index = 0; index < rows.length; index += step) groups.push(rows.slice(index, index + step));
  return groups;
}

/** Extracts AM-style codes referenced by a crossfire chronicle index table. */
export function collectIndexedCodes(
  content: string | null | undefined,
  rows: readonly DecisionRecallCandidate[],
): Set<string> | null {
  if (!content) return null;
  const indexed = new Set<string>();
  const available = new Set(rows.map((row) => row.indexCode));
  for (const line of String(content).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) continue;
    const cells = trimmed.slice(1, -1).split(/(?<!\\)\|/);
    if (cells.length < 2) continue;
    const cell = cells[cells.length - 1].trim().replace(/\\\|/g, '|');
    if (available.has(cell)) indexed.add(cell);
    else if (cells.length === 2) {
      for (const code of cell.split(/[,，、;；]/).map((part) => part.trim())) {
        if (available.has(code)) indexed.add(code);
      }
    }
  }
  const codes = new Set(rows.map((row) => row.indexCode).filter((code) => indexed.has(code)));
  return codes.size > 0 ? codes : null;
}

export function estimateCandidateTokens(row: DecisionRecallCandidate): number {
  return estimateTokens([
    row.indexCode,
    row.timeSpan,
    row.location,
    row.summary,
    row.chronicleText,
    row.recallTags ?? '',
    row.keyDialogue ?? '',
  ].filter(Boolean).join('\n'));
}

/**
 * Selects fixed + top scored rows within a token budget (when provided).
 * Lowest-scored non-fixed rows are dropped first; if only fixed rows remain,
 * the oldest fixed row is dropped. Non-positive/absent budgets mean no limit.
 */
export function selectRecallWithinTokenBudget(
  fixed: readonly DecisionRecallCandidate[],
  scored: readonly DecisionRecallScoredCandidate[],
  recallCount: number,
  tokenBudget?: number | null,
): DecisionRecallCandidate[] {
  const picked = pickDecisionRecallRows(fixed, scored, recallCount);
  if (typeof tokenBudget !== 'number' || !Number.isFinite(tokenBudget) || tokenBudget <= 0) return picked;
  const fixedKeys = new Set(fixed.map((row) => row.rowKey));
  const scoreByKey = new Map(scored.map((entry) => [entry.row.rowKey, entry.score]));
  const chosen = picked.map((row) => ({ row, fixed: fixedKeys.has(row.rowKey) }));
  let total = chosen.reduce((sum, item) => sum + estimateCandidateTokens(item.row), 0);
  while (total > tokenBudget && chosen.length > 0) {
    let dropIndex = -1;
    let dropScore = Infinity;
    for (let index = 0; index < chosen.length; index += 1) {
      const item = chosen[index];
      if (item.fixed) continue;
      const score = scoreByKey.get(item.row.rowKey) ?? 0;
      if (dropIndex === -1 || score < dropScore
        || (score === dropScore && item.row.rowOrder < chosen[dropIndex].row.rowOrder)) {
        dropIndex = index;
        dropScore = score;
      }
    }
    if (dropIndex === -1) {
      dropIndex = 0;
      for (let index = 1; index < chosen.length; index += 1) {
        if (chosen[index].row.rowOrder < chosen[dropIndex].row.rowOrder) dropIndex = index;
      }
    }
    total -= estimateCandidateTokens(chosen[dropIndex].row);
    chosen.splice(dropIndex, 1);
  }
  return chosen.map((item) => item.row).sort(byRowOrderAsc);
}

// ─── Source parsing ─────────────────────────────────────────────────────────

export interface RecallRowsResult {
  rows: DecisionRecallCandidate[];
  entities?: string[][];
  error?: string;
}

function normalizeText(value: unknown): string {
  return String(value ?? '').normalize('NFKC').toLowerCase().trim();
}

/** Column-alias tolerant parser for a chronicle sheet `content` matrix. */
export function readLocalRecallRows(content: unknown): { rows: DecisionRecallCandidate[]; error: string } {
  const rows: DecisionRecallCandidate[] = [];
  if (!Array.isArray(content) || !Array.isArray(content[0])) return { rows, error: '纪要表没有表头。' };
  const header = (content[0] as unknown[]).map((value) => normalizeText(value).replace(/\s/g, ''));
  const column = (...names: string[]): number => header.findIndex((value) => names.includes(value));
  const code = column('编码索引', '索引编码', '纪要编码', 'index_code');
  const summary = column('概要', '概览', '概述', '摘要', 'summary');
  const chronicle = column('纪要', '纪要内容', '纪要正文', '事件纪要', '详细纪要', '正文', 'chronicle');
  const dialogue = column('关键对话', '重要对话', '关键台词', '关键对白', 'key_dialogue');
  const tags = column('召回标签', '召回锚点', 'recall_tags');
  const time = column('时间跨度', '时间', '阶段', '时段', 'time_span');
  const location = column('地点', '位置', '场景', '场所', 'location');
  if (code < 0) return { rows, error: '纪要表缺少编码索引列。' };
  if (Math.max(summary, chronicle, dialogue, tags) < 0) return { rows, error: '纪要表没有可检索的内容列。' };
  for (let rowIndex = 1; rowIndex < content.length; rowIndex += 1) {
    const row = content[rowIndex];
    if (!Array.isArray(row)) continue;
    const text = (col: number): string => (col >= 0 ? String(row[col] ?? '').trim() : '');
    const indexCode = text(code);
    if (!indexCode || /[<>\r\n]/.test(indexCode)
      || !(text(summary) || text(chronicle) || text(dialogue) || text(tags))) continue;
    rows.push({
      rowKey: indexCode,
      rowOrder: rowIndex - 1,
      indexCode,
      timeSpan: text(time),
      location: text(location),
      summary: text(summary),
      chronicleText: text(chronicle),
      recallTags: text(tags),
      keyDialogue: text(dialogue),
    });
  }
  return { rows, error: '' };
}

/** Scans all `sheet_*` tables for name/alias entity groups used by local recall. */
export function collectLocalRecallEntities(data: Record<string, unknown> | TableDatabase | null | undefined): string[][] {
  const groups: string[][] = [];
  if (!data || typeof data !== 'object') return groups;
  for (const [key, sheet] of Object.entries(data as Record<string, unknown>)) {
    if (!key.startsWith('sheet_')) continue;
    const candidate = sheet as TableSheet | null;
    if (!candidate || !Array.isArray(candidate.content?.[0])) continue;
    const header = candidate.content[0].map((value) => normalizeText(value));
    const nameIndex = header.findIndex((value) =>
      /^(姓名|名字|名称|人名|人物名|角色名|人物姓名|角色姓名|物品名|物品名称|地点名|地点名称|组织名|组织名称|name)$/.test(value));
    if (nameIndex < 0) continue;
    const aliasIndexes = header.flatMap((value, index) =>
      (/^(别名|别称|昵称|称呼|绰号|外号|alias|aliases)$/.test(value) ? [index] : []));
    for (const row of candidate.content.slice(1)) {
      if (!Array.isArray(row)) continue;
      const names = [
        normalizeText(row[nameIndex]),
        ...aliasIndexes.flatMap((index) => normalizeText(row[index]).split(/[,、;|/\n]/)),
      ]
        .map((name) => name.trim())
        .filter((name) => name.length >= 2 && name.length <= 24 && !/^(未知|暂无|不详|无名|none|null|不明)$/.test(name));
      if (names.length) groups.push([...new Set(names)]);
    }
  }
  return groups;
}

function findChronicleTable(data: Record<string, unknown> | null): TableSheet | null {
  if (!data) return null;
  let fallback: TableSheet | null = null;
  for (const value of Object.values(data)) {
    if (!isTableSheet(value)) continue;
    const name = normalizeText(value.name);
    if (name === normalizeText('纪要表')) return value;
    if (!fallback && Array.isArray(value.content?.[0])) {
      const header = value.content[0].map((cell) => normalizeText(cell).replace(/\s/g, ''));
      if (header.some((cell) => ['编码索引', '索引编码', '纪要编码', 'index_code'].includes(cell))) fallback = value;
    }
  }
  return fallback;
}

/** Reads chronicle rows and entity groups from a merged table database. */
export function readRecallCandidatesFromDatabase(
  data: Record<string, unknown> | TableDatabase | null | undefined,
): RecallRowsResult {
  const record = data && typeof data === 'object' ? data as Record<string, unknown> : null;
  const sheet = findChronicleTable(record);
  const entities = collectLocalRecallEntities(record);
  if (!sheet) return { rows: [], entities, error: '没有找到纪要表。' };
  const { rows, error } = readLocalRecallRows(sheet.content);
  return { rows, entities, error };
}

const MVU_UPDATE_BLOCK_PATTERN = /<(updatevariable|variableupdate|jsonpatch)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;

function removeTagBlockPairs(text: string, start: string, end: string): string {
  if (!text || !start || !end) return text;
  const lowerText = text.toLowerCase();
  const lowerStart = start.toLowerCase();
  const lowerEnd = end.toLowerCase();
  let result = '';
  let cursor = 0;
  while (cursor < lowerText.length) {
    const startIndex = lowerText.indexOf(lowerStart, cursor);
    if (startIndex === -1) break;
    const endIndex = lowerText.indexOf(lowerEnd, startIndex + lowerStart.length);
    if (endIndex === -1) break;
    result += text.slice(cursor, startIndex);
    cursor = endIndex + lowerEnd.length;
  }
  return result + text.slice(cursor);
}

/** Strips thinking, MVU variable blocks, default status/option blocks and leftover tags. */
export function cleanRecallFloorText(text: string): string {
  let result = stripThinkingTags(String(text ?? ''));
  if (/<(?:updatevariable|variableupdate|jsonpatch)\b/i.test(result)) {
    result = result.replace(MVU_UPDATE_BLOCK_PATTERN, '\n');
  }
  for (const rule of DEFAULT_TIME_RECALL_PLOT_PRESET.contextExcludeRules ?? []) {
    result = removeTagBlockPairs(result, rule.start, rule.end);
  }
  return result
    .replace(/<[^>]+>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Recently cleaned AI floors used as recall scoring context. */
export function collectRecallAiFloors(
  chat: readonly unknown[] | null | undefined,
  count: number = DECISION_RECALL_DEFAULT_CONTEXT_AI_FLOORS,
): string[] {
  const floors: string[] = [];
  const list = Array.isArray(chat) ? chat : [];
  const limit = Math.max(0, Math.floor(Number(count) || 0));
  for (let index = list.length - 1; index >= 0 && floors.length < limit; index -= 1) {
    const message = list[index] as { mes?: unknown } | null;
    if (!message || !isAiFloor(message)) continue;
    const text = cleanRecallFloorText(String(message.mes ?? ''));
    if (text) floors.unshift(text);
  }
  return floors;
}

// ─── Local ranking ──────────────────────────────────────────────────────────

const STOP_WORDS = new Set('一个 一下 起来 什么 怎么 为什么 现在 这里 那里 他们 她们 我们 你们 自己 这个 那个 这些 那些 好像 还是 已经 只是 知道 看着 说道 说了 继续 时候 突然 然后 如果 可以 这样 那样 有些 你的 我的 他的 她的 没有 不是 有点 但是 于是 似乎 看了 一眼 了她 了他 的人 了吗 的是 的话 the and for was are you she her his that this with from'.split(' '));

const CONCEPT_GROUPS: readonly (readonly string[])[] = [
  ['约定', '誓言', '承诺', '许诺', '诺言'], ['失约', '违约', '背约', '食言'],
  ['背叛', '出卖', '叛变'], ['托付', '交托', '托管', '保管'], ['归还', '还给', '交还'],
  ['身世', '来历', '出身'], ['救命', '救下', '救了', '搭救'], ['告别', '分别', '道别'],
];

interface LocalTerm {
  weight: number;
  reason: string;
  context?: boolean;
}

type LocalField = [string, number];

// CJK bi/tri-grams catch unknown names/places; Latin words and codes match whole tokens.
function tokenizeLocalText(text: string, visit: (word: string) => void): void {
  for (const part of text.match(/[a-z0-9_]+|[\u3400-\u9fff]+|[\u3040-\u30ff\uac00-\ud7af]+/g) ?? []) {
    if (/^[a-z0-9_]/.test(part)) {
      if (part.length > 1 && !STOP_WORDS.has(part)) visit(part);
      continue;
    }
    for (let index = 0; index < part.length - 1; index += 1) {
      const pair = part.slice(index, index + 2);
      if (!STOP_WORDS.has(pair)) visit(pair);
      if (index + 2 < part.length) visit(part.slice(index, index + 3));
    }
  }
}

function buildLocalQuery(input: string, context: string[], entities: string[][]) {
  const terms = new Map<string, LocalTerm>();
  const add = (term: string, weight: number, reason: string, isContext = false): void => {
    if (/^[的了着过吗呢吧啊]|[的了着吗呢吧啊]$/.test(term) || STOP_WORDS.has(term)) return;
    if ((terms.get(term)?.weight ?? 0) < weight) terms.set(term, { weight, reason, context: isContext });
  };
  const query = normalizeText(input).slice(-4096);
  const floors = context.map((text) => normalizeText(text).slice(-1200));
  tokenizeLocalText(query, (word) => add(word, 1, word));
  floors.forEach((text, index) => tokenizeLocalText(text, (word) =>
    add(word, 0.22 / (floors.length - index), `前文·${word}`, true)));
  for (const group of CONCEPT_GROUPS) {
    const match = group.find((word) => query.includes(word));
    if (match) for (const word of group) add(word, 0.46, `${match}关联${word}`);
  }
  const names = new Map<string, LocalTerm>();
  for (const group of entities) {
    const direct = group.find((name) => query.includes(name));
    const match = direct || group.find((name) => floors.some((text) => text.includes(name)));
    if (!match) continue;
    for (const name of group) {
      const weight = direct ? 2.4 : 0.5;
      if (weight <= (names.get(name)?.weight ?? 0)) continue;
      names.set(name, {
        weight,
        context: !direct,
        reason: (direct ? '' : '前文·') + (name === match ? name : `${match}→${name}`),
      });
    }
  }
  return { terms, names: [...names].sort((a, b) => b[1].weight - a[1].weight).slice(0, 48), query };
}

function localFields(row: DecisionRecallCandidate): LocalField[] {
  return [
    [normalizeText(row.summary), 2],
    [normalizeText(row.location), 1.8],
    [normalizeText(row.timeSpan), 1.2],
    [normalizeText(row.recallTags), 2.3],
    [normalizeText(row.keyDialogue), 1.4],
    [normalizeText(row.chronicleText), 1],
  ];
}

function localSignature(row: DecisionRecallCandidate): Set<string> {
  const result = new Set<string>();
  tokenizeLocalText(normalizeText([row.summary, row.chronicleText].join(' ')).slice(0, 1200), (word) => result.add(word));
  return result;
}

function isSimilarSignature(left: Set<string>, right: Set<string>): boolean {
  if (!left.size || !right.size || Math.min(left.size, right.size) < 0.8 * Math.max(left.size, right.size)) return false;
  let overlap = 0;
  for (const word of left) if (right.has(word)) overlap += 1;
  return overlap >= 0.8 * (left.size + right.size - overlap);
}

export interface LocalRecallRankOptions {
  fixedCount: number;
  limit: number;
  signal?: AbortSignal | null;
  yieldIntervalMs?: number;
}

export interface LocalRecallRankResult {
  fixed: DecisionRecallCandidate[];
  selected: DecisionRecallCandidate[];
  scored: DecisionRecallScoredCandidate[];
  candidateCount: number;
}

/**
 * Local heuristic recall: keyword tokenization + BM25-style rarity + field
 * weights + concept/entity matching + recency bonus + exact code hit + 80%
 * similarity dedupe. Yields to the event loop periodically and honors abort.
 */
export async function rankLocalRecallCandidates(
  rows: readonly DecisionRecallCandidate[],
  input: string,
  context: readonly string[],
  entities: readonly (readonly string[])[],
  options: LocalRecallRankOptions,
): Promise<LocalRecallRankResult> {
  throwIfAborted(options.signal);
  const { terms, names, query } = buildLocalQuery(input, [...context], entities.map((group) => [...group]));
  const mentionedCodes = new Set(query.match(/[a-z0-9_-]+/g) ?? []);
  const unique = new Map<string, DecisionRecallCandidate>();
  for (const row of rows) {
    const code = normalizeText(row.indexCode);
    if (code && (unique.get(code)?.rowOrder ?? -1) < row.rowOrder) unique.set(code, row);
  }
  const ordered = [...unique.values()].sort(byRowOrderAsc);
  const fixedCount = Math.max(0, Math.min(Math.floor(Number(options.fixedCount) || 0), ordered.length));
  const split = ordered.length - fixedCount;
  const fixed = ordered.slice(split);
  const pool = ordered.slice(0, split);

  const frequency = new Map<string, number>();
  const docs: { row: DecisionRecallCandidate; hits: Map<string, number>; size: number; exact: boolean }[] = [];
  let totalSize = 0;
  const yieldInterval = options.yieldIntervalMs ?? 10;
  let lastYield = Date.now();
  const yieldToHost = async (): Promise<void> => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    throwIfAborted(options.signal);
    lastYield = Date.now();
  };

  for (const [name, term] of names) terms.set(`@${name}`, term);
  for (const row of pool) {
    if (Date.now() - lastYield >= yieldInterval) await yieldToHost();
    const hits = new Map<string, number>();
    let size = 0;
    const values = localFields(row);
    for (const [value, weight] of values) {
      size += value.length;
      tokenizeLocalText(value, (word) => {
        if (terms.has(word)) hits.set(word, (hits.get(word) ?? 0) + weight);
      });
    }
    for (const [name] of names) {
      if (values.some(([value]) => value.includes(name))) hits.set(`@${name}`, 2);
    }
    for (const word of hits.keys()) frequency.set(word, (frequency.get(word) ?? 0) + 1);
    totalSize += size;
    const exact = mentionedCodes.has(normalizeText(row.indexCode));
    if (hits.size || exact) docs.push({ row, hits, size, exact });
  }

  const average = Math.max(1, totalSize / Math.max(1, pool.length));
  const rarity = new Map([...frequency].map(([word, count]) =>
    [word, Math.log(1 + (pool.length + 1) / (count + 0.5))]));
  const scored: DecisionRecallScoredCandidate[] = [];
  for (const { row, hits, size, exact } of docs) {
    if (Date.now() - lastYield >= yieldInterval) await yieldToHost();
    const evidence: [string, number][] = [];
    let score = 0;
    let contextScore = 0;
    for (const [word, count] of hits) {
      const term = terms.get(word)!;
      const contribution = term.weight * rarity.get(word)! * (2.5 * count) / (count + 1.5 * (0.4 + 0.6 * size / average));
      evidence.push([term.reason, contribution]);
      if (term.context) contextScore += contribution;
      else score += contribution;
    }
    // Limit scattered context-only overlaps so current-input clues dominate.
    if (!exact && !score && hits.size < 2 && contextScore < 0.8) continue;
    score += 2 * contextScore / (2 + contextScore);
    const reasons: string[] = [];
    for (const [reason] of evidence.sort((a, b) => b[1] - a[1])) {
      if (reasons.some((item) => item.includes(reason) || reason.includes(item))) continue;
      reasons.push(reason);
      if (reasons.length === 3) break;
    }
    if (exact) reasons.unshift('编码命中');
    const age = Math.max(0, pool[pool.length - 1].rowOrder - row.rowOrder);
    score = score * (1 + 0.08 / (1 + age / 25));
    scored.push({ row, score: exact ? 100 + Math.min(99, score) : Math.min(99, score), reasons });
  }
  scored.sort((a, b) => (b.score - a.score) || (b.row.rowOrder - a.row.rowOrder));

  const limit = Math.max(0, Math.floor(Number(options.limit) || 0));
  const selected = [...fixed];
  const signatures = fixed.map(localSignature);
  for (const hit of scored) {
    if (selected.length >= fixed.length + limit) break;
    if (Date.now() - lastYield >= yieldInterval) await yieldToHost();
    const words = localSignature(hit.row);
    if (hit.score < 100 && signatures.some((other) => isSimilarSignature(words, other))) continue;
    signatures.push(words);
    selected.push(hit.row);
  }
  return {
    fixed,
    selected: selected.sort(byRowOrderAsc),
    scored,
    candidateCount: pool.length,
  };
}

// ─── Model scoring protocol ─────────────────────────────────────────────────

export function buildDecisionRecallState(context: {
  aiFloors: readonly string[];
  userInput: string;
  worldbook?: string;
}): string {
  const parts: string[] = [];
  const worldbook = String(context.worldbook || '').trim();
  if (worldbook) parts.push(`【世界书（设定与背景，供判断相关性参考）】\n${worldbook}`);
  const floors = (context.aiFloors || []).map((text) => String(text || '').trim()).filter(Boolean);
  if (floors.length > 0) parts.push(`【前文（最近的 AI 回复，按时间先后）】\n${floors.join('\n\n')}`);
  parts.push(`【用户最新输入】\n${String(context.userInput || '').trim()}`);
  return parts.join('\n\n');
}

function buildRowDescription(row: DecisionRecallCandidate, scoringContent: DecisionRecallScoringContent): string {
  const lines = [`编码：${row.indexCode}`];
  if (row.timeSpan) lines.push(`时间：${row.timeSpan}`);
  if (row.location) lines.push(`地点：${row.location}`);
  lines.push(`概要：${row.summary}`);
  if (scoringContent === 'full' && row.chronicleText) lines.push(`纪要正文：${row.chronicleText}`);
  return lines.join('\n');
}

export function buildDecisionRecallBatchBody(
  model: string,
  state: string,
  rows: readonly DecisionRecallCandidate[],
  scoringContent: DecisionRecallScoringContent,
) {
  const questions: Record<string, { type: 'choice'; instructions: string; criteria: Record<string, string> }> = {};
  rows.forEach((row, index) => {
    questions[`r${index + 1}`] = {
      type: 'choice',
      instructions: [
        '下面是一条已经发生过的事件纪要。结合前文和用户最新输入，判断这件事与接下来剧情发展的相关程度。',
        buildRowDescription(row, scoringContent),
      ].join('\n'),
      criteria: { ...CRITERIA },
    };
  });
  return { model, state, questions };
}

export function readOptionProbability(probabilities: unknown, label: string): number | null {
  if (Array.isArray(probabilities)) {
    const entry = probabilities.find((item: { choice?: unknown; label?: unknown; option?: unknown } | null) =>
      (item?.choice ?? item?.label ?? item?.option) === label) as
      { probability?: unknown; p?: unknown } | undefined;
    const value = Number(entry?.probability ?? entry?.p);
    return entry && Number.isFinite(value) ? value : null;
  }
  if (probabilities && typeof probabilities === 'object') {
    const value = Number((probabilities as Record<string, unknown>)[label]);
    return Number.isFinite(value) ? value : null;
  }
  return null;
}

function readRowScore(answer: unknown): number | null {
  if (!answer || typeof answer !== 'object') return null;
  const record = answer as { choice?: unknown; probabilities?: unknown };
  const choice = String(record.choice ?? '').trim();
  let weighted = 0;
  let total = 0;
  for (const level of DECISION_RECALL_LEVELS) {
    const probability = readOptionProbability(record.probabilities, level.label);
    if (probability === null || probability <= 0) continue;
    weighted += probability * level.score;
    total += probability;
  }
  const score = weighted / total;
  if (total > 0 && Number.isFinite(score)) return score;
  const chosen = LEVEL_SCORE_BY_LABEL.get(choice);
  return chosen === undefined ? null : chosen;
}

export function interpretDecisionRecallBatchResponse(
  payload: unknown,
  rows: readonly DecisionRecallCandidate[],
): Map<string, number> {
  const scores = new Map<string, number>();
  const answers = (payload as { answers?: unknown } | null)?.answers;
  if (!answers || typeof answers !== 'object') return scores;
  rows.forEach((row, index) => {
    const score = readRowScore((answers as Record<string, unknown>)[`r${index + 1}`]);
    if (score !== null) scores.set(row.rowKey, score);
  });
  return scores;
}

export function resolveDecisionRecallTotalTimeoutMs(judgeRuns: number): number {
  return DECISION_RECALL_TOTAL_TIMEOUT_MS * Math.max(1, Math.floor(Number(judgeRuns) || 1));
}

function retryDelayMs(attempt: number, rateLimited: boolean): number {
  return (rateLimited ? 4000 : 1500) * (attempt + 1);
}

const NON_RETRYABLE_STATUSES = new Set([400, 401, 402, 403, 404, 413, 422]);
const FATAL_STATUSES = new Set([401, 402, 403, 404]);

// ─── Orchestrator ───────────────────────────────────────────────────────────

export interface DecisionRecallSourcePort {
  loadRows?: (options?: { signal?: AbortSignal | null; local?: boolean }) => Promise<RecallRowsResult>;
  loadLocalRows?: (signal?: AbortSignal | null) => Promise<RecallRowsResult>;
  loadChat?: () => readonly unknown[] | null | undefined;
  loadCrossfireIndexContent?: () => Promise<string | null>;
  loadWorldbookContent?: (scanText: string, signal?: AbortSignal | null) => Promise<string>;
}

/**
 * Optional vector/rerank scoring callback for local recall. Returns scored
 * candidates or a `rowKey → score` map; only rows already in the local ranked
 * pool are rescored.
 */
export type RecallCandidateScorer = (
  query: string,
  candidates: readonly DecisionRecallCandidate[],
  options: { context: string[]; worldbook: string; signal?: AbortSignal | null },
) => Promise<readonly DecisionRecallScoredCandidate[] | ReadonlyMap<string, number> | Record<string, number>>;

export interface DecisionRecallDeps {
  sources?: DecisionRecallSourcePort;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  timeoutMs?: number;
  totalTimeoutMs?: number;
  scoreCandidates?: RecallCandidateScorer;
  rerank?: RecallCandidateScorer;
}

export interface DecisionRecallRunOptions {
  userInput: string;
  settings?: Partial<DecisionRecallConfig> | null;
  signal?: AbortSignal | null;
  candidates?: readonly DecisionRecallCandidate[] | null;
  entities?: string[][];
  candidateCodes?: ReadonlySet<string> | null;
  crossfireIndexContent?: string | null;
  worldbookContent?: string;
  aiFloors?: string[];
  chat?: readonly unknown[];
  source?: DecisionRecallSourcePort;
  tokenBudget?: number;
}

interface GroupRequestOutcome {
  scores?: Map<string, number>;
  error?: string;
  rateLimited?: boolean;
  retryable?: boolean;
  fatal?: boolean;
}

type GroupOutcome = { kind: 'scored'; scores: Map<string, number> } | { kind: 'failed'; error: string } | { kind: 'aborted' };

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(createAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

interface DeadlineResult<T> {
  ok: boolean;
  value?: T;
  timedOut?: boolean;
  error?: unknown;
}

async function runWithRequestTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  runSignal: AbortSignal,
): Promise<DeadlineResult<T>> {
  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, timeoutMs);
  const signal = combineAbortSignals([runSignal, timeoutController.signal]);
  try {
    const value = await new Promise<T>((resolve, reject) => {
      if (signal.aborted) {
        reject(createAbortError());
        return;
      }
      const onAbort = (): void => reject(createAbortError());
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve().then(() => work(signal)).then(
        (result) => { signal.removeEventListener('abort', onAbort); resolve(result); },
        (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
      );
    });
    return { ok: true, value };
  } catch (error) {
    if (timedOut) return { ok: false, timedOut: true, error };
    return { ok: false, error };
  } finally {
    clearTimeout(timer);
  }
}

interface ResponseLike {
  ok?: boolean;
  status?: number;
  json?: () => Promise<unknown>;
  text?: () => Promise<string>;
}

async function readResponseErrorMessage(response: ResponseLike, clean: (error: unknown) => string): Promise<string> {
  let raw = '';
  try {
    if (typeof response.text === 'function') raw = await response.text();
  } catch {
    return '';
  }
  if (!raw) return '';
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: unknown } | string; message?: unknown };
    const message = typeof parsed.error === 'string'
      ? parsed.error
      : (parsed.error?.message ?? parsed.message);
    if (message !== undefined && message !== null) return clean(message);
  } catch {
    // Non-JSON error body: fall through to raw text.
  }
  return clean(raw);
}

function normalizeScorerResult(
  result: readonly DecisionRecallScoredCandidate[] | ReadonlyMap<string, number> | Record<string, number>,
): Map<string, number> {
  const map = new Map<string, number>();
  if (result instanceof Map) {
    for (const [key, value] of result) {
      const score = Number(value);
      if (Number.isFinite(score)) map.set(String(key), score);
    }
    return map;
  }
  if (Array.isArray(result)) {
    for (const entry of result) {
      if (!entry || !entry.row) continue;
      const score = Number(entry.score);
      if (Number.isFinite(score)) map.set(entry.row.rowKey, score);
    }
    return map;
  }
  if (result && typeof result === 'object') {
    for (const [key, value] of Object.entries(result)) {
      const score = Number(value);
      if (Number.isFinite(score)) map.set(key, score);
    }
  }
  return map;
}

/**
 * Runs one recall pass (local or model engine). Aborts return `aborted`;
 * missing tables return `skipped`; all scoring degradation stays inside an
 * `ok` result with warnings/errors so sending is never blocked.
 */
export async function runDecisionRecall(
  options: DecisionRecallRunOptions,
  deps: DecisionRecallDeps = {},
): Promise<DecisionRecallResult> {
  const settings = normalizeDecisionRecallSettings(options.settings ?? {});
  const outerSignal = options.signal ?? undefined;
  const outerAborted = (): boolean => outerSignal?.aborted === true;
  if (outerAborted()) return { status: 'aborted' };

  const controller = new AbortController();
  const runSignal = controller.signal;
  let stopError = '';
  const stopWith = (error: string): void => {
    if (!stopError) stopError = error;
    if (!runSignal.aborted) controller.abort();
  };
  const onOuterAbort = (): void => { controller.abort(); };
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true });

  const judgeRuns = Math.max(1, Math.floor(settings.judgeRuns) || 1);
  const totalTimeoutMs = deps.totalTimeoutMs ?? resolveDecisionRecallTotalTimeoutMs(judgeRuns);
  const totalTimer = setTimeout(() => {
    if (!outerAborted()) stopWith(TOTAL_TIMEOUT_ERROR);
  }, totalTimeoutMs);

  const sleep = deps.sleep ?? ((ms: number, signal?: AbortSignal | null) => abortableDelay(ms, signal));
  const source = options.source ?? deps.sources;
  const stoppedBeforeScoring = (): DecisionRecallResult => (
    outerAborted()
      ? { status: 'aborted' }
      : { status: 'skipped', reason: 'table_unavailable', message: stopError || '纪要表读取已中止。' }
  );

  try {
    // ── 1. Load rows ──
    let loaded: RecallRowsResult;
    if (Array.isArray(options.candidates)) {
      loaded = { rows: [...options.candidates], entities: options.entities };
    } else {
      if (!source) {
        return { status: 'skipped', reason: 'table_unavailable', message: '未配置纪要数据源。' };
      }
      try {
        const loadPromise = settings.engine === 'local' && source.loadLocalRows
          ? source.loadLocalRows(runSignal)
          : source.loadRows
            ? source.loadRows({ signal: runSignal, local: settings.engine === 'local' })
            : Promise.resolve({ rows: [], error: '没有找到纪要表。' });
        loaded = await withAbort(Promise.resolve(loadPromise), runSignal);
      } catch (error) {
        if (outerAborted()) return { status: 'aborted' };
        if (runSignal.aborted) return stoppedBeforeScoring();
        return {
          status: 'skipped',
          reason: 'table_unavailable',
          message: sanitizeDecisionRecallError(error) || '无法读取纪要表。',
        };
      }
    }
    if (runSignal.aborted) return stoppedBeforeScoring();
    if (loaded.error) return { status: 'skipped', reason: 'table_unavailable', message: loaded.error };
    const rows = loaded.rows ?? [];
    if (rows.length === 0) return { status: 'skipped', reason: 'no_rows', message: '纪要表还没有纪要。' };

    const resolveAiFloors = (): string[] => {
      if (Array.isArray(options.aiFloors)) return options.aiFloors;
      if (!settings.contextAiFloors) return [];
      const chat = options.chat ?? source?.loadChat?.() ?? [];
      return collectRecallAiFloors(chat, settings.contextAiFloors);
    };

    // ── 2. Local engine ──
    if (settings.engine === 'local') {
      const aiFloors = resolveAiFloors();
      let ranked: LocalRecallRankResult;
      try {
        ranked = await rankLocalRecallCandidates(
          rows,
          options.userInput,
          aiFloors,
          loaded.entities ?? options.entities ?? [],
          { fixedCount: settings.localFixedCount, limit: settings.recallCount, signal: runSignal },
        );
      } catch (error) {
        if (outerAborted()) return { status: 'aborted' };
        if (runSignal.aborted) return stoppedBeforeScoring();
        throw error;
      }
      if (runSignal.aborted) return stoppedBeforeScoring();

      let scored = ranked.scored;
      let selected: DecisionRecallCandidate[];
      const scorer = deps.rerank ?? deps.scoreCandidates;
      if (scorer && ranked.scored.length > 0) {
        try {
          const raw = await withAbort(
            scorer(
              options.userInput,
              ranked.scored.map((entry) => entry.row),
              {
                context: aiFloors,
                worldbook: String(options.worldbookContent ?? ''),
                signal: runSignal,
              },
            ),
            runSignal,
          );
          const rescoredScores = normalizeScorerResult(raw);
          if (rescoredScores.size > 0) {
            scored = ranked.scored.map((entry) => {
              const next = rescoredScores.get(entry.row.rowKey);
              return next === undefined
                ? entry
                : { ...entry, score: next, reasons: [...(entry.reasons ?? []), '向量重排'] };
            }).sort((a, b) => (b.score - a.score) || (b.row.rowOrder - a.row.rowOrder));
          }
        } catch (error) {
          if (outerAborted()) return { status: 'aborted' };
          if (runSignal.aborted) return stoppedBeforeScoring();
          logWarn('[决策召回] 本地向量/重排打分失败，使用关键词结果:', sanitizeDecisionRecallError(error));
        }
      }
      selected = selectRecallWithinTokenBudget(
        ranked.fixed,
        scored,
        settings.recallCount,
        options.tokenBudget,
      );
      return {
        status: 'ok',
        selected,
        fixed: ranked.fixed,
        scored,
        candidateCount: ranked.candidateCount,
        candidateSource: 'local',
        batchCount: 0,
        failedBatchCount: 0,
        judgeRuns: 0,
        failedRunCount: 0,
        unscoredCount: 0,
        worldbookChars: 0,
        missingKey: false,
        providerLabel: '本地算法',
        errors: [],
      };
    }

    // ── 3. Model engine: plan candidates ──
    let crossfireContent: string | null = null;
    if (settings.engine === 'model') {
      if (options.crossfireIndexContent !== undefined) {
        crossfireContent = options.crossfireIndexContent;
      } else if (source?.loadCrossfireIndexContent) {
        try {
          crossfireContent = await withAbort(Promise.resolve(source.loadCrossfireIndexContent()), runSignal);
        } catch {
          if (runSignal.aborted) return stoppedBeforeScoring();
          logWarn('[决策召回] 读取交火索引失败，使用全部纪要作为候选。');
        }
      }
      if (runSignal.aborted) return stoppedBeforeScoring();
    }
    const candidateCodes = options.candidateCodes !== undefined
      ? options.candidateCodes
      : collectIndexedCodes(crossfireContent, rows);
    const plan = planDecisionRecall(rows, {
      candidateCodes,
      recallCount: settings.recallCount,
      fixedCount: DECISION_RECALL_FIXED_RECENT_COUNT,
    });
    const endpoint = resolveDecisionRecallEndpoint(settings);
    const base = {
      fixed: plan.fixed,
      candidateCount: plan.pool.length,
      candidateSource: candidateCodes ? 'crossfire_index' as const : 'all_rows' as const,
      providerLabel: endpoint.label,
      judgeRuns: settings.judgeRuns,
      failedRunCount: 0,
      worldbookChars: 0,
    };

    if (!plan.needsScoring) {
      const settled = plan.pool.map((row) => ({ row, score: 0 }));
      return {
        status: 'ok',
        ...base,
        selected: selectRecallWithinTokenBudget(plan.fixed, settled, plan.pool.length, options.tokenBudget),
        scored: [],
        batchCount: 0,
        failedBatchCount: 0,
        unscoredCount: 0,
        missingKey: false,
        errors: [],
      };
    }
    if (endpoint.missing) {
      return {
        status: 'ok',
        ...base,
        selected: selectRecallWithinTokenBudget(plan.fixed, [], settings.recallCount, options.tokenBudget),
        scored: [],
        batchCount: 0,
        failedBatchCount: 0,
        unscoredCount: plan.pool.length,
        missingKey: true,
        missingField: endpoint.missing,
        errors: endpoint.endpointError ? [endpoint.endpointError] : [],
      };
    }

    // ── 4. Model scoring ──
    const aiFloors = resolveAiFloors();
    let worldbook = '';
    if (options.worldbookContent !== undefined) {
      worldbook = String(options.worldbookContent || '').trim();
    } else if (source?.loadWorldbookContent) {
      try {
        const scanText = [...aiFloors, options.userInput].join('\n');
        worldbook = String(await withAbort(
          Promise.resolve(source.loadWorldbookContent(scanText, runSignal)),
          runSignal,
        ) || '').trim();
      } catch (error) {
        if (outerAborted()) return { status: 'aborted' };
        if (runSignal.aborted) return stoppedBeforeScoring();
        logWarn('[决策召回] 读取附加世界书失败，本次继续召回。');
      }
    }
    if (runSignal.aborted) return stoppedBeforeScoring();
    base.worldbookChars = worldbook.length;

    const state = buildDecisionRecallState({ aiFloors, userInput: options.userInput, worldbook });
    const groups = chunkRecallRows(plan.pool, settings.batchSize || DECISION_RECALL_DEFAULT_BATCH_SIZE);
    const fetchImpl = deps.fetch ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined);
    const apiKey = endpoint.apiKey.replace(/[\r\n\0]+/g, '').trim();
    const cleanError = (error: unknown): string => sanitizeDecisionRecallError(error, apiKey);
    const timeoutMs = deps.timeoutMs ?? DECISION_RECALL_TIMEOUT_MS;
    const groupBodies: string[] = [];

    const requestGroup = async (groupIndex: number): Promise<GroupRequestOutcome> => {
      const groupRows = groups[groupIndex];
      const body = groupBodies[groupIndex] ??= JSON.stringify(
        buildDecisionRecallBatchBody(endpoint.model, state, groupRows, settings.scoringContent),
      );
      const outcome = await runWithRequestTimeout<GroupRequestOutcome>(async (requestSignal) => {
        if (typeof fetchImpl !== 'function') throw new Error('当前环境不支持 fetch。');
        const response = await fetchImpl(endpoint.url, {
          method: 'POST',
          redirect: 'error',
          credentials: 'omit',
          headers: apiKey
            ? { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }
            : { 'Content-Type': 'application/json' },
          body,
          signal: requestSignal,
        }) as unknown as ResponseLike;
        if (!response.ok) {
          const reason = await readResponseErrorMessage(response, cleanError);
          const status = Number(response.status) || 0;
          return {
            error: `HTTP ${status}${reason ? `：${reason}` : ''}`,
            rateLimited: status === 429,
            retryable: !NON_RETRYABLE_STATUSES.has(status),
            fatal: FATAL_STATUSES.has(status),
          };
        }
        const payload = typeof response.json === 'function' ? await response.json() : {};
        return { scores: interpretDecisionRecallBatchResponse(payload, groupRows), retryable: true };
      }, timeoutMs, runSignal);
      if (runSignal.aborted) return { error: stopError || '决策召回已停止', retryable: false };
      if (outcome.ok) return outcome.value!;
      if (outcome.timedOut) return { error: '决策模型超时未响应', retryable: false };
      return { error: `请求失败：${cleanError(outcome.error)}`, retryable: true };
    };

    const scoreGroup = async (groupIndex: number): Promise<GroupOutcome> => {
      let lastError = '';
      for (let attempt = 0; attempt <= settings.maxRetries; attempt += 1) {
        if (outerAborted()) return { kind: 'aborted' };
        if (runSignal.aborted) return { kind: 'failed', error: stopError || '决策召回已停止' };
        const outcome = await requestGroup(groupIndex);
        if (outerAborted()) return { kind: 'aborted' };
        if (outcome.scores && outcome.scores.size > 0) return { kind: 'scored', scores: outcome.scores };
        if (runSignal.aborted) return { kind: 'failed', error: stopError || '决策召回已停止' };
        lastError = outcome.error || '决策模型没有给出任何打分';
        if (outcome.fatal) {
          stopWith(lastError);
          break;
        }
        if (outcome.retryable === false) break;
        if (attempt < settings.maxRetries) {
          await sleep(retryDelayMs(attempt, outcome.rateLimited === true), runSignal);
        }
      }
      return { kind: 'failed', error: lastError };
    };

    const units = groups.flatMap((_rows, groupIndex) => Array.from({ length: judgeRuns }, () => groupIndex));
    const outcomes: Array<GroupOutcome | undefined> = new Array(units.length);
    let nextUnit = 0;
    const worker = async (): Promise<void> => {
      while (nextUnit < units.length && !outerAborted() && !runSignal.aborted) {
        const unitIndex = nextUnit;
        nextUnit += 1;
        outcomes[unitIndex] = await scoreGroup(units[unitIndex]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(settings.concurrency, units.length) }, () => worker()));
    if (outerAborted() || outcomes.some((outcome) => outcome?.kind === 'aborted')) return { status: 'aborted' };

    const scored: DecisionRecallScoredCandidate[] = [];
    const errors: string[] = [];
    let failedBatchCount = 0;
    let failedRunCount = 0;
    let unscoredCount = 0;
    groups.forEach((groupRows, groupIndex) => {
      const scoredRuns: Array<Map<string, number>> = [];
      for (const outcome of outcomes.slice(groupIndex * judgeRuns, (groupIndex + 1) * judgeRuns)) {
        if (outcome?.kind === 'scored') scoredRuns.push(outcome.scores);
        else {
          failedRunCount += 1;
          if (outcome?.kind === 'failed') errors.push(outcome.error);
        }
      }
      if (scoredRuns.length === 0) {
        failedBatchCount += 1;
        unscoredCount += groupRows.length;
        return;
      }
      for (const row of groupRows) {
        const answered = scoredRuns
          .map((scores) => scores.get(row.rowKey))
          .filter((score): score is number => typeof score === 'number' && Number.isFinite(score));
        if (answered.length === 0) {
          unscoredCount += 1;
          continue;
        }
        const score = answered.length === 1
          ? answered[0]
          : answered.reduce((sum, value) => sum + value, 0) / answered.length;
        scored.push({ row, score });
      }
    });
    if (stopError && errors.length === 0 && failedRunCount > 0) errors.push(stopError);
    scored.sort((left, right) => (right.score - left.score) || (right.row.rowOrder - left.row.rowOrder));
    if (failedBatchCount > 0) {
      logWarn(`[决策召回] ${failedBatchCount}/${groups.length} 组打分失败，已跳过：${[...new Set(errors)].join('；')}`);
    } else if (failedRunCount > 0) {
      logWarn(`[决策召回] ${failedRunCount}/${units.length} 次判定失败，已按成功的几次取平均：${[...new Set(errors)].join('；')}`);
    }

    return {
      status: 'ok',
      ...base,
      failedRunCount,
      selected: selectRecallWithinTokenBudget(plan.fixed, scored, settings.recallCount, options.tokenBudget),
      scored,
      batchCount: groups.length,
      failedBatchCount,
      unscoredCount,
      missingKey: false,
      errors,
    };
  } finally {
    clearTimeout(totalTimer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

export interface DecisionRecallPlotTaskOutcome {
  kind: 'aborted' | 'done';
  rawResponse?: string;
  result?: DecisionRecallResult;
}

/** Runs recall for a plot task taken over by decision recall; never calls a model itself. */
export async function runDecisionRecallForPlotTask(
  task: PlotTaskRecallShape,
  options: DecisionRecallRunOptions,
  deps: DecisionRecallDeps = {},
): Promise<DecisionRecallPlotTaskOutcome> {
  const settings = normalizeDecisionRecallSettings(options.settings ?? {});
  const result = await runDecisionRecall({ ...options, settings }, deps);
  logDecisionRecallResult(result);
  if (result.status === 'aborted') return { kind: 'aborted' };
  const codes = result.status === 'ok' ? result.selected.map((row) => row.indexCode) : [];
  return {
    kind: 'done',
    rawResponse: buildDecisionRecallPlotTaskResponse(task, codes),
    result,
  };
}

export { normalizeDecisionRecallSettings };
