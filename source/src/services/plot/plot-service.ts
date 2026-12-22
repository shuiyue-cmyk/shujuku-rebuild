/**
 * Plot advancement (剧情推进) service: preset resolution, task scheduling,
 * prompt rendering, tag extraction/aggregation and final injection formatting.
 *
 * All host/AI access is behind small ports (`AiCompletionPort`) or prompt
 * context hooks so the service stays free of UI and host globals.
 */

import { createDefaultPlotPromptPresets } from '../../core/defaults/fill-prompt';
import { isDecisionRecallReplacingPlotTasks, normalizeDecisionRecallSettings } from '../../core/defaults/decision';
import type {
  AiCompletionRequest,
  AiCompletionResponse,
  ChatCompletionMessage,
  ChatMessageRole,
  PromptSegment,
} from '../../core/types/ai';
import type {
  AutoLoopConfig,
  DecisionRecallConfig,
  PlotExecutionResult,
  PlotPreset,
  PlotPresetBinding,
  PlotPresetBindingSource,
  PlotRulePair,
  PlotSkipReason,
  PlotTask,
  PlotTaskAgentControl,
  PlotTaskResult,
  PlotWorldbookConfig,
} from '../../core/types/plot';
import {
  BUILTIN_TIME_RECALL_PRESET_ID,
  DEFAULT_PLOT_PRESET_SENTINEL,
  DEFAULT_PLOT_TASK_ID,
} from '../../core/types/plot';
import {
  abortableDelay,
  createAbortError,
  getAbortReason,
  isAbortError,
  logWarn,
} from '../../core/utils';
import {
  buildDecisionRecallPlotTaskResponse,
  canPlotTaskUseDecisionRecall,
  describeDecisionRecallWarning,
  runDecisionRecallForPlotTask,
  splitTagNames,
} from './decision-recall';
import type {
  DecisionRecallDeps,
  DecisionRecallRunOptions,
  DecisionRecallSourcePort,
} from './decision-recall';

export const DEFAULT_PLOT_FINAL_DIRECTIVE = '[SYSTEM_DIRECTIVE: You are a storyteller. The following <plot> block is your absolute script for this turn. You MUST follow the <directive> within it to generate the story.]';
export const PLOT_RETRY_DELAY_MS = 5000;
export const PLOT_USER_INPUT_HEADER = '以下是用户的本轮输入：';
export const PLOT_USER_INPUT_OPEN = '<本轮用户输入>';
export const PLOT_USER_INPUT_CLOSE = '</本轮用户输入>';
const PLOT_USER_INPUT_UNWRAP_MAX = 10;

// ─── Ports & context ────────────────────────────────────────────────────────

export interface AiCompletionPort {
  complete(request: AiCompletionRequest): Promise<AiCompletionResponse | string>;
}

export interface PlotPromptRates {
  main: number;
  personal: number;
  erotic: number;
  cuckold: number;
}

export interface PlotPromptContext {
  userMessage: string;
  /** `$5` outline / summary index content. */
  outlineTableContent?: string;
  /** `$6` previous plot content. */
  lastPlotContent?: string;
  /** `$7` recent AI history context. */
  aiContextText?: string;
  /** `$U` user persona description. */
  userPersona?: string;
  /** `$C` character description. */
  characterCard?: string;
  /** `{zhaohui}` / zhaohui recall count. */
  recallCount?: number;
  /** `sulv1..4` replacement rates. */
  rates?: PlotPromptRates;
  /** `$1` worldbook content. */
  worldbookContent?: string;
  /** `$9` worldbook content excluding database-generated entries. */
  worldbookExcludedContent?: string;
  relayTagMap?: Map<string, string | string[]>;
  historyTagMap?: Map<string, string | string[]>;
  excludeTags?: string;
  excludeRules?: readonly PlotRulePair[];
  extractTags?: string;
  extractRules?: readonly PlotRulePair[];
  /** Optional pre-sliced context messages when `aiContextText` is not supplied. */
  contextMessages?: readonly { role: string; content: string }[];
  /** Resolves `{{表名}}` table-name worldbook tokens before other replacements. */
  resolveTableTokens?: (text: string) => Promise<string> | string;
  /** Optional EJS / template hook run before placeholder replacement. */
  renderEjs?: (text: string) => Promise<string> | string;
  /** Optional isolated random/calc/SQL/`<if>` hook run after tag replacement. */
  renderIsolated?: (text: string, variables: PlotTemplateVariables) => Promise<string> | string;
  /** Number of AI floors in the chat; ≤1 auto-allows empty recall tags. */
  aiReplyCount?: number;
  reportWarning?: (message: string) => void;
}

export interface PlotTemplateVariables {
  userMessage: string;
  lastPlotContent: string;
  outlineTableContent: string;
  recallCount: number;
  rates: PlotPromptRates;
}

export type PlotTagMap = Map<string, string | string[]>;

const DEFAULT_RATES: PlotPromptRates = { main: 1, personal: 1, erotic: 0, cuckold: 1 };

// ─── Small helpers ──────────────────────────────────────────────────────────

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizePositiveInt(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) && number >= 1 ? Math.floor(number) : fallback;
}

function normalizeNonNegativeInt(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}

function normalizeFiniteInt(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : fallback;
}

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function normalizeRulePairs(raw: unknown): PlotRulePair[] {
  if (!Array.isArray(raw)) return [];
  const rules: PlotRulePair[] = [];
  for (const item of raw) {
    const record = asRecord(item);
    const start = normalizeText(record.start);
    const end = normalizeText(record.end);
    if (start && end) rules.push({ start, end });
  }
  return rules;
}

function rulesFromTags(tags: string): PlotRulePair[] {
  return splitTagNames(tags).map((tag) => ({ start: `<${tag}>`, end: `</${tag}>` }));
}

function normalizeRules(rawRules: unknown, tags: string): PlotRulePair[] {
  const rules = normalizeRulePairs(rawRules);
  for (const tagRule of rulesFromTags(tags)) {
    if (!rules.some((rule) => rule.start.toLowerCase() === tagRule.start.toLowerCase()
      && rule.end.toLowerCase() === tagRule.end.toLowerCase())) {
      rules.push(tagRule);
    }
  }
  return rules;
}

// ─── Context tag filters ────────────────────────────────────────────────────

function extractLastMatchedBoundary(text: string, startBoundary: string, endBoundary: string): string | null {
  const start = String(startBoundary || '');
  const end = String(endBoundary || '');
  if (!text || !start || !end) return null;
  const lowerText = text.toLowerCase();
  const lowerEnd = end.toLowerCase();
  const endIdx = lowerText.lastIndexOf(lowerEnd);
  if (endIdx === -1) return null;
  const startIdx = lowerText.lastIndexOf(start.toLowerCase(), Math.max(0, endIdx - 1));
  if (startIdx === -1) return null;
  const rangeEnd = endIdx + end.length;
  if (rangeEnd <= startIdx) return null;
  return text.slice(startIdx, rangeEnd);
}

function collectBoundaryRanges(text: string, start: string, end: string): Array<[number, number]> {
  const lowerText = text.toLowerCase();
  const lowerStart = start.toLowerCase();
  const lowerEnd = end.toLowerCase();
  const ranges: Array<[number, number]> = [];
  let cursor = 0;
  while (cursor < lowerText.length) {
    const startIdx = lowerText.indexOf(lowerStart, cursor);
    if (startIdx === -1) break;
    const endIdx = lowerText.indexOf(lowerEnd, startIdx + lowerStart.length);
    if (endIdx === -1) break;
    const rangeEnd = endIdx + lowerEnd.length;
    if (rangeEnd <= startIdx) break;
    ranges.push([startIdx, rangeEnd]);
    cursor = rangeEnd;
  }
  return ranges;
}

function removeBoundaryRanges(text: string, ranges: Array<[number, number]>): string {
  if (ranges.length === 0) return text;
  const merged: Array<[number, number]> = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  let result = '';
  let cursor = 0;
  for (const [start, end] of merged) {
    result += text.slice(cursor, start);
    cursor = end;
  }
  return result + text.slice(cursor);
}

export interface ContextTagFilterOptions {
  extractTags?: string;
  extractRules?: readonly PlotRulePair[];
  excludeTags?: string;
  excludeRules?: readonly PlotRulePair[];
}

export function applyContextTagFilters(text: string, options: ContextTagFilterOptions = {}): string {
  let result = normalizeText(text);
  if (!result) return result;
  const extractRules = normalizeRules(options.extractRules, options.extractTags ?? '');
  if (extractRules.length > 0) {
    const parts: string[] = [];
    for (const rule of extractRules) {
      const matched = extractLastMatchedBoundary(result, rule.start, rule.end);
      if (matched !== null) parts.push(matched);
    }
    if (parts.length > 0) result = parts.join('\n\n');
  }
  const excludeRules = normalizeRules(options.excludeRules, options.excludeTags ?? '');
  if (excludeRules.length > 0) {
    for (const rule of excludeRules) {
      const ranges = collectBoundaryRanges(result, rule.start, rule.end);
      result = removeBoundaryRanges(result, ranges);
    }
    result = result.replace(/\n{3,}/g, '\n\n').trim();
  }
  return result;
}

/** Unwraps the plot user-input injection shell only when it fully wraps the input. */
export function unwrapPlotUserInputShell(value: unknown): string {
  let current = String(value ?? '');
  for (let iteration = 0; iteration < PLOT_USER_INPUT_UNWRAP_MAX; iteration += 1) {
    const head = current.trim();
    const shell = head.startsWith(PLOT_USER_INPUT_HEADER)
      ? head.slice(PLOT_USER_INPUT_HEADER.length).trimStart()
      : head;
    if (!shell.startsWith(PLOT_USER_INPUT_OPEN)) break;
    let depth = 0;
    let closingEnd = -1;
    for (const match of shell.matchAll(/<\/?本轮用户输入>/g)) {
      depth += match[0] === PLOT_USER_INPUT_OPEN ? 1 : -1;
      if (depth === 0) {
        closingEnd = (match.index ?? 0) + match[0].length;
        break;
      }
    }
    if (closingEnd !== shell.length) break;
    const inner = shell.slice(PLOT_USER_INPUT_OPEN.length, closingEnd - PLOT_USER_INPUT_CLOSE.length);
    if (!inner.trim()) break;
    current = inner;
  }
  return current;
}

// ─── XML tag utilities ──────────────────────────────────────────────────────

export function extractLastTagContent(text: string, rawTagName: string): string | null {
  if (!text || !rawTagName) return null;
  const tagName = String(rawTagName).trim();
  if (!tagName) return null;
  const lower = String(text).toLowerCase();
  const open = `<${tagName.toLowerCase()}>`;
  const close = `</${tagName.toLowerCase()}>`;
  const closeIdx = lower.lastIndexOf(close);
  if (closeIdx === -1) return null;
  const openIdx = lower.lastIndexOf(open, closeIdx);
  if (openIdx === -1) return null;
  return String(text).slice(openIdx + open.length, closeIdx);
}

export function extractAllTagContents(text: string, rawTagName: string): string[] {
  if (!text || !rawTagName) return [];
  const tagName = String(rawTagName).trim();
  if (!tagName) return [];
  const source = String(text);
  const lower = source.toLowerCase();
  const open = `<${tagName.toLowerCase()}>`;
  const close = `</${tagName.toLowerCase()}>`;
  const contents: string[] = [];
  let searchIndex = 0;
  while (searchIndex < lower.length) {
    const openIdx = lower.indexOf(open, searchIndex);
    if (openIdx === -1) break;
    const contentStart = openIdx + open.length;
    const closeIdx = lower.indexOf(close, contentStart);
    if (closeIdx === -1) break;
    contents.push(source.slice(contentStart, closeIdx));
    searchIndex = closeIdx + close.length;
  }
  return contents;
}

export function getPlotPlaceholderTagNames(text: string): string[] {
  const pattern = /\{\{(\w+)\}\}/g;
  const names: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(String(text || ''))) !== null) {
    const name = String(match[1] || '').trim();
    if (name) names.push(name);
  }
  return [...new Set(names)];
}

export function buildPlotTagMapFromText(text: string, requestedTagNames: string[] | null = null): PlotTagMap {
  const sourceText = String(text || '');
  const tagMap: PlotTagMap = new Map();
  if (!sourceText.trim()) return tagMap;
  if (Array.isArray(requestedTagNames) && requestedTagNames.length > 0) {
    const uniqueNames = [...new Set(requestedTagNames.map((name) => String(name || '').trim()).filter(Boolean))];
    for (const tagName of uniqueNames) {
      const contents = extractAllTagContents(sourceText, tagName);
      if (contents.length > 0) tagMap.set(tagName, contents);
    }
    return tagMap;
  }
  const tagPattern = /<(\w+)>([\s\S]*?)<\/\1>/g;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(sourceText)) !== null) {
    const tagName = String(match[1] || '').trim();
    if (!tagName) continue;
    const existing = tagMap.get(tagName);
    const list = Array.isArray(existing) ? existing : existing !== undefined ? [existing] : [];
    list.push(match[2] ?? '');
    tagMap.set(tagName, list);
  }
  return tagMap;
}

function hasMeaningfulTagContents(contents: unknown): boolean {
  if (Array.isArray(contents)) return contents.some((content) => String(content ?? '').trim() !== '');
  return String(contents ?? '').trim() !== '';
}

export function buildPlotTagBlock(tagName: string, contents: unknown): string {
  const normalizedTagName = String(tagName || '').trim();
  if (!normalizedTagName) return '';
  const list = (Array.isArray(contents) ? contents : [contents]).map((content) => String(content ?? ''));
  if (!list.length) return '';
  return `<${normalizedTagName}>${list.join('\n\n')}</${normalizedTagName}>`;
}

export function getPlotTagMapValue(
  tagMap: PlotTagMap,
  rawTagName: string,
): { found: boolean; value: string | string[] | undefined; actualTagName: string } {
  const normalizedTagName = String(rawTagName || '').trim();
  if (!(tagMap instanceof Map) || !normalizedTagName) {
    return { found: false, value: undefined, actualTagName: '' };
  }
  if (tagMap.has(normalizedTagName)) {
    return { found: true, value: tagMap.get(normalizedTagName), actualTagName: normalizedTagName };
  }
  const lowered = normalizedTagName.toLowerCase();
  for (const [candidateName, candidateValue] of tagMap.entries()) {
    if (String(candidateName || '').trim().toLowerCase() === lowered) {
      return { found: true, value: candidateValue, actualTagName: String(candidateName || '').trim() };
    }
  }
  return { found: false, value: undefined, actualTagName: '' };
}

function resolveTagValueWithFallback(primary: PlotTagMap, fallback: PlotTagMap, rawTagName: string) {
  const primaryValue = getPlotTagMapValue(primary, rawTagName);
  if (primaryValue.found && hasMeaningfulTagContents(primaryValue.value)) return primaryValue;
  return getPlotTagMapValue(fallback, rawTagName);
}

export function replacePlotTagPlaceholders(
  text: string,
  tagSourceMap: PlotTagMap,
  fallbackTagSourceMap: PlotTagMap = new Map(),
): string {
  const sourceText = String(text || '');
  if (!sourceText) return '';
  return sourceText.replace(/\{\{(\w+)\}\}/g, (placeholder, tagName: string) => {
    const resolved = resolveTagValueWithFallback(tagSourceMap, fallbackTagSourceMap, tagName);
    return buildPlotTagBlock(tagName, resolved.value);
  });
}

export function extractPlotTagsFromResponse(text: string, extractTags: string, extractInjectTags = '') {
  const injectTagNames = splitTagNames(extractInjectTags);
  const normalTagNames = splitTagNames(extractTags);
  const injectTagNameSet = new Set(injectTagNames.map((tag) => tag.toLowerCase()));
  const extractedTags: Record<string, string> = {};
  const injectedFragments: string[] = [];
  const injectOnlyTags: Record<string, string> = {};
  const injectOnlyFragments: string[] = [];
  const injectOnlyTagNames: string[] = [];

  for (const tagName of injectTagNames) {
    const content = extractLastTagContent(text, tagName);
    if (content !== null) {
      injectOnlyTags[tagName] = content;
      injectOnlyFragments.push(`<${tagName}>${content}</${tagName}>`);
      injectOnlyTagNames.push(tagName);
      extractedTags[tagName] = content;
      injectedFragments.push(`<${tagName}>${content}</${tagName}>`);
    }
  }
  for (const tagName of normalTagNames) {
    if (injectTagNameSet.has(tagName.toLowerCase())) continue;
    const content = extractLastTagContent(text, tagName);
    if (content !== null) {
      extractedTags[tagName] = content;
      injectedFragments.push(`<${tagName}>${content}</${tagName}>`);
    }
  }
  return {
    tagNames: [...injectTagNames, ...normalTagNames],
    extractedTags,
    injectedFragments,
    injectOnlyTags,
    injectOnlyFragments,
    injectOnlyTagNames,
  };
}

export function buildTaskWorldbookTriggerText(
  promptGroup: readonly unknown[],
  plotContent: string,
  relayTagMap?: PlotTagMap,
  fallbackTagMap?: PlotTagMap,
): string {
  const messages = Array.isArray(promptGroup) ? promptGroup : [];
  if (!messages.length) return '';
  const allTagNames: string[] = [];
  const seen = new Set<string>();
  for (const segment of messages) {
    const content = asRecord(segment).content;
    if (typeof content !== 'string') continue;
    for (const name of getPlotPlaceholderTagNames(content)) {
      if (seen.has(name)) continue;
      seen.add(name);
      allTagNames.push(name);
    }
  }
  if (!allTagNames.length) return '';
  const historyTagMap = fallbackTagMap instanceof Map
    ? fallbackTagMap
    : buildPlotTagMapFromText(String(plotContent || ''), allTagNames);
  const blocks: string[] = [];
  for (const tagName of allTagNames) {
    const resolved = resolveTagValueWithFallback(relayTagMap instanceof Map ? relayTagMap : new Map(), historyTagMap, tagName);
    if (!resolved.found || !hasMeaningfulTagContents(resolved.value)) continue;
    const block = buildPlotTagBlock(tagName, resolved.value);
    if (block) blocks.push(block);
  }
  return blocks.join('\n');
}

// ─── Prompt rendering ───────────────────────────────────────────────────────

function filterContextValue(text: string, context: PlotPromptContext): string {
  if (!text) return '';
  if (!context.excludeRules?.length && !context.excludeTags?.trim()
    && !context.extractRules?.length && !context.extractTags?.trim()) return text;
  return applyContextTagFilters(text, {
    extractTags: context.extractTags,
    extractRules: context.extractRules,
    excludeTags: context.excludeTags,
    excludeRules: context.excludeRules,
  });
}

function wrapWorldbookContext(content: string, context: PlotPromptContext): string {
  const filtered = filterContextValue(String(content ?? ''), context);
  return filtered ? `\n<worldbook_context>\n${filtered}\n</worldbook_context>\n` : '';
}

function resolveAiContextText(context: PlotPromptContext): string {
  if (typeof context.aiContextText === 'string' && context.aiContextText) return context.aiContextText;
  const messages = context.contextMessages ?? [];
  if (!messages.length) return '';
  const body = messages.map((message) => message.content).filter(Boolean).join('\n\n');
  return body ? `以下是前文的故事发展（AI输出），给你用作参考：\n ${body}` : '';
}

/** Performs `$1/$5/$6/$7/$8/$9/$U/$C`, `sulv*` and `{zhaohui}` replacements. */
export function performPlotReplacements(text: string, context: PlotPromptContext): string {
  if (!text) return '';
  let processed = text;
  processed = processed.replace(/(?<!\\)\$1/g, () => wrapWorldbookContext(context.worldbookContent ?? '', context));
  processed = processed.replace(/(?<!\\)\$9/g, () => wrapWorldbookContext(context.worldbookExcludedContent ?? '', context));

  const rates = context.rates ?? DEFAULT_RATES;
  const recallCount = context.recallCount ?? 25;
  const replacements: Record<string, string> = {
    sulv1: String(rates.main),
    sulv2: String(rates.personal),
    sulv3: String(rates.erotic),
    sulv4: String(rates.cuckold),
    zhaohui: String(recallCount),
    $5: filterContextValue(context.outlineTableContent ?? '', context),
    $6: filterContextValue(context.lastPlotContent ?? '', context),
    $7: filterContextValue(resolveAiContextText(context), context),
    $8: filterContextValue(unwrapPlotUserInputShell(context.userMessage ?? ''), context),
    $U: filterContextValue(context.userPersona ?? '', context),
    $C: filterContextValue(context.characterCard ?? '', context),
  };
  // `{zhaohui}` is the documented placeholder; bare `zhaohui` remains legacy-compatible.
  processed = processed.split('{zhaohui}').join(replacements.zhaohui);
  for (const key of Object.keys(replacements)) {
    if (key === 'zhaohui') {
      processed = processed.replace(/(?<!\\)zhaohui/g, () => replacements.zhaohui);
      continue;
    }
    const regex = new RegExp(`(?<!\\\\)${escapeRegExp(key)}`, 'g');
    processed = processed.replace(regex, () => replacements[key]);
  }
  return processed;
}

function buildTemplateVariables(context: PlotPromptContext): PlotTemplateVariables {
  return {
    userMessage: context.userMessage,
    lastPlotContent: context.lastPlotContent ?? '',
    outlineTableContent: context.outlineTableContent ?? '',
    recallCount: context.recallCount ?? 25,
    rates: context.rates ?? DEFAULT_RATES,
  };
}

async function renderPlaceholderStage(content: string, context: PlotPromptContext): Promise<string> {
  let text = content;
  if (typeof context.resolveTableTokens === 'function') {
    text = await context.resolveTableTokens(text);
  }
  if (typeof context.renderEjs === 'function') {
    text = await context.renderEjs(text);
  }
  text = performPlotReplacements(text, context);
  return text;
}

async function renderIsolatedStage(content: string, context: PlotPromptContext): Promise<string> {
  if (typeof context.renderIsolated !== 'function') return content;
  return context.renderIsolated(content, buildTemplateVariables(context));
}

/** Renders one prompt segment: table tokens → EJS → placeholders → `{{tag}}` → isolated templates. */
export async function renderPlotTaskPromptContent(
  content: string,
  context: PlotPromptContext,
): Promise<string> {
  let text = await renderPlaceholderStage(content, context);
  text = replacePlotTagPlaceholders(
    text,
    context.relayTagMap instanceof Map ? context.relayTagMap : new Map(),
    context.historyTagMap instanceof Map ? context.historyTagMap : new Map(),
  );
  text = await renderIsolatedStage(text, context);
  return text;
}

export function normalizePlotMessageRole(role: string | null | undefined): ChatMessageRole {
  const lower = String(role ?? '').trim().toLowerCase();
  if (lower === 'system' || lower === 'sys') return 'system';
  if (lower === 'assistant' || lower === 'ai' || lower === 'model' || lower === 'char') return 'assistant';
  if (lower === 'tool') return 'tool';
  return 'user';
}

export async function renderPlotTaskMessages(
  task: Pick<PlotTask, 'promptGroup'> | { promptGroup?: readonly unknown[] | null },
  context: PlotPromptContext,
): Promise<ChatCompletionMessage[]> {
  const promptGroup = Array.isArray(task?.promptGroup) ? task.promptGroup : [];
  const rendered: ChatCompletionMessage[] = [];
  for (const rawSegment of promptGroup) {
    const segment = asRecord(rawSegment);
    if (typeof segment.content !== 'string') continue;
    if (segment.enabled === false) continue;
    let content: string;
    try {
      content = await renderPlotTaskPromptContent(segment.content, context);
    } catch (error) {
      if (isAbortError(error)) throw error;
      context.reportWarning?.('提示词段处理未完成，保留已处理的文本并继续任务。');
      logWarn('[剧情推进] 提示词段处理异常，继续任务。', error);
      content = segment.content;
    }
    if (!content.trim()) continue;
    rendered.push({ role: normalizePlotMessageRole(segment.role as string), content });
  }
  return rendered;
}

export async function renderPlotFinalDirective(
  directive: string,
  context: PlotPromptContext,
): Promise<string> {
  const raw = String(directive || '').trim();
  if (!raw) return '';
  let text = await renderPlaceholderStage(raw, context);
  // Final directive keeps `{{tag}}` placeholders for aggregation-time replacement.
  text = await renderIsolatedStage(text, context);
  return text.trim();
}

// ─── Task / preset normalization ────────────────────────────────────────────

function normalizeAgentControl(raw: unknown): PlotTaskAgentControl {
  const record = asRecord(raw);
  const readIds = (value: unknown): string[] => (
    Array.isArray(value) ? value.map((entry) => String(entry ?? '').trim()).filter(Boolean) : []
  );
  const control: PlotTaskAgentControl = {
    enabled: record.enabled === true,
    selectable: record.selectable === true,
    defaultSelected: record.defaultSelected === true,
    allowSequential: record.allowSequential !== false,
    allowParallel: record.allowParallel === true,
    dependsOnTaskIds: readIds(record.dependsOnTaskIds),
    blocksTaskIds: readIds(record.blocksTaskIds),
  };
  const preferredStage = Number(record.preferredStage);
  if (record.preferredStage !== undefined && Number.isFinite(preferredStage)) control.preferredStage = Math.trunc(preferredStage);
  const preferredOrder = Number(record.preferredOrder);
  if (record.preferredOrder !== undefined && Number.isFinite(preferredOrder)) control.preferredOrder = Math.trunc(preferredOrder);
  return control;
}

export function normalizePromptSegments(raw: unknown, fallback: readonly PromptSegment[] = []): PromptSegment[] {
  if (!Array.isArray(raw)) return fallback.map((segment) => ({ ...segment }));
  const segments: PromptSegment[] = [];
  for (const item of raw) {
    const record = asRecord(item);
    const segment: PromptSegment = {
      role: normalizeText(record.role) || 'user',
      content: normalizeText(record.content),
      deletable: record.deletable !== false,
    };
    if (typeof record.mainSlot === 'string' && (record.mainSlot === 'A' || record.mainSlot === 'B' || record.mainSlot === '')) {
      segment.mainSlot = record.mainSlot;
    }
    if (record.isMain !== undefined) segment.isMain = record.isMain === true;
    if (record.isMain2 !== undefined) segment.isMain2 = record.isMain2 === true;
    if (record.pinned !== undefined) segment.pinned = record.pinned === true;
    if (record.enabled !== undefined) segment.enabled = record.enabled !== false;
    segments.push(segment);
  }
  return segments;
}

export function normalizePlotTask(raw: unknown, index = 0): PlotTask {
  const record = asRecord(raw);
  const task: PlotTask = {
    id: normalizeText(record.id).trim() || DEFAULT_PLOT_TASK_ID,
    name: normalizeText(record.name).trim() || '默认任务',
    enabled: record.enabled !== false,
    promptGroup: normalizePromptSegments(record.promptGroup, []),
    extractTags: normalizeText(record.extractTags),
    extractInjectTags: normalizeText(record.extractInjectTags),
    allowEmptyTags: record.allowEmptyTags === true,
    finalDirectiveTemplate: normalizeText(record.finalDirectiveTemplate),
    minLength: normalizeNonNegativeInt(record.minLength, 0),
    maxRetries: normalizePositiveInt(
      record.maxRetries ?? asRecord(record.loopSettings).maxRetries,
      3,
    ),
    mergeStrategy: normalizeText(record.mergeStrategy).trim() || 'append',
    stage: normalizePositiveInt(record.stage, 1),
    order: normalizeFiniteInt(record.order, index),
    description: normalizeText(record.description),
    triggerWhen: normalizeText(record.triggerWhen),
    agentControl: normalizeAgentControl(record.agentControl),
  };
  // Runtime-only legacy override field; preserved across normalization but never persisted.
  if (typeof record.taskApiPreset === 'string' && record.taskApiPreset.trim()) {
    (task as unknown as Record<string, unknown>).taskApiPreset = record.taskApiPreset.trim();
  }
  return task;
}

/** Normalizes legacy task fields and sorts by stage asc, then order asc. */
export function normalizePlotTasks(rawTasks: unknown): PlotTask[] {
  if (!Array.isArray(rawTasks)) return [];
  return rawTasks
    .map((task, index) => normalizePlotTask(task, index))
    .sort((left, right) => (left.stage - right.stage) || (left.order - right.order));
}

export function sortPlotTasksForRuntime(tasks: readonly PlotTask[]): PlotTask[] {
  return [...tasks]
    .map((task, index) => normalizePlotTask(task, index))
    .sort((left, right) => (left.stage - right.stage) || (left.order - right.order));
}

function normalizePlotWorldbookConfig(raw: unknown): PlotWorldbookConfig {
  const record = asRecord(raw);
  const enabledEntries: Record<string, number[]> = {};
  const rawEnabled = asRecord(record.enabledEntries);
  for (const [key, value] of Object.entries(rawEnabled)) {
    if (!Array.isArray(value)) continue;
    enabledEntries[key] = value.map((entry) => Number(entry)).filter((entry) => Number.isFinite(entry));
  }
  return {
    source: record.source === 'manual' ? 'manual' : 'character',
    manualSelection: Array.isArray(record.manualSelection)
      ? record.manualSelection.map((entry) => String(entry ?? '')).filter(Boolean)
      : [],
    enabledEntries,
  };
}

export interface PlotSettingsLike {
  enabled?: boolean;
  name?: string;
  plotTasks?: unknown;
  promptPresets?: unknown;
  prompts?: unknown;
  promptGroup?: unknown;
  finalSystemDirective?: string;
  extractTags?: string;
  extractInjectTags?: string;
  allowEmptyTags?: boolean;
  recallCount?: number;
  rateMain?: number;
  ratePersonal?: number;
  rateErotic?: number;
  rateCuckold?: number;
  contextTurnCount?: number;
  contextExtractTags?: string;
  contextExcludeTags?: string;
  contextExtractRules?: unknown;
  contextExcludeRules?: unknown;
  minLength?: number;
  plotWorldbookConfig?: unknown;
  plotApiPreset?: string;
  plotTaskApiPresetOverridesById?: Record<string, string>;
  lastUsedPresetName?: string;
  globalRevision?: number;
  loopSettings?: Partial<AutoLoopConfig>;
  plotPresetBindings?: Record<string, PlotPresetBinding>;
  [key: string]: unknown;
}

export interface PlotPresetFallback {
  promptGroup?: readonly unknown[];
  prompts?: readonly unknown[];
  finalSystemDirective?: string;
  mainPrompt?: string;
  systemPrompt?: string;
  extractTags?: string;
  extractInjectTags?: string;
  allowEmptyTags?: boolean;
  recallCount?: number;
  rateMain?: number;
  ratePersonal?: number;
  rateErotic?: number;
  rateCuckold?: number;
  contextTurnCount?: number;
  contextExtractRules?: readonly PlotRulePair[];
  contextExcludeRules?: readonly PlotRulePair[];
  minLength?: number;
  plotTasks?: readonly unknown[];
  plotWorldbookConfig?: PlotWorldbookConfig;
  loopSettings?: Partial<AutoLoopConfig>;
  globalRevision?: number;
  worldbookEnabled?: boolean;
  worldbookSource?: 'character' | 'manual';
  selectedWorldbooks?: string[];
  disabledWorldbookEntries?: string | string[];
}

function settingsToPresetFallback(settings: PlotSettingsLike | null | undefined): PlotPresetFallback {
  if (!settings) return {};
  const record = asRecord(settings);
  return {
    promptGroup: Array.isArray(settings.promptGroup) ? settings.promptGroup : undefined,
    prompts: Array.isArray(settings.prompts) ? settings.prompts : undefined,
    finalSystemDirective: normalizeText(settings.finalSystemDirective),
    mainPrompt: normalizeText(record.mainPrompt),
    systemPrompt: normalizeText(record.systemPrompt),
    extractTags: typeof settings.extractTags === 'string' ? settings.extractTags : undefined,
    extractInjectTags: typeof settings.extractInjectTags === 'string' ? settings.extractInjectTags : undefined,
    allowEmptyTags: typeof settings.allowEmptyTags === 'boolean' ? settings.allowEmptyTags : undefined,
    recallCount: typeof settings.recallCount === 'number' ? settings.recallCount : undefined,
    rateMain: typeof settings.rateMain === 'number' ? settings.rateMain : undefined,
    ratePersonal: typeof settings.ratePersonal === 'number' ? settings.ratePersonal : undefined,
    rateErotic: typeof settings.rateErotic === 'number' ? settings.rateErotic : undefined,
    rateCuckold: typeof settings.rateCuckold === 'number' ? settings.rateCuckold : undefined,
    contextTurnCount: typeof settings.contextTurnCount === 'number' ? settings.contextTurnCount : undefined,
    contextExtractRules: normalizeRules(settings.contextExtractRules, typeof settings.contextExtractTags === 'string' ? settings.contextExtractTags : ''),
    contextExcludeRules: normalizeRules(settings.contextExcludeRules, typeof settings.contextExcludeTags === 'string' ? settings.contextExcludeTags : ''),
    minLength: typeof settings.minLength === 'number' ? settings.minLength : undefined,
    plotTasks: Array.isArray(settings.plotTasks) ? settings.plotTasks : undefined,
    plotWorldbookConfig: settings.plotWorldbookConfig
      ? normalizePlotWorldbookConfig(settings.plotWorldbookConfig)
      : undefined,
    loopSettings: settings.loopSettings,
    globalRevision: typeof settings.globalRevision === 'number' ? settings.globalRevision : undefined,
  };
}

export function normalizePlotPreset(raw: unknown, fallback: PlotPresetFallback = {}): PlotPreset {
  const record = asRecord(raw);
  const fallbackPromptGroup = normalizePromptSegments(fallback.promptGroup ?? [], []);
  const rawPromptGroup = Array.isArray(record.promptGroup) ? record.promptGroup : undefined;
  const rawTasks = Array.isArray(record.plotTasks) ? record.plotTasks : fallback.plotTasks;
  const promptGroup = rawPromptGroup !== undefined
    ? normalizePromptSegments(rawPromptGroup, fallbackPromptGroup)
    : fallbackPromptGroup.length > 0
      ? fallbackPromptGroup
      : normalizePromptSegments(createDefaultPlotPromptPresets()[0]?.promptGroup ?? [], []);
  const preset: PlotPreset = {
    name: normalizeText(record.name).trim() || '时间召回',
    promptGroup,
    ...(Array.isArray(record.prompts) ? { prompts: record.prompts as PlotPreset['prompts'] } : {}),
    finalSystemDirective: typeof record.finalSystemDirective === 'string'
      ? record.finalSystemDirective
      : (fallback.finalSystemDirective ?? ''),
    ...(typeof record.mainPrompt === 'string'
      ? { mainPrompt: record.mainPrompt }
      : fallback.mainPrompt ? { mainPrompt: fallback.mainPrompt } : {}),
    ...(typeof record.systemPrompt === 'string'
      ? { systemPrompt: record.systemPrompt }
      : fallback.systemPrompt ? { systemPrompt: fallback.systemPrompt } : {}),
    extractTags: typeof record.extractTags === 'string'
      ? record.extractTags
      : (fallback.extractTags ?? 'recall'),
    ...(typeof record.extractInjectTags === 'string'
      ? { extractInjectTags: record.extractInjectTags }
      : fallback.extractInjectTags !== undefined ? { extractInjectTags: fallback.extractInjectTags } : {}),
    ...(typeof record.allowEmptyTags === 'boolean'
      ? { allowEmptyTags: record.allowEmptyTags }
      : fallback.allowEmptyTags !== undefined ? { allowEmptyTags: fallback.allowEmptyTags } : {}),
    ...(typeof record.recallCount === 'number'
      ? { recallCount: record.recallCount }
      : fallback.recallCount !== undefined ? { recallCount: fallback.recallCount } : {}),
    ...(typeof record.rateMain === 'number'
      ? { rateMain: record.rateMain }
      : fallback.rateMain !== undefined ? { rateMain: fallback.rateMain } : {}),
    ...(typeof record.ratePersonal === 'number'
      ? { ratePersonal: record.ratePersonal }
      : fallback.ratePersonal !== undefined ? { ratePersonal: fallback.ratePersonal } : {}),
    ...(typeof record.rateErotic === 'number'
      ? { rateErotic: record.rateErotic }
      : fallback.rateErotic !== undefined ? { rateErotic: fallback.rateErotic } : {}),
    ...(typeof record.rateCuckold === 'number'
      ? { rateCuckold: record.rateCuckold }
      : fallback.rateCuckold !== undefined ? { rateCuckold: fallback.rateCuckold } : {}),
    ...(typeof record.contextTurnCount === 'number'
      ? { contextTurnCount: record.contextTurnCount }
      : fallback.contextTurnCount !== undefined ? { contextTurnCount: fallback.contextTurnCount } : {}),
    contextExtractRules: Array.isArray(record.contextExtractRules) || typeof record.contextExtractTags === 'string'
      ? normalizeRules(
        record.contextExtractRules,
        typeof record.contextExtractTags === 'string' ? record.contextExtractTags : '',
      )
      : [...(fallback.contextExtractRules ?? [])],
    contextExcludeRules: Array.isArray(record.contextExcludeRules) || typeof record.contextExcludeTags === 'string'
      ? normalizeRules(
        record.contextExcludeRules,
        typeof record.contextExcludeTags === 'string' ? record.contextExcludeTags : '',
      )
      : [...(fallback.contextExcludeRules ?? [])],
    ...(typeof record.minLength === 'number'
      ? { minLength: record.minLength }
      : fallback.minLength !== undefined ? { minLength: fallback.minLength } : {}),
    plotTasks: normalizePlotTasks(rawTasks),
    ...(record.plotWorldbookConfig
      ? { plotWorldbookConfig: normalizePlotWorldbookConfig(record.plotWorldbookConfig) }
      : fallback.plotWorldbookConfig ? { plotWorldbookConfig: fallback.plotWorldbookConfig } : {}),
    ...(record.loopSettings && typeof record.loopSettings === 'object'
      ? { loopSettings: record.loopSettings as Partial<AutoLoopConfig> }
      : fallback.loopSettings ? { loopSettings: fallback.loopSettings } : {}),
    ...(record.worldbookEnabled !== undefined
      ? { worldbookEnabled: record.worldbookEnabled === true }
      : fallback.worldbookEnabled !== undefined ? { worldbookEnabled: fallback.worldbookEnabled } : {}),
    ...(record.worldbookSource === 'manual' || record.worldbookSource === 'character'
      ? { worldbookSource: record.worldbookSource }
      : fallback.worldbookSource ? { worldbookSource: fallback.worldbookSource } : {}),
    ...(Array.isArray(record.selectedWorldbooks)
      ? { selectedWorldbooks: record.selectedWorldbooks.map(String) }
      : fallback.selectedWorldbooks ? { selectedWorldbooks: fallback.selectedWorldbooks } : {}),
    ...(record.disabledWorldbookEntries !== undefined
      ? { disabledWorldbookEntries: record.disabledWorldbookEntries as string | string[] }
      : fallback.disabledWorldbookEntries !== undefined
        ? { disabledWorldbookEntries: fallback.disabledWorldbookEntries } : {}),
    ...(typeof record.globalRevision === 'number'
      ? { globalRevision: record.globalRevision }
      : fallback.globalRevision !== undefined ? { globalRevision: fallback.globalRevision } : {}),
    ...(typeof record._acuBuiltinPresetId === 'string'
      ? { _acuBuiltinPresetId: record._acuBuiltinPresetId }
      : {}),
    ...(typeof record._acuBuiltinPresetVersion === 'string'
      ? { _acuBuiltinPresetVersion: record._acuBuiltinPresetVersion }
      : {}),
  };
  return preset;
}

function builtinPresetFallback(): PlotPresetFallback {
  const builtin = asRecord(createDefaultPlotPromptPresets()[0]);
  return {
    promptGroup: Array.isArray(builtin.promptGroup) ? builtin.promptGroup : [],
    prompts: Array.isArray(builtin.prompts) ? builtin.prompts : [],
    finalSystemDirective: normalizeText(builtin.finalSystemDirective),
    extractTags: normalizeText(builtin.extractTags) || 'recall',
    extractInjectTags: normalizeText(builtin.extractInjectTags),
    recallCount: typeof builtin.recallCount === 'number' ? builtin.recallCount : 25,
    rateMain: typeof builtin.rateMain === 'number' ? builtin.rateMain : 1,
    ratePersonal: typeof builtin.ratePersonal === 'number' ? builtin.ratePersonal : 1,
    rateErotic: typeof builtin.rateErotic === 'number' ? builtin.rateErotic : 0,
    rateCuckold: typeof builtin.rateCuckold === 'number' ? builtin.rateCuckold : 1,
    contextTurnCount: typeof builtin.contextTurnCount === 'number' ? builtin.contextTurnCount : 3,
    contextExtractRules: normalizeRules(builtin.contextExtractRules, typeof builtin.contextExtractTags === 'string' ? builtin.contextExtractTags : ''),
    contextExcludeRules: normalizeRules(builtin.contextExcludeRules, typeof builtin.contextExcludeTags === 'string' ? builtin.contextExcludeTags : ''),
    minLength: typeof builtin.minLength === 'number' ? builtin.minLength : 0,
    plotTasks: Array.isArray(builtin.plotTasks) ? builtin.plotTasks : [],
  };
}

/** Built-in Time Recall preset (时间召回), normalized. */
export function getBuiltinPlotPreset(): PlotPreset {
  const raw = createDefaultPlotPromptPresets()[0];
  return normalizePlotPreset(raw, builtinPresetFallback());
}

/** Lists stored presets, guaranteeing the built-in Time Recall preset exists. */
export function listPresets(plotSettings: PlotSettingsLike | null | undefined): PlotPreset[] {
  const fallback = settingsToPresetFallback(plotSettings);
  const storedRaw = Array.isArray(plotSettings?.promptPresets) ? plotSettings!.promptPresets as unknown[] : [];
  const presets = storedRaw.map((raw) => normalizePlotPreset(raw, fallback));
  const hasBuiltin = presets.some((preset) => preset._acuBuiltinPresetId === BUILTIN_TIME_RECALL_PRESET_ID);
  if (hasBuiltin) return presets;
  const builtin = getBuiltinPlotPreset();
  const withoutConflict = presets.filter((preset) => preset.name !== builtin.name);
  return [builtin, ...withoutConflict];
}

export interface ResolveActivePresetOptions {
  plotSettings?: PlotSettingsLike | null;
  chatId?: string;
  bindings?: Record<string, PlotPresetBinding> | null;
  presetNameOverride?: string | null;
  source?: PlotPresetBindingSource;
}

export interface ActivePlotPreset {
  preset: PlotPreset;
  presetName: string;
  isBuiltin: boolean;
  binding?: PlotPresetBinding;
  origin: 'override' | 'binding' | 'sentinel' | 'last_used' | 'builtin';
  usedDefaultSentinel: boolean;
}

function findPresetByName(presets: readonly PlotPreset[], name: string): PlotPreset | null {
  const trimmed = String(name ?? '').trim();
  if (!trimmed) return null;
  const exact = presets.find((preset) => preset.name === trimmed);
  if (exact) return exact;
  const lowered = trimmed.toLowerCase();
  return presets.find((preset) => preset.name.trim().toLowerCase() === lowered) ?? null;
}

function buildResolved(preset: PlotPreset, extra: Omit<ActivePlotPreset, 'preset' | 'presetName' | 'isBuiltin'>): ActivePlotPreset {
  return {
    preset,
    presetName: preset.name,
    isBuiltin: preset._acuBuiltinPresetId === BUILTIN_TIME_RECALL_PRESET_ID,
    ...extra,
  };
}

/**
 * Resolves the active preset: explicit override → per-chat binding → last used
 * → built-in Time Recall. The `__ACU_DEFAULT_PRESET__` sentinel resolves to the
 * built-in preset and is flagged via `usedDefaultSentinel`.
 */
export function resolveActivePreset(options: ResolveActivePresetOptions = {}): ActivePlotPreset {
  const settings = options.plotSettings ?? null;
  const presets = listPresets(settings);
  const builtin = presets.find((preset) => preset._acuBuiltinPresetId === BUILTIN_TIME_RECALL_PRESET_ID)
    ?? getBuiltinPlotPreset();
  const bindings = options.bindings ?? settings?.plotPresetBindings ?? {};
  const chatId = options.chatId ?? '';
  const binding = chatId ? bindings[chatId] : undefined;

  const resolveSentinelOrName = (
    rawName: string,
    origin: ActivePlotPreset['origin'],
    explicitBinding?: PlotPresetBinding,
  ): ActivePlotPreset | null => {
    const name = rawName.trim();
    if (!name) return null;
    if (name === DEFAULT_PLOT_PRESET_SENTINEL) {
      return buildResolved(builtin, {
        origin: origin === 'override' ? 'sentinel' : origin,
        usedDefaultSentinel: true,
        ...(explicitBinding ? { binding: explicitBinding } : {}),
      });
    }
    const found = findPresetByName(presets, name);
    return buildResolved(found ?? builtin, {
      origin,
      usedDefaultSentinel: false,
      ...(explicitBinding ? { binding: explicitBinding } : {}),
    });
  };

  const overrideName = String(options.presetNameOverride ?? '').trim();
  if (overrideName) {
    const resolved = resolveSentinelOrName(overrideName, 'override');
    if (resolved) return resolved;
  }
  if (binding && typeof binding.presetName === 'string' && binding.presetName.trim()) {
    const resolved = resolveSentinelOrName(binding.presetName, 'binding', binding);
    if (resolved) return resolved;
  }
  const lastUsed = String(settings?.lastUsedPresetName ?? '').trim();
  if (lastUsed) {
    if (lastUsed === DEFAULT_PLOT_PRESET_SENTINEL) {
      return buildResolved(builtin, { origin: 'sentinel', usedDefaultSentinel: true });
    }
    const found = findPresetByName(presets, lastUsed);
    if (found) return buildResolved(found, { origin: 'last_used', usedDefaultSentinel: false });
  }
  return buildResolved(builtin, { origin: 'builtin', usedDefaultSentinel: false });
}

// ─── Task API preset resolution ─────────────────────────────────────────────

export interface TaskApiPresetResolutionOptions {
  overrides?: Record<string, string> | null;
  globalPreset?: string;
  stagePreset?: string;
}

/**
 * Task API preset precedence: task-level override map > task legacy
 * `taskApiPreset` field > stage-effective preset > global plot API preset.
 */
export function resolvePlotTaskApiPreset(
  task: Partial<PlotTask> | null | undefined,
  options: TaskApiPresetResolutionOptions = {},
): string {
  const record = asRecord(task);
  const taskId = normalizeText(record.id).trim();
  const mapped = taskId ? String(options.overrides?.[taskId] ?? '').trim() : '';
  const legacy = normalizeText(record.taskApiPreset).trim();
  const explicit = mapped || legacy;
  return explicit || String(options.stagePreset ?? '').trim() || String(options.globalPreset ?? '').trim() || '';
}

// ─── Aggregation & final injection ──────────────────────────────────────────

export function sortPlotTaskResults(results: readonly PlotTaskResult[]): PlotTaskResult[] {
  return (Array.isArray(results) ? [...results] : [])
    .filter(Boolean)
    .sort((left, right) =>
      (normalizePositiveInt(left?.stage, 1) - normalizePositiveInt(right?.stage, 1))
      || ((left?.order ?? 0) - (right?.order ?? 0)));
}

export function aggregatePlotTaskTags(taskResults: readonly PlotTaskResult[]): {
  aggregated: Map<string, string[]>;
  injectOnlyTagNames: Set<string>;
} {
  const aggregated = new Map<string, string[]>();
  const injectOnlyTagNames = new Set<string>();
  for (const result of sortPlotTaskResults(taskResults)) {
    if (!result?.success || !result.extractedTags || typeof result.extractedTags !== 'object') continue;
    for (const [tagName, content] of Object.entries(result.extractedTags)) {
      const list = aggregated.get(tagName) ?? [];
      list.push(String(content ?? ''));
      aggregated.set(tagName, list);
    }
    if (Array.isArray(result.injectOnlyTagNames)) {
      for (const name of result.injectOnlyTagNames) injectOnlyTagNames.add(name);
    }
  }
  return { aggregated, injectOnlyTagNames };
}

export function buildAggregatedPlotTagBlocks(aggregatedTags: Map<string, unknown>): string {
  if (!(aggregatedTags instanceof Map) || aggregatedTags.size === 0) return '';
  const blocks: string[] = [];
  aggregatedTags.forEach((contents, tagName) => {
    const block = buildPlotTagBlock(tagName, contents);
    if (block) blocks.push(block);
  });
  return blocks.join('\n\n');
}

export function buildPlotRawFallbackText(taskResults: readonly PlotTaskResult[]): string {
  const successful = sortPlotTaskResults(taskResults)
    .filter((result) => result?.success && typeof result.rawResponse === 'string' && result.rawResponse.trim());
  if (successful.length === 0) return '';
  if (successful.length === 1) return successful[0].rawResponse.trim();
  return successful
    .map((result) => `【剧情任务：${result.taskName || result.taskId || '未命名任务'}】\n${result.rawResponse.trim()}`)
    .join('\n\n');
}

export function buildPlotSaveContentFromTaskResults(taskResults: readonly PlotTaskResult[]): string {
  return buildPlotRawFallbackText(taskResults);
}

/**
 * Builds the final injected user text from the directive and aggregated tags.
 * `{{tag}}` placeholders are replaced; unused non-inject-only tags are
 * appended; inject-only tags are never appended. Without tags, raw successful
 * task responses act as fallback.
 */
export function buildFinalPlotInjectionMessage(
  finalSystemDirectiveContent: string,
  taskResults: readonly PlotTaskResult[],
  aggregatedTags: Map<string, string | string[]>,
  injectOnlyTagNames: ReadonlySet<string> = new Set(),
): string {
  const baseDirective = String(finalSystemDirectiveContent || '').trim() || DEFAULT_PLOT_FINAL_DIRECTIVE;
  const rawFallbackText = buildPlotRawFallbackText(taskResults);
  const placeholderNames = getPlotPlaceholderTagNames(baseDirective);
  const injectOnlyLower = new Set([...injectOnlyTagNames].map((name) => String(name || '').toLowerCase()));
  const joinContents = (contents: unknown): string => (
    (Array.isArray(contents) ? contents : [contents]).map((content) => String(content ?? '')).join('\n\n')
  );

  if (aggregatedTags instanceof Map && aggregatedTags.size > 0) {
    if (placeholderNames.length > 0) {
      const matchedTags = new Set<string>();
      const placeholderPattern = /\{\{(\w+)\}\}/g;
      const finalDirectiveWithTags = baseDirective.replace(placeholderPattern, (placeholder, tagName: string) => {
        const resolved = getPlotTagMapValue(aggregatedTags, tagName);
        matchedTags.add(String(tagName || '').toLowerCase());
        if (resolved.found) matchedTags.add(String(resolved.actualTagName || '').toLowerCase());
        if (hasMeaningfulTagContents(resolved.value)) {
          return `<${tagName}>${joinContents(resolved.value)}</${tagName}>`;
        }
        return '';
      });
      const unusedTagBlocks: string[] = [];
      aggregatedTags.forEach((contents, tagName) => {
        const lowered = String(tagName || '').toLowerCase();
        if (matchedTags.has(lowered)) return;
        if (injectOnlyLower.has(lowered)) return;
        if (!hasMeaningfulTagContents(contents)) return;
        unusedTagBlocks.push(`<${tagName}>${joinContents(contents)}</${tagName}>`);
      });
      return [finalDirectiveWithTags.trim(), unusedTagBlocks.join('\n\n').trim()]
        .filter(Boolean)
        .join('\n');
    }
    const filtered = new Map<string, string | string[]>();
    aggregatedTags.forEach((contents, tagName) => {
      if (injectOnlyLower.has(String(tagName || '').toLowerCase())) return;
      if (!hasMeaningfulTagContents(contents)) return;
      filtered.set(tagName, contents);
    });
    const aggregatedTagBlocks = buildAggregatedPlotTagBlocks(filtered);
    return [baseDirective, aggregatedTagBlocks].filter(Boolean).join('\n');
  }
  if (placeholderNames.length > 0) {
    const finalDirectiveWithoutTags = baseDirective.replace(/\{\{(\w+)\}\}/g, '');
    return [finalDirectiveWithoutTags.trim(), rawFallbackText].filter(Boolean).join('\n');
  }
  return [baseDirective, rawFallbackText].filter(Boolean).join('\n');
}

// ─── Plot round persistence helpers ─────────────────────────────────────────

export interface PlotMessagePatch {
  qrf_plot: string;
  qrf_plot_preset: string;
  qrf_plot_tasks: Record<string, string>;
  _qrf_plot_round_id: string;
}

export function createPlotRoundId(now: number = Date.now()): string {
  return `${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Builds the persisted `qrf_plot*` message patch from successful task results. */
export function buildPlotSavePatch(
  taskResults: readonly PlotTaskResult[],
  presetName: string,
  roundId: string,
): PlotMessagePatch {
  const successful = sortPlotTaskResults(taskResults)
    .filter((result) => result?.success && typeof result.rawResponse === 'string');
  const qrfPlotTasks: Record<string, string> = {};
  for (const result of successful) {
    if (result.taskId) qrfPlotTasks[result.taskId] = result.rawResponse;
  }
  return {
    qrf_plot: buildPlotSaveContentFromTaskResults(successful),
    qrf_plot_preset: presetName,
    qrf_plot_tasks: qrfPlotTasks,
    _qrf_plot_round_id: roundId,
  };
}

// ─── Execution ──────────────────────────────────────────────────────────────

export interface PlotExecutionOutcome extends PlotExecutionResult {
  presetName?: string;
  saveContent?: string;
  savePatch?: PlotMessagePatch;
  roundId?: string;
}

export interface ExecutePlotTasksOptions {
  plotSettings?: PlotSettingsLike | null;
  preset?: PlotPreset | null;
  chatId?: string;
  bindings?: Record<string, PlotPresetBinding> | null;
  presetNameOverride?: string | null;
  userInput: string;
  context?: Partial<PlotPromptContext> | null;
  hasExistingUserMessage?: boolean;
  isCurrent?: () => boolean;
  signal?: AbortSignal | null;
  ai?: AiCompletionPort | null;
  apiPresetOverrides?: Record<string, string> | null;
  retryDelayMs?: number;
  decisionRecallSettings?: Partial<DecisionRecallConfig> | null;
  decisionRecallDeps?: DecisionRecallDeps;
  decisionRecallSource?: DecisionRecallSourcePort;
  decisionRecallOptions?: Partial<DecisionRecallRunOptions> | null;
  reportWarning?: (message: string) => void;
}

interface PlotScopeError extends Error {
  __plotScopeChanged: true;
}

function createScopeError(): PlotScopeError {
  const error = new Error('剧情规划作用域已变化，已放弃本轮写回。') as PlotScopeError;
  error.__plotScopeChanged = true;
  return error;
}

function isScopeError(error: unknown): error is PlotScopeError {
  return !!error && (error as { __plotScopeChanged?: unknown }).__plotScopeChanged === true;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message ? message : String(error ?? '未知错误');
}

async function completionText(
  ai: AiCompletionPort | null | undefined,
  request: AiCompletionRequest,
): Promise<string> {
  if (!ai) throw new Error('未配置 AI 调用端口。');
  const response = await ai.complete(request);
  if (typeof response === 'string') return response;
  return typeof response?.text === 'string' ? response.text : '';
}

function resolvePresetForExecution(options: ExecutePlotTasksOptions): PlotPreset {
  const fallback = settingsToPresetFallback(options.plotSettings);
  if (options.preset) return normalizePlotPreset(options.preset, fallback);
  return resolveActivePreset({
    plotSettings: options.plotSettings,
    chatId: options.chatId,
    bindings: options.bindings,
    presetNameOverride: options.presetNameOverride,
  }).preset;
}

function groupTasksByStage(tasks: readonly PlotTask[]): Array<{ stage: number; tasks: PlotTask[] }> {
  const groups = new Map<number, PlotTask[]>();
  for (const task of tasks) {
    const stage = normalizePositiveInt(task.stage, 1);
    const list = groups.get(stage) ?? [];
    list.push(task);
    groups.set(stage, list);
  }
  return [...groups.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([stage, list]) => ({ stage, tasks: list }));
}

/**
 * Executes enabled plot tasks: stage-serial, task-parallel, with per-attempt
 * retries, tag validation, decision-recall task replacement and final
 * injection formatting. Any task failure fails its stage and stops later stages.
 */
export async function executePlotTasks(options: ExecutePlotTasksOptions): Promise<PlotExecutionOutcome> {
  const signal = options.signal ?? null;
  const reportWarning = (message: string): void => {
    try {
      options.reportWarning?.(message);
    } catch {
      // Warning delivery must not break plot execution.
    }
  };
  const checkActive = (): void => {
    if (signal?.aborted) throw getAbortReason(signal);
    if (options.isCurrent && options.isCurrent() === false) throw createScopeError();
  };
  const outcomeFromAbort = (error: unknown): PlotExecutionOutcome => ({
    success: false,
    finalMessage: null,
    aborted: true,
    manual: !isAbortError(error) || (options.isCurrent ? options.isCurrent() !== false : true),
    restoreText: options.userInput,
    errorMessage: errorMessageOf(error),
  });
  const outcomeFromScopeChange = (): PlotExecutionOutcome => ({
    success: false,
    finalMessage: null,
    errorType: 'scope_changed',
    scopeChanged: true,
    errorMessage: '剧情规划作用域已变化，已放弃本轮写回。',
  });

  try {
    const settingsRecord = asRecord(options.plotSettings);
    if (options.plotSettings && options.plotSettings.enabled === false) {
      return { success: false, finalMessage: null, skipped: true, reason: 'disabled', enabledTaskCount: 0 };
    }
    const preset = resolvePresetForExecution(options);
    const rawTasks = preset.plotTasks;
    const enabledTasks = sortPlotTasksForRuntime(rawTasks).filter((task) => task.enabled !== false);
    if (enabledTasks.length === 0) {
      return {
        success: false,
        finalMessage: null,
        skipped: true,
        reason: 'no_tasks',
        enabledTaskCount: 0,
        presetName: preset.name,
      };
    }

    const contextInput = options.context ?? {};
    const settingsRates: PlotPromptRates = {
      main: preset.rateMain ?? (typeof settingsRecord.rateMain === 'number' ? settingsRecord.rateMain as number : DEFAULT_RATES.main),
      personal: preset.ratePersonal ?? (typeof settingsRecord.ratePersonal === 'number' ? settingsRecord.ratePersonal as number : DEFAULT_RATES.personal),
      erotic: preset.rateErotic ?? (typeof settingsRecord.rateErotic === 'number' ? settingsRecord.rateErotic as number : DEFAULT_RATES.erotic),
      cuckold: preset.rateCuckold ?? (typeof settingsRecord.rateCuckold === 'number' ? settingsRecord.rateCuckold as number : DEFAULT_RATES.cuckold),
    };
    const excludeRules = contextInput.excludeRules
      ?? (typeof settingsRecord.contextExcludeRules !== 'undefined'
        ? normalizeRulePairs(settingsRecord.contextExcludeRules) : []);
    const excludeTags = contextInput.excludeTags
      ?? normalizeText(settingsRecord.contextExcludeTags);
    const extractRules = contextInput.extractRules
      ?? (typeof settingsRecord.contextExtractRules !== 'undefined'
        ? normalizeRulePairs(settingsRecord.contextExtractRules) : []);
    const extractTags = contextInput.extractTags
      ?? normalizeText(settingsRecord.contextExtractTags);

    const baseContext: PlotPromptContext = {
      ...contextInput,
      userMessage: options.userInput,
      lastPlotContent: contextInput.lastPlotContent ?? '',
      outlineTableContent: contextInput.outlineTableContent ?? '',
      aiContextText: contextInput.aiContextText ?? '',
      userPersona: contextInput.userPersona ?? '',
      characterCard: contextInput.characterCard ?? '',
      recallCount: contextInput.recallCount
        ?? preset.recallCount
        ?? (typeof settingsRecord.recallCount === 'number' ? settingsRecord.recallCount as number : 25),
      rates: contextInput.rates ?? settingsRates,
      worldbookContent: contextInput.worldbookContent ?? '',
      worldbookExcludedContent: contextInput.worldbookExcludedContent ?? '',
      relayTagMap: new Map(contextInput.relayTagMap ?? []),
      historyTagMap: contextInput.historyTagMap
        ? new Map(contextInput.historyTagMap)
        : buildPlotTagMapFromText(contextInput.lastPlotContent ?? '', null),
      excludeTags,
      excludeRules,
      extractTags,
      extractRules,
      aiReplyCount: contextInput.aiReplyCount,
      reportWarning: contextInput.reportWarning ?? reportWarning,
    };

    const renderContext = async (extra: Partial<PlotPromptContext>): Promise<PlotPromptContext> => ({
      ...baseContext,
      ...extra,
      rates: baseContext.rates,
    });

    const finalDirectiveSource = preset.finalSystemDirective
      || normalizeText(settingsRecord.finalSystemDirective);
    let renderedFinalDirective = '';
    try {
      renderedFinalDirective = await renderPlotFinalDirective(finalDirectiveSource, baseContext);
    } catch (error) {
      if (isAbortError(error)) throw error;
      reportWarning('最终系统指令处理失败，使用已处理的文本继续。');
      logWarn('[剧情推进] 最终系统指令渲染失败:', error);
      renderedFinalDirective = finalDirectiveSource;
    }
    checkActive();

    const recallRaw = options.decisionRecallSettings ?? null;
    const recallReplacing = isDecisionRecallReplacingPlotTasks(recallRaw);
    const recallSettings = recallReplacing ? normalizeDecisionRecallSettings(recallRaw) : null;
    const recallEngineLabel = recallSettings?.engine === 'local' ? '本地召回' : '决策召回';

    const apiOverrides = options.apiPresetOverrides
      ?? settingsRecord.plotTaskApiPresetOverridesById as Record<string, string> | undefined
      ?? {};
    const presetRecord = asRecord(options.preset);
    const globalApiPreset = String(
      presetRecord.plotApiPreset ?? settingsRecord.plotApiPreset ?? '',
    ).trim();

    const successfulResults: PlotTaskResult[] = [];
    const failedResults: PlotTaskResult[] = [];
    let aggregatedTags = new Map<string, string[]>();
    let aggregatedInjectOnly = new Set<string>();

    const executeTask = async (
      task: PlotTask,
      stage: number,
      stageExplicitPreset: string,
      stageRelayTagMap: Map<string, string | string[]>,
    ): Promise<PlotTaskResult> => {
      const taskLabel = task.name || task.id || '未命名任务';
      const taskStage = normalizePositiveInt(task.stage, 1);
      const taskOrder = task.order ?? 0;
      const baseResult = {
        taskId: task.id,
        taskName: taskLabel,
        stage: taskStage,
        order: taskOrder,
      };

      if (recallReplacing && recallSettings && canPlotTaskUseDecisionRecall(task)) {
        checkActive();
        let rawResponse: string;
        try {
          const recallOptions: DecisionRecallRunOptions = {
            ...(options.decisionRecallOptions ?? {}),
            userInput: baseContext.userMessage,
            settings: recallSettings,
            signal,
            ...(options.decisionRecallSource && !options.decisionRecallOptions?.source
              ? { source: options.decisionRecallSource }
              : {}),
          };
          const outcome = await runDecisionRecallForPlotTask(task, recallOptions, options.decisionRecallDeps ?? {});
          if (outcome.kind === 'aborted') throw createAbortError();
          checkActive();
          const warning = outcome.result ? describeDecisionRecallWarning(outcome.result) : '';
          if (warning) reportWarning(warning);
          rawResponse = outcome.rawResponse ?? '';
        } catch (error) {
          if (isAbortError(error) || signal?.aborted) throw error;
          if (isScopeError(error)) throw error;
          checkActive();
          const message = errorMessageOf(error);
          logWarn(`[剧情推进] [阶段:${taskStage}] [任务:${taskLabel}] ${recallEngineLabel}出错，本任务不带纪要：${message}`);
          reportWarning(`${recallEngineLabel}出错，本轮不带召回的纪要：${message}`);
          rawResponse = buildDecisionRecallPlotTaskResponse(task, []);
        }
        const tagResult = extractPlotTagsFromResponse(rawResponse, task.extractTags, task.extractInjectTags);
        return {
          ...baseResult,
          success: true,
          rawResponse,
          extractedTags: tagResult.extractedTags,
          injectedFragments: tagResult.injectedFragments,
          injectOnlyTags: tagResult.injectOnlyTags as unknown as string[],
          injectOnlyFragments: tagResult.injectOnlyFragments,
          injectOnlyTagNames: tagResult.injectOnlyTagNames,
          error: null,
        };
      }

      const maxRetries = normalizePositiveInt(
        task.maxRetries,
        normalizePositiveInt(settingsRecord.loopSettings && asRecord(settingsRecord.loopSettings).maxRetries, 3),
      );
      const minLength = normalizeNonNegativeInt(task.minLength, 0);
      const effectiveApiPreset = resolvePlotTaskApiPreset(task, {
        overrides: apiOverrides,
        globalPreset: globalApiPreset,
        stagePreset: stageExplicitPreset,
      });
      const taskContext = await renderContext({ relayTagMap: stageRelayTagMap });
      checkActive();
      const messages = await renderPlotTaskMessages(task, taskContext);
      checkActive();
      if (!messages.length) {
        return {
          ...baseResult,
          success: false,
          rawResponse: '',
          extractedTags: {},
          injectedFragments: [],
          error: '任务未生成任何有效提示词消息。',
        };
      }

      const requiredTagNames = [
        ...splitTagNames(task.extractTags),
        ...splitTagNames(task.extractInjectTags),
      ];
      const requiresTags = requiredTagNames.length > 0;
      const allowEmptyTags = task.allowEmptyTags === true;
      const allowEmptyRecallByFloorCount = typeof baseContext.aiReplyCount === 'number' && baseContext.aiReplyCount <= 1;
      const retryDelayMs = options.retryDelayMs ?? PLOT_RETRY_DELAY_MS;

      let rawResponse = '';
      let lastErrorMessage = '';
      let apiErrorSeen = false;
      let lastExtracted: ReturnType<typeof extractPlotTagsFromResponse> | null = null;

      for (let attemptIndex = 0; attemptIndex < maxRetries; attemptIndex += 1) {
        checkActive();
        let tempMessage: string | null = null;
        let apiError: unknown = null;
        try {
          tempMessage = await completionText(options.ai, {
            messages,
            ...(effectiveApiPreset ? { presetName: effectiveApiPreset } : {}),
            namespace: 'plot',
            subScope: `stage:${taskStage}:task:${task.id || taskLabel || taskOrder}`,
            signal,
          });
        } catch (error) {
          if (signal?.aborted || isAbortError(error)) throw error;
          if (isScopeError(error)) throw error;
          apiError = error;
          apiErrorSeen = true;
          lastErrorMessage = errorMessageOf(error) || 'API调用失败';
          logWarn(`[剧情推进] [阶段:${taskStage}] [任务:${taskLabel}] 第 ${attemptIndex + 1} 次API调用失败:`, lastErrorMessage);
        }
        checkActive();

        if (!apiError && tempMessage !== null) {
          if (!tempMessage) {
            lastErrorMessage = 'API 返回内容为空';
          } else if (minLength > 0 && tempMessage.length < minLength) {
            lastErrorMessage = `回复长度不足（${tempMessage.length}/${minLength}）`;
            logWarn(`[剧情推进] [阶段:${taskStage}] [任务:${taskLabel}] 第 ${attemptIndex + 1} 次回复过短: ${tempMessage.length}/${minLength}`);
          } else {
            const tagResult = extractPlotTagsFromResponse(tempMessage, task.extractTags, task.extractInjectTags);
            const extractedEntries = Object.entries(tagResult.extractedTags);
            if (requiresTags && extractedEntries.length === 0) {
              lastErrorMessage = `未摘到任何 extractTags 标签（${tagResult.tagNames.join(', ')}）`;
              logWarn(`[剧情推进] [阶段:${taskStage}] [任务:${taskLabel}] 未摘到任何 extractTags 标签，按失败重试`);
            } else if (
              requiresTags
              && !allowEmptyTags
              && !extractedEntries.some(([tagName, content]) => (
                String(content).trim() !== ''
                || (allowEmptyRecallByFloorCount && tagName.trim().toLowerCase() === 'recall')
              ))
            ) {
              const emptyTagNames = extractedEntries.map(([tagName]) => tagName).join(', ');
              lastErrorMessage = `摘到的 extractTags 标签内容为空（${emptyTagNames}）`;
              logWarn(`[剧情推进] [阶段:${taskStage}] [任务:${taskLabel}] 摘到的标签（${emptyTagNames}）内容为空，按失败重试`);
            } else {
              rawResponse = tempMessage;
              lastExtracted = tagResult;
              break;
            }
          }
        }

        if (attemptIndex < maxRetries - 1) {
          await abortableDelay(retryDelayMs, signal);
          checkActive();
        }
      }

      if (!rawResponse || !lastExtracted) {
        return {
          ...baseResult,
          success: false,
          rawResponse: '',
          extractedTags: {},
          injectedFragments: [],
          error: lastErrorMessage || '任务在最大重试次数后仍未返回有效结果。',
          attempts: maxRetries,
          ...(apiErrorSeen ? { apiRetriesExhausted: true } : {}),
        };
      }
      return {
        ...baseResult,
        success: true,
        rawResponse,
        extractedTags: lastExtracted.extractedTags,
        injectedFragments: lastExtracted.injectedFragments,
        injectOnlyTags: lastExtracted.injectOnlyTags as unknown as string[],
        injectOnlyFragments: lastExtracted.injectOnlyFragments,
        injectOnlyTagNames: lastExtracted.injectOnlyTagNames,
        error: null,
      };
    };

    const stageGroups = groupTasksByStage(enabledTasks);
    for (const stageGroup of stageGroups) {
      checkActive();
      let stageExplicitPreset = '';
      for (const stageTask of stageGroup.tasks) {
        const taskId = String(stageTask.id || '').trim();
        const mapped = taskId ? String(apiOverrides[taskId] ?? '').trim() : '';
        const legacy = normalizeText(asRecord(stageTask).taskApiPreset).trim();
        const explicit = mapped || legacy;
        if (explicit) {
          stageExplicitPreset = explicit;
          break;
        }
      }

      const stageRelayTagMap: PlotTagMap = new Map();
      for (const [tagName, contents] of aggregatedTags.entries()) {
        stageRelayTagMap.set(tagName, [...contents]);
      }
      const stageResults = await Promise.all(
        stageGroup.tasks.map((task) => executeTask(task, stageGroup.stage, stageExplicitPreset, stageRelayTagMap)),
      );
      checkActive();

      const stageSuccessful = stageResults.filter((result) => result.success);
      const stageFailed = stageResults.filter((result) => !result.success);
      successfulResults.push(...stageSuccessful);
      failedResults.push(...stageFailed);

      if (stageFailed.length > 0) {
        for (const result of stageFailed) {
          logWarn(`[剧情推进] [阶段:${result.stage ?? stageGroup.stage}] [任务:${result.taskName || result.taskId || '未命名任务'}] 未产出有效结果: ${result.error || '未知错误'}`);
        }
        const failedTaskNames = stageFailed
          .map((result) => result.taskName || result.taskId || '未命名任务')
          .join('、');
        const apiRetriesExhausted = failedResults.some((result) => result.apiRetriesExhausted === true);
        return {
          success: false,
          finalMessage: null,
          errorType: apiRetriesExhausted ? 'api_retries_exhausted' : 'stage_failure',
          errorMessage: `剧情任务阶段 ${stageGroup.stage} 执行失败（${failedTaskNames}），后续阶段已停止。`,
          failedStage: stageGroup.stage,
          taskResults: [...successfulResults, ...failedResults],
          enabledTaskCount: enabledTasks.length,
          successCount: successfulResults.length,
          failCount: failedResults.length,
          hasPartialFailure: failedResults.length > 0,
          ...(apiRetriesExhausted ? { apiRetriesExhausted: true } : {}),
        };
      }

      const aggregate = aggregatePlotTaskTags(successfulResults);
      aggregatedTags = aggregate.aggregated;
      aggregatedInjectOnly = aggregate.injectOnlyTagNames;
    }

    checkActive();
    if (successfulResults.length === 0) {
      return {
        success: false,
        finalMessage: null,
        errorType: 'all_failed',
        errorMessage: '没有剧情任务成功完成。',
        taskResults: [],
        enabledTaskCount: enabledTasks.length,
        successCount: 0,
        failCount: failedResults.length,
        ...(failedResults.some((result) => result.apiRetriesExhausted === true) ? { apiRetriesExhausted: true } : {}),
      };
    }

    const finalMessage = buildFinalPlotInjectionMessage(
      renderedFinalDirective,
      successfulResults,
      aggregatedTags,
      aggregatedInjectOnly,
    );
    const saveContent = buildPlotSaveContentFromTaskResults(successfulResults);
    const roundId = createPlotRoundId();
    const savePatch = buildPlotSavePatch(successfulResults, preset.name, roundId);
    return {
      success: true,
      finalMessage,
      taskResults: successfulResults,
      enabledTaskCount: enabledTasks.length,
      successCount: successfulResults.length,
      failCount: failedResults.length,
      aggregatedTagNames: [...aggregatedTags.keys()],
      hasPartialFailure: failedResults.length > 0,
      presetName: preset.name,
      saveContent,
      roundId,
      savePatch,
    };
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) {
      // Scope errors carry their own marker; treat them separately below.
      if (!signal?.aborted && isScopeError(error)) return outcomeFromScopeChange();
      return outcomeFromAbort(error);
    }
    if (isScopeError(error)) return outcomeFromScopeChange();
    logWarn('[剧情推进] 剧情任务执行异常:', error);
    return {
      success: false,
      finalMessage: null,
      errorType: 'exception',
      errorMessage: errorMessageOf(error),
    };
  }
}

export { DEFAULT_PLOT_PRESET_SENTINEL, BUILTIN_TIME_RECALL_PRESET_ID };
