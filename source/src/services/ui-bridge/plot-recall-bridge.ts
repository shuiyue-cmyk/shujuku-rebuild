/**
 * UI adapter for the restored Vue 3 plot / decision-recall / flight-mode pages.
 * Every symbol is a thin compatibility layer over the vNext core/data/services
 * modules plus the live runtime singleton; no Vue or DOM dependencies.
 */

import {
  AIHUBMIX_DECISION_MODELS,
  DEFAULT_AIHUBMIX_DECISION_MODEL,
  DEFAULT_DECISION_RECALL_DIRECTIVE,
  DECISION_RECALL_PROVIDER_LABELS,
  createDefaultFlightModeConfig,
  isDecisionRecallStandaloneActive,
  isLocalRecallActive,
  normalizeDecisionRecallSettings,
  normalizeFlightModeConfig,
} from '../../core/defaults/decision';
import { createDefaultPlotPromptGroup } from '../../core/defaults/fill-prompt';
import { createDefaultPlotSettings } from '../../core/defaults/settings';
import {
  CHRONICLE_TABLE_NAME,
  DECISION_RECALL_CODES_PLACEHOLDER,
  DECISION_RECALL_DEFAULT_BATCH_SIZE,
  DECISION_RECALL_DEFAULT_CONCURRENCY,
  DECISION_RECALL_DEFAULT_CONTEXT_AI_FLOORS,
  DECISION_RECALL_DEFAULT_COUNT,
  DECISION_RECALL_DEFAULT_JUDGE_RUNS,
  DECISION_RECALL_FIXED_RECENT_COUNT,
  DECISION_RECALL_MAX_BATCH_SIZE,
  DECISION_RECALL_MAX_CONCURRENCY,
  DECISION_RECALL_MAX_CONTEXT_AI_FLOORS,
  DECISION_RECALL_MAX_COUNT,
  DECISION_RECALL_MAX_JUDGE_RUNS,
  DECISION_RECALL_MAX_RETRIES_LIMIT,
  DECISION_RECALL_MAX_TOTAL,
  FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY,
  FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME,
  WORLDBOOK_SUMMARY_INDEX_COMMENT,
  getIsolationCommentPrefix,
} from '../../core/constants';
import type {
  DecisionRecallCandidate,
  DecisionRecallConfig,
  DecisionRecallEndpoint,
  DecisionRecallResult,
  FlightModeArchive,
  FlightModeConfig,
  FlightModeState,
  FlightModeTransitionResult,
  PlotPresetBinding,
  PlotPresetBindingSource,
} from '../../core/types/plot';
import type { TableDatabase, TableSheet } from '../../core/types/table';
import type { UnbirthSettings } from '../../core/types/settings';
import { deepClone, isAiFloor, logWarn } from '../../core/utils';
import { loadGlobalMeta, readProfileTemplate } from '../../data/storage/config-storage';
import {
  getActiveChatId,
  getChatArray as readLiveChatArray,
  getChatScopedConfigContainer,
  peekChatScopedConfigContainer,
  saveChatImmediate,
  setChatScopedConfigContainer,
} from '../../data/storage/chat-history';
import { getCurrentCharacterScopeKey } from '../../data/storage/isolation-repo';
import { getActiveProfileCode } from '../../data/storage/profile-repo';
import {
  getActiveWorldbookNames,
  getPrimaryWorldbookName,
  getWorldbookEntries,
} from '../../data/gateways/worldbook-gateway';
import { getRuntime } from '../runtime';
import {
  canPlotTaskUseDecisionRecall as canPlotTaskUseDecisionRecallCore,
  collectLocalRecallEntities,
  decisionRecallLevelLabel as decisionRecallLevelLabelCore,
  describeDecisionRecallErrors as describeDecisionRecallErrorsCore,
  describeDecisionRecallResult as describeDecisionRecallResultCore,
  describeDecisionRecallWarning as describeDecisionRecallWarningCore,
  readRecallCandidatesFromDatabase,
  resolveDecisionRecallEndpoint as resolveDecisionRecallEndpointCore,
  resolveDecisionRecallTotalTimeoutMs as resolveDecisionRecallTotalTimeoutMsCore,
  runDecisionRecall as runDecisionRecallCore,
  sanitizeDecisionRecallError as sanitizeDecisionRecallErrorCore,
} from '../plot/decision-recall';
import type {
  DecisionRecallDeps,
  DecisionRecallRunOptions,
  DecisionRecallSourcePort,
} from '../plot/decision-recall';
import {
  evaluateFlightModeEnable,
  findChronicleSheet,
  normalizeFlightModeState,
  readFlightModeState,
  writeFlightModeState,
} from '../plot/flight-mode';
import {
  ChatTemplateScopeService,
  TemplatePresetService,
} from '../template';
import {
  createGatewayWorldbookStore,
  resolveInjectionTarget,
} from '../worldbook/pipeline';

// ─── Decision recall constants & types ──────────────────────────────────────

export const AIHUBMIX_DECISION_MODELS_ACU = AIHUBMIX_DECISION_MODELS;
export const DECISION_RECALL_BATCH_SIZE_ACU = DECISION_RECALL_DEFAULT_BATCH_SIZE;
export const DECISION_RECALL_CODES_PLACEHOLDER_ACU = DECISION_RECALL_CODES_PLACEHOLDER;
export const DECISION_RECALL_CONCURRENCY_ACU = DECISION_RECALL_DEFAULT_CONCURRENCY;
export const DECISION_RECALL_CONTEXT_AI_FLOORS_ACU = DECISION_RECALL_DEFAULT_CONTEXT_AI_FLOORS;
export const DECISION_RECALL_FIXED_RECENT_COUNT_ACU = DECISION_RECALL_FIXED_RECENT_COUNT;
export const DECISION_RECALL_MAX_BATCH_SIZE_ACU = DECISION_RECALL_MAX_BATCH_SIZE;
export const DECISION_RECALL_MAX_CONCURRENCY_ACU = DECISION_RECALL_MAX_CONCURRENCY;
export const DECISION_RECALL_MAX_CONTEXT_AI_FLOORS_ACU = DECISION_RECALL_MAX_CONTEXT_AI_FLOORS;
export const DECISION_RECALL_MAX_COUNT_ACU = DECISION_RECALL_MAX_COUNT;
export const DECISION_RECALL_MAX_JUDGE_RUNS_ACU = DECISION_RECALL_MAX_JUDGE_RUNS;
export const DECISION_RECALL_MAX_RETRIES_LIMIT_ACU = DECISION_RECALL_MAX_RETRIES_LIMIT;
export const DECISION_RECALL_MAX_TOTAL_ACU = DECISION_RECALL_MAX_TOTAL;
export const DECISION_RECALL_PROVIDER_LABELS_ACU = DECISION_RECALL_PROVIDER_LABELS;
export const DEFAULT_AIHUBMIX_DECISION_MODEL_ACU = DEFAULT_AIHUBMIX_DECISION_MODEL;
export const DEFAULT_DECISION_RECALL_COUNT_ACU = DECISION_RECALL_DEFAULT_COUNT;
export const DEFAULT_DECISION_RECALL_DIRECTIVE_ACU = DEFAULT_DECISION_RECALL_DIRECTIVE;
export const DEFAULT_DECISION_RECALL_JUDGE_RUNS_ACU = DECISION_RECALL_DEFAULT_JUDGE_RUNS;

export type DecisionRecallProvider_ACU = DecisionRecallConfig['provider'];
export type DecisionRecallSettings_ACU = DecisionRecallConfig;
export type DecisionRecallRunResult_ACU = DecisionRecallResult;
export type FlightModeTransitionResult_ACU = FlightModeTransitionResult;

// ─── Runtime / settings / chat helpers ──────────────────────────────────────

function runtimeSafe() {
  try {
    return getRuntime();
  } catch {
    return null;
  }
}

function readSettings(): UnbirthSettings | null {
  const runtime = runtimeSafe();
  if (!runtime) return null;
  try {
    const settings = runtime.getSettings();
    return settings && typeof settings === 'object' ? settings : null;
  } catch {
    return null;
  }
}

function persistSettings(): { saved: boolean; error?: string; warning?: string } {
  const runtime = runtimeSafe();
  if (!runtime) return { saved: false, error: '运行时尚未初始化。' };
  try {
    return runtime.saveSettings();
  } catch (error) {
    return { saved: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function readChat(): any[] {
  const runtime = runtimeSafe();
  try {
    const fromGateway = runtime?.getChatGateway?.().getChatMessages?.();
    if (Array.isArray(fromGateway)) return fromGateway as any[];
  } catch {
    // Fall through to the shared chat-history reader.
  }
  return readLiveChatArray() as any[];
}

function currentChatId(): string {
  try {
    const runtime = runtimeSafe();
    const fromScope = runtime?.getChatScope?.().chatId;
    if (typeof fromScope === 'string' && fromScope.trim()) return fromScope.trim();
  } catch {
    // Ignore and fall back to the host chat id reader.
  }
  return String(getActiveChatId() || '').trim();
}

function currentIsolationKey(): string {
  try {
    return String(runtimeSafe()?.getChatScope?.().isolationKey ?? '').trim();
  } catch {
    return '';
  }
}

function cleanChatName(value: string): string {
  if (!value) return '';
  let cleaned = value;
  if (cleaned.includes('/') || cleaned.includes('\\')) {
    const parts = cleaned.split(/[\\/]/);
    cleaned = parts[parts.length - 1];
  }
  cleaned = cleaned.replace(/\.jsonl$/, '').replace(/\.json$/, '');
  return cleaned && cleaned !== 'unknown_chat_source' ? cleaned : '';
}

function bindingKeys(chatId?: string): string[] {
  const raw = String(chatId ?? currentChatId()).trim();
  const keys: string[] = [];
  if (raw) keys.push(raw);
  const cleaned = cleanChatName(raw);
  if (cleaned && !keys.includes(cleaned)) keys.push(cleaned);
  return keys;
}

function readPlotSettings(): Record<string, any> | null {
  const settings = readSettings() as Record<string, any> | null;
  if (!settings) return null;
  if (!settings.plotSettings || typeof settings.plotSettings !== 'object') return null;
  return settings.plotSettings as Record<string, any>;
}

function ensurePlotSettings(): Record<string, any> | null {
  const settings = readSettings() as Record<string, any> | null;
  if (!settings) return null;
  if (!settings.plotSettings || typeof settings.plotSettings !== 'object') {
    settings.plotSettings = createDefaultPlotSettings() as unknown as Record<string, unknown>;
  }
  return settings.plotSettings as Record<string, any>;
}

// ─── Plot prompt / rule / task normalization ────────────────────────────────

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null));
}

function buildLegacyRulesFromTags(tagsText = ''): Array<{ start: string; end: string }> {
  if (!tagsText || typeof tagsText !== 'string') return [];
  return tagsText
    .split(/[,，\s]+/g)
    .map(tag => tag.trim())
    .filter(Boolean)
    .map(tag => tag.replace(/[<>]/g, ''))
    .filter(Boolean)
    .map(tag => ({ start: `<${tag}`, end: `</${tag}` }));
}

function normalizeLegacyRules(rawRules: unknown, legacyTags = ''): Array<{ start: string; end: string }> {
  const normalized: Array<{ start: string; end: string }> = [];
  const dedup = new Set<string>();
  const pushRule = (startRaw: unknown, endRaw: unknown): void => {
    const start = String(startRaw || '').trim();
    const end = String(endRaw || '').trim();
    if (!start || !end) return;
    const key = `${start}\u0000${end}`;
    if (dedup.has(key)) return;
    dedup.add(key);
    normalized.push({ start, end });
  };
  if (Array.isArray(rawRules)) {
    rawRules.forEach((rule: any) => {
      if (!rule) return;
      if (typeof rule === 'string') {
        const parts = rule.split('|');
        if (parts.length >= 2) pushRule(parts.shift(), parts.join('|'));
        return;
      }
      if (typeof rule === 'object') {
        pushRule(rule.start ?? rule.begin ?? rule.open, rule.end ?? rule.close ?? rule.finish);
      }
    });
  }
  if (normalized.length === 0) {
    buildLegacyRulesFromTags(legacyTags).forEach(rule => pushRule(rule.start, rule.end));
  }
  return normalized;
}

function normalizeNonNegativeInteger(value: unknown, fallbackValue = 0): number {
  const num = Number(value);
  if (Number.isFinite(num) && num >= 0) return Math.floor(num);
  const fallback = Number(fallbackValue);
  return Number.isFinite(fallback) && fallback >= 0 ? Math.floor(fallback) : 0;
}

function normalizePositiveInteger(value: unknown, fallbackValue = 1): number {
  const num = Math.floor(Number(value));
  if (Number.isFinite(num) && num > 0) return num;
  const fallback = Math.floor(Number(fallbackValue));
  return Number.isFinite(fallback) && fallback > 0 ? fallback : 1;
}

function getLegacyPromptFromThree(prompts: any, id: string): string {
  if (!prompts) return '';
  if (Array.isArray(prompts)) return prompts.find(item => item && item.id === id)?.content || '';
  if (typeof prompts === 'object') return prompts[id] || '';
  return '';
}

function looksLikePromptGroupSegments(arr: any): boolean {
  if (!Array.isArray(arr) || arr.length === 0) return false;
  const first = arr[0];
  return Boolean(first && typeof first === 'object' && 'role' in first && 'content' in first && !('id' in first));
}

function getMainSlotFromPlotSegment(segment: Record<string, any>): string {
  if (!segment) return '';
  const slot = String(segment.mainSlot || '').toUpperCase();
  if (slot === 'A' || slot === 'B') return slot;
  if (segment.isMain) return 'A';
  if (segment.isMain2) return 'B';
  return '';
}

function getLegacyPromptTextsFromPromptGroup(promptGroup: any): { mainPrompt: string; systemPrompt: string } {
  const segments = Array.isArray(promptGroup) ? promptGroup : [];
  return {
    mainPrompt: segments.find((segment: any) => getMainSlotFromPlotSegment(segment) === 'A')?.content || '',
    systemPrompt: segments.find((segment: any) => getMainSlotFromPlotSegment(segment) === 'B')?.content || '',
  };
}

export function buildDefaultPlotPromptGroup_ACU({ mainAContent = '', mainBContent = '' }: { mainAContent?: string; mainBContent?: string } = {}) {
  const base: any[] = createDefaultPlotPromptGroup();
  let aIdx = base.findIndex(seg => getMainSlotFromPlotSegment(seg) === 'A');
  let bIdx = base.findIndex(seg => getMainSlotFromPlotSegment(seg) === 'B');
  if (aIdx === -1) {
    base.unshift({ role: 'SYSTEM', content: '', deletable: false, mainSlot: 'A', isMain: true });
    aIdx = 0;
  }
  if (bIdx === -1) {
    base.splice(aIdx + 1, 0, { role: 'USER', content: '', deletable: false, mainSlot: 'B', isMain2: true });
    bIdx = aIdx + 1;
  }
  if (mainAContent && base[aIdx]) base[aIdx].content = String(mainAContent);
  if (mainBContent && base[bIdx]) base[bIdx].content = String(mainBContent);
  return base;
}

function getPlotPromptGroupFromSource(source: Record<string, any> | null, options: { fallbackPromptGroup?: any } = {}): any[] {
  if (Array.isArray(source?.promptGroup) && source.promptGroup.length > 0) return cloneJson(source.promptGroup);
  if (looksLikePromptGroupSegments(source?.prompts)) return cloneJson(source.prompts);
  const fallbackTexts = getLegacyPromptTextsFromPromptGroup(options.fallbackPromptGroup);
  const legacyMain = source?.mainPrompt || getLegacyPromptFromThree(source?.prompts, 'mainPrompt') || fallbackTexts.mainPrompt || '';
  const legacySystem = source?.systemPrompt || getLegacyPromptFromThree(source?.prompts, 'systemPrompt') || fallbackTexts.systemPrompt || '';
  return buildDefaultPlotPromptGroup_ACU({ mainAContent: legacyMain, mainBContent: legacySystem });
}

function ensurePlotPromptsArray(plotSettings: Record<string, any>): void {
  if (!plotSettings) return;
  const p = plotSettings.prompts;
  const required = [
    { id: 'mainPrompt', role: 'system', name: '主系统提示词 (通用)' },
    { id: 'systemPrompt', role: 'user', name: '拦截任务详细指令' },
    { id: 'finalSystemDirective', role: 'system', name: '最终注入指令 (Storyteller Directive)' },
  ];
  if (Array.isArray(p)) {
    required.forEach(req => {
      if (!p.some((x: any) => x && x.id === req.id)) p.push({ ...req, content: '', deletable: false });
    });
    return;
  }
  const legacy = p && typeof p === 'object' ? p : {};
  plotSettings.prompts = [
    { id: 'mainPrompt', name: '主系统提示词 (通用)', role: 'system', content: legacy.mainPrompt || '', deletable: false },
    { id: 'systemPrompt', name: '拦截任务详细指令', role: 'user', content: legacy.systemPrompt || '', deletable: false },
    { id: 'finalSystemDirective', name: '最终注入指令 (Storyteller Directive)', role: 'system', content: legacy.finalSystemDirective || '', deletable: false },
  ];
}

function getPlotPromptContentByIdFromSettings(plotSettings: Record<string, any>, promptId: string): string {
  if (!plotSettings) return '';
  ensurePlotPromptsArray(plotSettings);
  const arr = plotSettings.prompts || [];
  return arr.find((p: any) => p && p.id === promptId)?.content || '';
}

function setPlotPromptContentByIdForSettings(plotSettings: Record<string, any>, promptId: string, content: string): void {
  if (!plotSettings) return;
  ensurePlotPromptsArray(plotSettings);
  const arr = plotSettings.prompts || [];
  const item = arr.find((p: any) => p && p.id === promptId);
  if (item) item.content = content ?? '';
}

function ensureLoopPromptsArray(plotSettings: Record<string, any>): void {
  if (!plotSettings || !plotSettings.loopSettings) return;
  const ls = plotSettings.loopSettings;
  if (typeof ls.quickReplyContent === 'string') {
    const oldContent = ls.quickReplyContent.trim();
    ls.quickReplyContent = oldContent ? [oldContent] : [];
    ls.currentPromptIndex = 0;
  }
  if (!Array.isArray(ls.quickReplyContent)) ls.quickReplyContent = [];
  if (typeof ls.currentPromptIndex !== 'number' || ls.currentPromptIndex < 0) ls.currentPromptIndex = 0;
  if (ls.quickReplyContent.length > 0 && ls.currentPromptIndex >= ls.quickReplyContent.length) ls.currentPromptIndex = 0;
}

function getPlotFinalDirectiveFromSource(source: Record<string, any> | null): string {
  if (!source || typeof source !== 'object') return '';
  return source.finalSystemDirective
    || source.finalDirective
    || getPlotPromptContentByIdFromSettings(source, 'finalSystemDirective')
    || getLegacyPromptFromThree(source.prompts, 'finalSystemDirective')
    || '';
}

function hasOwnField(source: Record<string, any> | null | undefined, key: string): boolean {
  return Boolean(source && Object.prototype.hasOwnProperty.call(source, key));
}

function normalizeOptionalString(value: any, fallbackValue: any = ''): string {
  if (typeof value === 'string') return value;
  if (typeof fallbackValue === 'string') return fallbackValue;
  return '';
}

function normalizeStringArrayField(value: any, fallbackValue: any = []): string[] {
  const raw = Array.isArray(value) ? value : (Array.isArray(fallbackValue) ? fallbackValue : []);
  return raw
    .map((item: any) => String(item ?? '').trim())
    .filter((item: string, index: number, array: string[]) => item && array.indexOf(item) === index);
}

function normalizeOptionalPositiveIntegerField(value: any, fallbackValue: any = undefined): number | undefined {
  const raw = value ?? fallbackValue;
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  const normalized = Math.trunc(n);
  return normalized > 0 ? normalized : undefined;
}

function normalizeOptionalNonNegativeIntegerField(value: any, fallbackValue: any = undefined): number | undefined {
  const raw = value ?? fallbackValue;
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  const normalized = Math.trunc(n);
  return normalized >= 0 ? normalized : undefined;
}

function normalizeBooleanField(source: Record<string, any>, fallback: Record<string, any>, key: string, defaultValue: boolean): boolean {
  if (hasOwnField(source, key)) return source[key] === true;
  if (hasOwnField(fallback, key)) return fallback[key] === true;
  return defaultValue;
}

function normalizePlotTaskAgentControl(value: any, fallbackValue: any = null): Record<string, any> {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const fallback = fallbackValue && typeof fallbackValue === 'object' && !Array.isArray(fallbackValue) ? fallbackValue : {};
  const preferredStage = normalizeOptionalPositiveIntegerField(source.preferredStage, fallback.preferredStage);
  const preferredOrder = normalizeOptionalNonNegativeIntegerField(source.preferredOrder, fallback.preferredOrder);
  const normalized: Record<string, any> = {
    enabled: normalizeBooleanField(source, fallback, 'enabled', false),
    selectable: normalizeBooleanField(source, fallback, 'selectable', true),
    defaultSelected: normalizeBooleanField(source, fallback, 'defaultSelected', false),
    allowSequential: normalizeBooleanField(source, fallback, 'allowSequential', true),
    allowParallel: normalizeBooleanField(source, fallback, 'allowParallel', true),
    dependsOnTaskIds: normalizeStringArrayField(source.dependsOnTaskIds, fallback.dependsOnTaskIds),
    blocksTaskIds: normalizeStringArrayField(source.blocksTaskIds, fallback.blocksTaskIds),
  };
  if (preferredStage !== undefined) normalized.preferredStage = preferredStage;
  if (preferredOrder !== undefined) normalized.preferredOrder = preferredOrder;
  return normalized;
}

export function normalizePlotTask_ACU(
  task: Record<string, any> | null,
  { index = 0, fallbackTask = null }: { index?: number; fallbackTask?: Record<string, any> | null } = {},
): Record<string, any> {
  const cloned = task && typeof task === 'object' ? cloneJson(task) : {};
  const fallback = fallbackTask && typeof fallbackTask === 'object' ? fallbackTask : null;
  const defaultId = `plotTask${index + 1}`;
  const rawId = String(cloned.id || cloned.name || fallback?.id || defaultId).trim();
  const taskId = rawId.replace(/[^\w-]+/g, '_') || defaultId;
  const taskName = String(cloned.name || fallback?.name || `剧情任务${index + 1}`).trim() || `剧情任务${index + 1}`;
  const promptGroup = getPlotPromptGroupFromSource(cloned, { fallbackPromptGroup: fallback?.promptGroup || null });
  return {
    id: taskId,
    name: taskName,
    enabled: cloned.enabled !== false,
    promptGroup,
    extractTags: typeof cloned.extractTags === 'string' ? cloned.extractTags : (fallback?.extractTags || ''),
    extractInjectTags: typeof cloned.extractInjectTags === 'string' ? cloned.extractInjectTags : (fallback?.extractInjectTags || ''),
    allowEmptyTags: normalizeBooleanField(cloned, fallback || {}, 'allowEmptyTags', false),
    finalDirectiveTemplate: typeof cloned.finalDirectiveTemplate === 'string' ? cloned.finalDirectiveTemplate : (fallback?.finalDirectiveTemplate || ''),
    minLength: normalizeNonNegativeInteger(cloned.minLength, fallback?.minLength ?? 0),
    maxRetries: normalizePositiveInteger(
      cloned.maxRetries ?? cloned.loopSettings?.maxRetries,
      fallback?.maxRetries ?? 3,
    ),
    mergeStrategy: typeof cloned.mergeStrategy === 'string' && cloned.mergeStrategy.trim()
      ? cloned.mergeStrategy.trim()
      : (fallback?.mergeStrategy || 'append'),
    stage: normalizePositiveInteger(cloned.stage, fallback?.stage ?? 1),
    order: normalizeNonNegativeInteger(cloned.order, fallback?.order ?? index),
    description: normalizeOptionalString(cloned.description, fallback?.description),
    triggerWhen: normalizeOptionalString(cloned.triggerWhen, fallback?.triggerWhen),
    agentControl: normalizePlotTaskAgentControl(cloned.agentControl, fallback?.agentControl),
  };
}

function buildLegacyWrappedPlotTask(
  source: Record<string, any> | null,
  { taskId = 'defaultPlotTask', taskName = '默认任务', order = 0 }: { taskId?: string; taskName?: string; order?: number } = {},
): Record<string, any> {
  return normalizePlotTask_ACU({
    id: taskId,
    name: taskName,
    enabled: true,
    promptGroup: getPlotPromptGroupFromSource(source),
    extractTags: typeof source?.extractTags === 'string' ? source.extractTags : '',
    minLength: source?.minLength,
    maxRetries: source?.loopSettings?.maxRetries,
    mergeStrategy: 'append',
    stage: 1,
    order,
  }, { index: order });
}

export function normalizePlotTasks_ACU(
  source: Record<string, any> | null,
  { fallbackTaskId = 'defaultPlotTask', fallbackTaskName = '默认任务' }: { fallbackTaskId?: string; fallbackTaskName?: string } = {},
): Record<string, any>[] {
  const baseSource = source && typeof source === 'object' ? source : {};
  const fallbackTask = buildLegacyWrappedPlotTask(baseSource, { taskId: fallbackTaskId, taskName: fallbackTaskName, order: 0 });
  const rawTasks = Array.isArray(baseSource.plotTasks) && baseSource.plotTasks.length > 0
    ? baseSource.plotTasks
    : [fallbackTask];
  return rawTasks
    .map((task: Record<string, any>, index: number) => normalizePlotTask_ACU(task, {
      index,
      fallbackTask: { ...fallbackTask, order: index },
    }))
    .sort((a: Record<string, any>, b: Record<string, any>) => a.order - b.order);
}

function syncLegacyPlotSettingsFromTask(plotSettings: Record<string, any>, task: Record<string, any>): void {
  if (!plotSettings || !task) return;
  ensurePlotPromptsArray(plotSettings);
  const normalizedPromptGroup = getPlotPromptGroupFromSource(task);
  plotSettings.promptGroup = cloneJson(normalizedPromptGroup);
  plotSettings.extractTags = typeof task.extractTags === 'string' ? task.extractTags : '';
  plotSettings.minLength = normalizeNonNegativeInteger(task.minLength, 0);
  const legacyPromptTexts = getLegacyPromptTextsFromPromptGroup(normalizedPromptGroup);
  setPlotPromptContentByIdForSettings(plotSettings, 'mainPrompt', legacyPromptTexts.mainPrompt || '');
  setPlotPromptContentByIdForSettings(plotSettings, 'systemPrompt', legacyPromptTexts.systemPrompt || '');
}

export function ensurePlotTasksCompat_ACU(
  plotSettings: Record<string, any>,
  { persist = false, syncLegacy = true }: { persist?: boolean; syncLegacy?: boolean } = {},
): void {
  if (!plotSettings || typeof plotSettings !== 'object') return;
  const normalizedTasks = normalizePlotTasks_ACU(plotSettings);
  plotSettings.plotTasks = normalizedTasks;
  if (syncLegacy && normalizedTasks.length > 0) {
    const primaryTask = normalizedTasks.find((task: Record<string, any>) => task && task.enabled !== false) || normalizedTasks[0];
    syncLegacyPlotSettingsFromTask(plotSettings, primaryTask);
  }
  if (persist) {
    try { persistSettings(); } catch { /* best effort */ }
  }
}

// ─── Preset normalization & application ─────────────────────────────────────

function stripPlotTaskRuntimeApiPresetFields(tasks: any[]): any[] {
  if (!Array.isArray(tasks)) return [];
  return tasks.map((task: any) => {
    if (!task || typeof task !== 'object') return task;
    const clonedTask = { ...task };
    delete clonedTask.taskApiPreset;
    return clonedTask;
  });
}

export function normalizePlotPresetExcludeRules_ACU(preset: Record<string, any> | null): Record<string, any> {
  if (!preset || typeof preset !== 'object') return preset as any;
  const cloned = cloneJson(preset);
  cloned.contextExtractRules = normalizeLegacyRules(cloned.contextExtractRules, cloned.contextExtractTags || '');
  cloned.contextExcludeRules = normalizeLegacyRules(cloned.contextExcludeRules, cloned.contextExcludeTags || '');
  const normalizedTasks = stripPlotTaskRuntimeApiPresetFields(normalizePlotTasks_ACU(cloned));
  cloned.plotTasks = normalizedTasks;
  cloned.finalSystemDirective = getPlotFinalDirectiveFromSource(cloned);
  if (normalizedTasks.length > 0) {
    const primaryTask = normalizedTasks.find((task: Record<string, any>) => task && task.enabled !== false) || normalizedTasks[0];
    syncLegacyPlotSettingsFromTask(cloned, primaryTask);
  }
  setPlotPromptContentByIdForSettings(cloned, 'finalSystemDirective', cloned.finalSystemDirective || '');
  delete cloned.contextExtractTags;
  delete cloned.contextExcludeTags;
  return cloned;
}

export function stripPlotPresetWorldbookEntrySelectionForExport_ACU(preset: Record<string, any> | null): Record<string, any> {
  const normalizedPreset = normalizePlotPresetExcludeRules_ACU(preset);
  if (!normalizedPreset || typeof normalizedPreset !== 'object') return normalizedPreset;
  if (normalizedPreset.plotWorldbookConfig && typeof normalizedPreset.plotWorldbookConfig === 'object') {
    delete normalizedPreset.plotWorldbookConfig.enabledEntries;
  }
  return normalizedPreset;
}

export function applyPlotPresetToSettings_ACU(plotSettings: Record<string, any>, preset: Record<string, any> | null): {
  normalizedPreset: Record<string, any> | null;
  promptGroup: any[];
  finalDirective: string;
} {
  if (!plotSettings || !preset) return { normalizedPreset: null, promptGroup: [], finalDirective: '' };
  const preservedEnabled = plotSettings.enabled === true;
  const normalizedPreset = normalizePlotPresetExcludeRules_ACU(preset);
  const finalDirective = getPlotFinalDirectiveFromSource(normalizedPreset);
  ensurePlotPromptsArray(plotSettings);
  ensureLoopPromptsArray(plotSettings);
  plotSettings.enabled = preservedEnabled;
  plotSettings.plotTasks = normalizePlotTasks_ACU(normalizedPreset);
  plotSettings.promptGroup = cloneJson(getPlotPromptGroupFromSource(normalizedPreset));
  plotSettings.finalSystemDirective = finalDirective || '';
  setPlotPromptContentByIdForSettings(plotSettings, 'finalSystemDirective', finalDirective || '');
  plotSettings.rateMain = normalizedPreset.rateMain ?? 1.0;
  plotSettings.ratePersonal = normalizedPreset.ratePersonal ?? 1.0;
  plotSettings.rateErotic = normalizedPreset.rateErotic ?? 0;
  plotSettings.rateCuckold = normalizedPreset.rateCuckold ?? 1.0;
  plotSettings.recallCount = normalizedPreset.recallCount ?? 20;
  plotSettings.extractTags = normalizedPreset.extractTags || '';
  plotSettings.contextExtractRules = normalizeLegacyRules(normalizedPreset.contextExtractRules, normalizedPreset.contextExtractTags || '');
  plotSettings.contextExcludeRules = normalizeLegacyRules(normalizedPreset.contextExcludeRules, normalizedPreset.contextExcludeTags || '');
  plotSettings.minLength = normalizedPreset.minLength ?? 0;
  plotSettings.contextTurnCount = normalizedPreset.contextTurnCount ?? 3;
  if (normalizedPreset.loopSettings) {
    plotSettings.loopSettings = { ...(plotSettings.loopSettings || {}), ...normalizedPreset.loopSettings };
  }
  ensureLoopPromptsArray(plotSettings);
  ensurePlotTasksCompat_ACU(plotSettings, { syncLegacy: true });
  plotSettings.finalSystemDirective = getPlotPromptContentByIdFromSettings(plotSettings, 'finalSystemDirective') || plotSettings.finalSystemDirective || '';
  return {
    normalizedPreset,
    promptGroup: cloneJson(plotSettings.promptGroup || []),
    finalDirective: getPlotPromptContentByIdFromSettings(plotSettings, 'finalSystemDirective') || '',
  };
}

function resetPlotSettingsToDefault(plotSettings: Record<string, any>): Record<string, any> | null {
  if (!plotSettings || typeof plotSettings !== 'object') return null;
  const preservedEnabled = plotSettings.enabled === true;
  const preservedPromptPresets = Array.isArray(plotSettings.promptPresets) ? cloneJson(plotSettings.promptPresets) : [];
  const preservedLastUsedPresetName = normalizePlotPresetSelectionValue_ACU(plotSettings.lastUsedPresetName || '');
  const preservedGlobalRevision = Number.isFinite(plotSettings.globalRevision)
    ? Math.max(0, Math.trunc(plotSettings.globalRevision))
    : 0;
  const preservedPlotWorldbookConfig = plotSettings.plotWorldbookConfig
    && typeof plotSettings.plotWorldbookConfig === 'object'
    && !Array.isArray(plotSettings.plotWorldbookConfig)
    ? cloneJson(plotSettings.plotWorldbookConfig)
    : null;
  const defaults = cloneJson(createDefaultPlotSettings());
  ensurePlotPromptsArray(defaults as any);
  ensureLoopPromptsArray(defaults as any);
  ensurePlotTasksCompat_ACU(defaults as any, { syncLegacy: true });
  Object.keys(plotSettings).forEach(key => { delete plotSettings[key]; });
  Object.assign(plotSettings, defaults);
  plotSettings.enabled = preservedEnabled;
  plotSettings.promptPresets = preservedPromptPresets;
  plotSettings.lastUsedPresetName = preservedLastUsedPresetName;
  plotSettings.globalRevision = preservedGlobalRevision;
  if (preservedPlotWorldbookConfig) plotSettings.plotWorldbookConfig = preservedPlotWorldbookConfig;
  ensurePlotPromptsArray(plotSettings);
  ensureLoopPromptsArray(plotSettings);
  ensurePlotTasksCompat_ACU(plotSettings, { syncLegacy: true });
  return plotSettings;
}

// ─── Preset selection & per-chat bindings ───────────────────────────────────

export const DEFAULT_PRESET_OPTION_VALUE_ACU = '__ACU_DEFAULT_PRESET__';

export function normalizePlotPresetSelectionValue_ACU(presetName: any): string {
  const normalizedName = String(presetName ?? '').trim();
  return normalizedName === DEFAULT_PRESET_OPTION_VALUE_ACU ? '' : normalizedName;
}

export function isDefaultPlotPresetSelection_ACU(presetName: any): boolean {
  return normalizePlotPresetSelectionValue_ACU(presetName) === '';
}

function ensurePlotPresetBindingsStore(settings: Record<string, any> | null): Record<string, any> {
  if (!settings || typeof settings !== 'object') return {};
  if (!settings.plotPresetBindings || typeof settings.plotPresetBindings !== 'object' || Array.isArray(settings.plotPresetBindings)) {
    settings.plotPresetBindings = {};
  }
  return settings.plotPresetBindings as Record<string, any>;
}

function normalizeBinding(rawBinding: any): PlotPresetBinding {
  const source: PlotPresetBindingSource = ['inherit', 'ui', 'api'].includes(rawBinding?.source)
    ? rawBinding.source
    : 'inherit';
  return {
    presetName: normalizePlotPresetSelectionValue_ACU(rawBinding?.presetName),
    source,
    isExplicit: rawBinding?.isExplicit === true,
    updatedAt: Number.isFinite(rawBinding?.updatedAt) ? rawBinding.updatedAt : 0,
  };
}

export function getPlotPresetBindingForChat_ACU(chatId?: string): PlotPresetBinding | null {
  const settings = readSettings() as Record<string, any> | null;
  if (!settings) return null;
  const keys = bindingKeys(chatId);
  if (keys.length === 0) return null;
  const store = ensurePlotPresetBindingsStore(settings);
  const key = keys.find(candidate => Object.prototype.hasOwnProperty.call(store, candidate));
  if (!key) return null;
  const normalized = normalizeBinding(store[key] || {});
  store[key] = normalized;
  return normalized;
}

function setPlotPresetBindingForChat(
  presetName: string,
  { source = 'inherit', isExplicit = false }: { source?: string; isExplicit?: boolean } = {},
): PlotPresetBinding | null {
  const settings = readSettings() as Record<string, any> | null;
  if (!settings) return null;
  const keys = bindingKeys();
  if (keys.length === 0) return null;
  const store = ensurePlotPresetBindingsStore(settings);
  const binding: PlotPresetBinding = {
    presetName: normalizePlotPresetSelectionValue_ACU(presetName),
    source: (['inherit', 'ui', 'api'].includes(source) ? source : 'inherit') as PlotPresetBindingSource,
    isExplicit: isExplicit === true,
    updatedAt: Date.now(),
  };
  keys.forEach(key => { store[key] = { ...binding }; });
  return binding;
}

export function clearPlotPresetBindingForChat_ACU(chatId?: string): boolean {
  const settings = readSettings() as Record<string, any> | null;
  if (!settings) return false;
  const keys = bindingKeys(chatId);
  if (keys.length === 0) return false;
  const store = ensurePlotPresetBindingsStore(settings);
  let removed = false;
  keys.forEach(key => {
    if (Object.prototype.hasOwnProperty.call(store, key)) {
      delete store[key];
      removed = true;
    }
  });
  return removed;
}

export function findPlotPresetByName_ACU(presetName: string): Record<string, any> | null {
  const normalizedPresetName = normalizePlotPresetSelectionValue_ACU(presetName);
  if (!normalizedPresetName) return null;
  const presets = Array.isArray(readPlotSettings()?.promptPresets) ? readPlotSettings()!.promptPresets : [];
  const targetPresetRaw = presets.find((p: Record<string, any>) => p && p.name === normalizedPresetName);
  return targetPresetRaw ? normalizePlotPresetExcludeRules_ACU(targetPresetRaw) : null;
}

function resolveActivePlotPresetName({ fallbackToGlobal = true }: { fallbackToGlobal?: boolean } = {}): string {
  const settings = readSettings() as Record<string, any> | null;
  if (!settings) return '';
  const binding = getPlotPresetBindingForChat_ACU();
  if (binding) {
    if (isDefaultPlotPresetSelection_ACU(binding.presetName)) return '';
    const boundPreset = findPlotPresetByName_ACU(binding.presetName);
    if (boundPreset) return String(boundPreset.name);
  }
  if (!fallbackToGlobal) return '';
  const globalPresetName = normalizePlotPresetSelectionValue_ACU(settings.plotSettings?.lastUsedPresetName || '');
  if (isDefaultPlotPresetSelection_ACU(globalPresetName)) return '';
  const globalPreset = findPlotPresetByName_ACU(globalPresetName);
  return globalPreset ? String(globalPreset.name) : '';
}

export function getCurrentRuntimePlotPresetName_ACU({ fallbackToGlobal = true }: { fallbackToGlobal?: boolean } = {}): string {
  return normalizePlotPresetSelectionValue_ACU(resolveActivePlotPresetName({ fallbackToGlobal }));
}

export function persistPlotPresetSelectionState_ACU(
  presetName: string,
  options: { source?: string; updateGlobal?: boolean; save?: boolean; persistChatScope?: boolean } = {},
): string {
  const { source = 'ui', updateGlobal = false, save = true, persistChatScope = !updateGlobal } = options;
  const normalizedPresetName = normalizePlotPresetSelectionValue_ACU(presetName);
  const settings = readSettings() as Record<string, any> | null;
  if (updateGlobal && settings?.plotSettings && typeof settings.plotSettings === 'object') {
    settings.plotSettings.lastUsedPresetName = normalizedPresetName;
  } else if (persistChatScope && settings?.plotSettings) {
    setPlotPresetBindingForChat(normalizedPresetName, { source, isExplicit: source !== 'inherit' });
  } else {
    setPlotPresetBindingForChat(normalizedPresetName, { source, isExplicit: source !== 'inherit' });
  }
  if (save) persistSettings();
  return normalizedPresetName;
}

export function switchCurrentChatPlotPreset_ACU(
  presetName: string,
  { source = 'ui', save = true }: { source?: string; save?: boolean } = {},
): Record<string, any> | false {
  const plotSettings = readPlotSettings();
  if (!plotSettings) return false;
  const normalizedPresetName = normalizePlotPresetSelectionValue_ACU(presetName);
  const bindingSource = String(source || '').startsWith('api') ? 'api' : 'ui';
  let result: Record<string, any>;

  if (isDefaultPlotPresetSelection_ACU(normalizedPresetName)) {
    clearPlotPresetBindingForChat_ACU();
    const inheritedGlobalPresetName = normalizePlotPresetSelectionValue_ACU(plotSettings.lastUsedPresetName || '');
    const inheritedGlobalPreset = findPlotPresetByName_ACU(inheritedGlobalPresetName);
    if (inheritedGlobalPreset) applyPlotPresetToSettings_ACU(plotSettings, inheritedGlobalPreset);
    else resetPlotSettingsToDefault(plotSettings);
    result = {
      presetName: '',
      isDefault: true,
      followsGlobal: true,
      preset: inheritedGlobalPreset || null,
      activePresetName: inheritedGlobalPresetName,
    };
  } else {
    const targetPreset = findPlotPresetByName_ACU(normalizedPresetName);
    if (!targetPreset) return false;
    applyPlotPresetToSettings_ACU(plotSettings, targetPreset);
    setPlotPresetBindingForChat(String(targetPreset.name), { source: bindingSource, isExplicit: true });
    result = {
      presetName: targetPreset.name,
      isDefault: false,
      followsGlobal: false,
      preset: targetPreset,
      activePresetName: targetPreset.name,
    };
  }

  if (save) persistSettings();
  return result;
}

export async function clearCurrentChatPlotPresetOverride_ACU({
  source = 'reset_all_defaults',
  save = true,
  saveSettings,
  saveChat,
}: {
  source?: string;
  save?: boolean;
  saveSettings?: boolean;
  saveChat?: boolean;
} = {}): Promise<{
  changed: boolean;
  clearedChatScope: boolean;
  clearedBinding: boolean;
  activePresetName: string;
  followsGlobal: boolean;
}> {
  const shouldSaveSettings = saveSettings ?? save;
  void saveChat;
  const hadBinding = Boolean(getPlotPresetBindingForChat_ACU());
  const result = switchCurrentChatPlotPreset_ACU('', { source, save: false });
  if (!result || typeof result !== 'object') {
    return { changed: false, clearedChatScope: false, clearedBinding: false, activePresetName: '', followsGlobal: false };
  }
  if (shouldSaveSettings) persistSettings();
  return {
    changed: hadBinding,
    clearedChatScope: false,
    clearedBinding: hadBinding,
    activePresetName: result.activePresetName || '',
    followsGlobal: result.followsGlobal === true,
  };
}

function buildPlotSettingsPreviewFromPreset(presetName: string): Record<string, any> | null {
  const normalizedPresetName = normalizePlotPresetSelectionValue_ACU(presetName);
  const previewSettings = cloneJson(createDefaultPlotSettings()) as Record<string, any>;
  ensurePlotPromptsArray(previewSettings);
  ensureLoopPromptsArray(previewSettings);
  ensurePlotTasksCompat_ACU(previewSettings, { syncLegacy: true });
  if (isDefaultPlotPresetSelection_ACU(normalizedPresetName)) {
    resetPlotSettingsToDefault(previewSettings);
  } else {
    const targetPreset = findPlotPresetByName_ACU(normalizedPresetName);
    if (!targetPreset) return null;
    applyPlotPresetToSettings_ACU(previewSettings, targetPreset);
  }
  previewSettings.lastUsedPresetName = normalizedPresetName;
  ensurePlotPromptsArray(previewSettings);
  ensureLoopPromptsArray(previewSettings);
  ensurePlotTasksCompat_ACU(previewSettings, { syncLegacy: true });
  previewSettings.finalSystemDirective = getPlotFinalDirectiveFromSource(previewSettings);
  setPlotPromptContentByIdForSettings(previewSettings, 'finalSystemDirective', previewSettings.finalSystemDirective || '');
  return previewSettings;
}

export function applyGlobalPlotPresetSelectionForEditor_ACU(
  presetName: string,
  { source = 'ui', save = true }: { source?: string; save?: boolean } = {},
): Record<string, any> | false {
  if (!readPlotSettings()) return false;
  const normalizedPresetName = normalizePlotPresetSelectionValue_ACU(presetName);
  const previewSettings = buildPlotSettingsPreviewFromPreset(normalizedPresetName);
  if (!previewSettings) return false;
  persistPlotPresetSelectionState_ACU(normalizedPresetName, {
    source,
    updateGlobal: true,
    save,
    persistChatScope: false,
  });
  return {
    presetName: normalizedPresetName,
    isDefault: isDefaultPlotPresetSelection_ACU(normalizedPresetName),
    previewSettings,
  };
}

// ─── Decision recall wrappers ───────────────────────────────────────────────

export function normalizeDecisionRecallSettings_ACU(raw: unknown): DecisionRecallSettings_ACU {
  return normalizeDecisionRecallSettings(raw);
}

export function resolveDecisionRecallEndpoint_ACU(settings: DecisionRecallSettings_ACU): DecisionRecallEndpoint {
  return resolveDecisionRecallEndpointCore(settings);
}

export function resolveDecisionRecallTotalTimeoutMs_ACU(judgeRuns: number): number {
  return resolveDecisionRecallTotalTimeoutMsCore(judgeRuns);
}

export function decisionRecallLevelLabel_ACU(score: number): string {
  return decisionRecallLevelLabelCore(score);
}

export function describeDecisionRecallWarning_ACU(result: DecisionRecallRunResult_ACU): string {
  return describeDecisionRecallWarningCore(result);
}

export function describeDecisionRecallErrors_ACU(result: DecisionRecallRunResult_ACU): string {
  return describeDecisionRecallErrorsCore(result);
}

export function describeDecisionRecallResult_ACU(result: DecisionRecallRunResult_ACU): string {
  return describeDecisionRecallResultCore(result);
}

export function sanitizeDecisionRecallError_ACU(error: unknown, apiKey = ''): string {
  return sanitizeDecisionRecallErrorCore(error, apiKey);
}

export function canPlotTaskUseDecisionRecall_ACU(task: Parameters<typeof canPlotTaskUseDecisionRecallCore>[0]): boolean {
  return canPlotTaskUseDecisionRecallCore(task);
}

export function isDecisionRecallStandaloneActive_ACU(raw: unknown): boolean {
  return isDecisionRecallStandaloneActive(raw);
}

export function isLocalRecallActive_ACU(settings?: Parameters<typeof isLocalRecallActive>[0]): boolean {
  return isLocalRecallActive(settings);
}

function currentDecisionRecallSettings(): DecisionRecallSettings_ACU {
  const raw = readSettings()?.decisionRecallSettings;
  return normalizeDecisionRecallSettings(raw ?? {});
}

export function getCurrentDecisionRecallWorldbookConfig_ACU(): NonNullable<UnbirthSettings['characterSettings'][string]['decisionRecallWorldbookConfig']> {
  const settings = readSettings() as Record<string, any> | null;
  if (!settings) {
    return { source: 'active', manualSelection: [], enabledEntries: {} };
  }
  if (!settings.characterSettings || typeof settings.characterSettings !== 'object' || Array.isArray(settings.characterSettings)) {
    settings.characterSettings = {};
  }
  const scopeKey = getCurrentCharacterScopeKey();
  let charSettings = settings.characterSettings[scopeKey];
  if (!charSettings || typeof charSettings !== 'object' || Array.isArray(charSettings)) {
    charSettings = { worldbookConfig: {} };
    settings.characterSettings[scopeKey] = charSettings;
  }
  const saved = charSettings.decisionRecallWorldbookConfig;
  const config: Record<string, any> = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  if (!['character', 'manual', 'active'].includes(config.source)) config.source = 'active';
  if (!Array.isArray(config.manualSelection)) config.manualSelection = [];
  if (!config.enabledEntries || typeof config.enabledEntries !== 'object' || Array.isArray(config.enabledEntries)) {
    config.enabledEntries = {};
  }
  charSettings.decisionRecallWorldbookConfig = config;
  return config as any;
}

function runtimeTableDatabase(): TableDatabase | null {
  const runtime = runtimeSafe();
  if (!runtime) return null;
  try {
    const current = runtime.getState?.().currentDb;
    if (current && typeof current === 'object') return current;
    const direct = (runtime as any).getCurrentDb?.();
    return direct && typeof direct === 'object' ? direct : null;
  } catch {
    return null;
  }
}

async function loadRecallRowsFromRuntime(): Promise<{ rows: DecisionRecallCandidate[]; entities?: string[][]; error?: string }> {
  const runtime = runtimeSafe();
  let database = runtimeTableDatabase();
  if (!database && runtime) {
    try {
      database = await runtime.refreshDatabase();
    } catch (error) {
      logWarn('[决策召回] 刷新表格数据失败:', error);
    }
  }
  if (!database) return { rows: [], entities: [], error: '没有找到纪要表。' };
  const result = readRecallCandidatesFromDatabase(database);
  return { rows: result.rows, entities: result.entities, error: result.error };
}

async function loadCrossfireIndexContent(): Promise<string | null> {
  try {
    const settings = readSettings() as Record<string, any> | null;
    if (settings?.summaryVectorIndexModeDefault !== true) return null;
    if (loadGlobalMeta()?.summaryVectorIndexModeGlobal !== true) return null;
    const target = resolveWorldbookInjectionTarget(settings);
    const store = createGatewayWorldbookStore();
    const bookName = await resolveInjectionTarget(store, { injectionTarget: target });
    if (!bookName) return null;
    const entries = await getWorldbookEntries(bookName);
    const entry = entries.find(item => {
      const comment = String((item as any)?.comment || '');
      const stripped = comment.replace(/^ACU-\[[^\]]+\]-/, '');
      return stripped === WORLDBOOK_SUMMARY_INDEX_COMMENT || stripped.endsWith(WORLDBOOK_SUMMARY_INDEX_COMMENT);
    });
    const content = (entry as any)?.content;
    return typeof content === 'string' && content.trim() ? content : null;
  } catch (error) {
    logWarn('[决策召回] 读取交火纪要索引失败，改从全部纪要里选:', error);
    return null;
  }
}

function resolveWorldbookInjectionTarget(settings: Record<string, any> | null): string {
  try {
    const scopeKey = getCurrentCharacterScopeKey();
    const charTarget = settings?.characterSettings?.[scopeKey]?.worldbookConfig?.injectionTarget;
    if (typeof charTarget === 'string' && charTarget.trim()) return charTarget;
  } catch {
    // Ignore character scope read failures.
  }
  const target = settings?.worldbookConfig?.injectionTarget;
  return typeof target === 'string' && target.trim() ? target : 'character';
}

function isGeneratedWorldbookComment(comment: string): boolean {
  const normalized = comment.replace(/^ACU-\[[^\]]+\]-/, '');
  return normalized.startsWith('TavernDB-ACU-')
    || normalized.startsWith('重要人物条目')
    || normalized.startsWith('总结条目')
    || normalized.startsWith('小总结条目');
}

async function resolveDecisionRecallBookNames(config: Record<string, any>): Promise<string[]> {
  if (config.source === 'manual') return config.manualSelection.map((name: unknown) => String(name || '')).filter(Boolean);
  if (config.source === 'active') {
    try {
      return await getActiveWorldbookNames();
    } catch {
      return [];
    }
  }
  try {
    const primary = await getPrimaryWorldbookName();
    return primary ? [primary] : [];
  } catch {
    return [];
  }
}

async function loadDecisionRecallWorldbookContent(scanText: string, signal?: AbortSignal | null): Promise<string> {
  const config = getCurrentDecisionRecallWorldbookConfig_ACU() as unknown as Record<string, any>;
  if (config.source === 'manual' && (!Array.isArray(config.manualSelection) || config.manualSelection.length === 0)) return '';
  const settings = readSettings() as Record<string, any> | null;
  const currentPrefix = settings?.dataIsolationEnabled ? getIsolationCommentPrefix(settings?.dataIsolationCode) : '';
  const bookNames = await resolveDecisionRecallBookNames(config);
  if (bookNames.length === 0) return '';

  const scanLower = String(scanText || '').toLowerCase();
  const enabledMap: Record<string, any> = config.enabledEntries && typeof config.enabledEntries === 'object' ? config.enabledEntries : {};
  const hasAnySelection = Object.keys(enabledMap).length > 0;
  const parts: string[] = [];

  for (const bookName of bookNames) {
    if (signal?.aborted) return '';
    let entries: any[];
    try {
      entries = await getWorldbookEntries(bookName) as any[];
    } catch {
      continue;
    }
    const list = enabledMap[bookName];
    const listHasEntries = Array.isArray(list) && list.length > 0;
    for (const entry of entries) {
      if (!entry || entry.enabled === false) continue;
      const comment = String(entry.comment || '');
      const isolationMatch = /^ACU-\[[^\]]+\]-/.exec(comment);
      if (isolationMatch && isolationMatch[0] !== currentPrefix) continue;
      if (isGeneratedWorldbookComment(comment)) continue;
      const uid = Number(entry.uid);
      const explicitSelected = Array.isArray(list) && list.map(Number).includes(uid);
      let selected: boolean;
      if (config.source === 'active') selected = true;
      else if (config.source === 'character') selected = !listHasEntries || explicitSelected;
      else selected = !hasAnySelection || !Array.isArray(list) || explicitSelected;
      if (!selected) continue;

      const constant = entry.type === 'constant' || (entry as any).constant === true;
      let include = constant || (config.source === 'active' && explicitSelected);
      if (!include) {
        const keys = Array.isArray(entry.keys)
          ? entry.keys
          : Array.isArray((entry as any).key) ? (entry as any).key : [];
        include = keys.some((key: unknown) => {
          const text = String(key ?? '').trim().toLowerCase();
          return Boolean(text) && scanLower.includes(text);
        });
      }
      if (!include) continue;
      const content = String(entry.content || '').trim();
      if (content) parts.push(content);
    }
  }
  return parts.join('\n\n');
}

function createDecisionRecallSource(): DecisionRecallSourcePort {
  return {
    loadRows: () => loadRecallRowsFromRuntime(),
    loadLocalRows: () => loadRecallRowsFromRuntime(),
    loadChat: () => readChat(),
    loadCrossfireIndexContent: () => loadCrossfireIndexContent(),
    loadWorldbookContent: (scanText, signal) => loadDecisionRecallWorldbookContent(scanText, signal),
  };
}

export async function runDecisionRecall_ACU(
  options: { userInput: string; settings?: Partial<DecisionRecallSettings_ACU> | null; signal?: AbortSignal | null },
  deps: DecisionRecallDeps = {},
): Promise<DecisionRecallRunResult_ACU> {
  const settings = options.settings ?? currentDecisionRecallSettings();
  const runOptions: DecisionRecallRunOptions = {
    userInput: options.userInput,
    settings,
    signal: options.signal ?? null,
    source: deps.sources ?? createDecisionRecallSource(),
  };
  return runDecisionRecallCore(runOptions, {
    ...deps,
    sources: runOptions.source,
  });
}

// ─── Flight mode ────────────────────────────────────────────────────────────

/** Real sheet key after commit (legacy re-derived the pinyin key for 大总结). */
const FLIGHT_MODE_BIG_SUMMARY_REAL_KEY = 'sheet_da_zong_jie';

function defaultFlightModeState(): FlightModeState {
  return {
    enabled: false,
    enabledAt: 0,
    hiddenRowIds: [],
    bigSummarySheetKey: FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY,
  };
}

function readCurrentFlightModeState(): FlightModeState {
  const chat = readChat();
  const isolationKey = currentIsolationKey();
  try {
    const raw = readFlightModeState(chat, isolationKey);
    return normalizeFlightModeState(raw) ?? defaultFlightModeState();
  } catch {
    return defaultFlightModeState();
  }
}

export function getCurrentFlightModeState_ACU(): FlightModeState {
  return readCurrentFlightModeState();
}

function flightModeConfig(): FlightModeConfig {
  try {
    return createDefaultFlightModeConfig();
  } catch {
    return normalizeFlightModeConfig({});
  }
}

function createTemplateScope(): ChatTemplateScopeService {
  const presets = new TemplatePresetService();
  return new ChatTemplateScopeService(presets, {
    getGlobalTemplate: () => {
      try {
        return readProfileTemplate(getActiveProfileCode());
      } catch {
        return null;
      }
    },
    getGlobalPresetName: () => String((readSettings() as Record<string, any> | null)?.currentTemplatePresetName || ''),
  });
}

function resolveTemplateScope(): { template: TableDatabase; templateStr: string; presetName: string } | null {
  const chat = readChat();
  if (!Array.isArray(chat) || chat.length === 0) return null;
  try {
    const resolved = createTemplateScope().resolveActiveTemplate({ chat, isolationKey: currentIsolationKey() });
    if (!resolved?.template) return null;
    return { template: resolved.template, templateStr: resolved.templateStr, presetName: resolved.presetName };
  } catch (error) {
    logWarn('[飞行模式] 解析当前模板失败:', error);
    return null;
  }
}

function parseFlightTemplateScope(raw: unknown): { template: Record<string, any>; presetName: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const scope = raw as { templateStr?: unknown; presetName?: unknown };
  if (typeof scope.templateStr !== 'string' || !scope.templateStr.trim()) return null;
  try {
    const parsed = JSON.parse(scope.templateStr);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return { template: parsed as Record<string, any>, presetName: String(scope.presetName || '') };
  } catch {
    return null;
  }
}

function findTemplateSheetByName(template: Record<string, any> | null | undefined, name: string): { key: string; sheet: any } | null {
  if (!template || typeof template !== 'object') return null;
  for (const [key, sheet] of Object.entries(template)) {
    if (!key.startsWith('sheet_')) continue;
    if ((sheet as any)?.name === name) return { key, sheet };
  }
  return null;
}

function buildFlightModeBigSummarySheet(chronicleSheet: any, template: Record<string, any>): TableSheet {
  const placement = { position: 'at_depth_as_system', depth: 1000, order: 10010 };
  const orderNumbers = Object.keys(template)
    .filter(key => key.startsWith('sheet_'))
    .map(key => Number(template[key]?.orderNo))
    .filter(Number.isFinite);
  const orderNo = orderNumbers.length > 0 ? Math.max(...orderNumbers) + 1 : 0;
  const exportConfig: any = {
    enabled: true,
    splitByRow: false,
    entryName: FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME,
    entryType: 'constant',
    keywords: '',
    preventRecursion: true,
    injectionTemplate: '<大总结>\n$1\n</大总结>',
    extraIndexEnabled: false,
    extraIndexEntryName: `${FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME}-索引`,
    extraIndexColumns: [],
    extraIndexColumnModes: {},
    extraIndexInjectionTemplate: '',
    entryPlacement: { ...placement },
    extraIndexPlacement: { ...placement },
    fixedEntryPlacement: { ...placement },
    fixedIndexPlacement: { ...placement },
  };
  return {
    uid: FLIGHT_MODE_BIG_SUMMARY_REAL_KEY,
    name: FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME,
    sourceData: {
      note: `大总结是按阶段追加、不可变的历史记录：每一行总结对应一个已完成的纪要阶段，已有行只能读取用于承接上下文，禁止修改或删除。仅当当前仍可见的纪要达到 15 条时才允许新增一行大总结；少于 15 条时禁止新增。新增行必须完整归纳当前纪要表中全部可见纪要，不得只总结最新若干条、不得只抽取重点、不得遗漏会改变整体脉络的事实；必须与此前已有大总结在时间顺序、因果、人物状态与阶段演进上保持逻辑连贯，不得与既有总结矛盾或割裂叙事。新增后系统会隐藏当时已归纳的纪要。不要填写纪要引用范围。`,
      initNode: '无需初始化；当前可见纪要未达到 15 条时，不得以初始化为由插入首行。',
      deleteNode: '禁止删除任何已有大总结。',
      updateNode: '禁止修改任何已有大总结；已有大总结是不可变的历史阶段记录。',
      insertNode: '仅当当前可见纪要达到 15 条时，基于当前纪要表全部可见内容新增一行完整总结，并确保与此前大总结逻辑连贯；少于 15 条时禁止新增。无需写纪要引用范围。',
      ddl: 'CREATE TABLE flight_big_summary ( -- 大总结\n  row_id INTEGER PRIMARY KEY, -- 行号\n  summary_text TEXT NOT NULL -- 总结\n);',
    },
    content: [['row_id', '总结']],
    updateConfig: deepClone(chronicleSheet?.updateConfig || {}) as any,
    exportConfig,
    orderNo,
  };
}

function snapshotChatContainer(chat: any[]): Record<string, any> | null {
  try {
    const container = peekChatScopedConfigContainer(chat) ?? getChatScopedConfigContainer(chat);
    return container ? deepClone(container) : null;
  } catch {
    return null;
  }
}

function restoreChatContainer(chat: any[], snapshot: Record<string, any> | null): void {
  try {
    setChatScopedConfigContainer(chat, snapshot ? deepClone(snapshot) : null);
  } catch {
    // Best-effort rollback only.
  }
}

async function persistChatNow(): Promise<void> {
  await saveChatImmediate();
}

function applyFlightModeTemplateToDatabase(
  database: TableDatabase | null,
  enable: boolean,
  archive: FlightModeArchive | undefined,
  bigSummarySheet: TableSheet | null,
  bigSummaryKey: string,
  chronicleName: string,
): TableDatabase | null {
  if (!database || typeof database !== 'object') return database;
  const next = deepClone(database) as Record<string, any>;
  if (enable) {
    const chronicle = findChronicleSheet(next, chronicleName);
    if (chronicle) {
      chronicle.sheet.exportConfig = {
        ...chronicle.sheet.exportConfig,
        entryType: 'constant',
        extraIndexEnabled: false,
      };
    }
    if (bigSummarySheet && !Object.prototype.hasOwnProperty.call(next, bigSummaryKey)) {
      next[bigSummaryKey] = deepClone(bigSummarySheet);
    }
  } else {
    delete next[bigSummaryKey];
    const chronicle = findChronicleSheet(next, chronicleName);
    if (chronicle && archive?.chronicleExportConfig && typeof archive.chronicleExportConfig === 'object') {
      chronicle.sheet.exportConfig = deepClone(archive.chronicleExportConfig) as any;
    }
    for (const key of Object.keys(next)) {
      if (!key.startsWith('sheet_')) continue;
      if (next[key]?.name === FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME) delete next[key];
    }
  }
  return next as TableDatabase;
}

function setRuntimeDatabase(database: TableDatabase | null): void {
  if (!database) return;
  try {
    const runtime = runtimeSafe() as any;
    runtime?.setCurrentDb?.(database);
  } catch {
    // Database refresh is best-effort; template + state remain authoritative.
  }
}

export async function enableFlightMode_ACU(): Promise<FlightModeTransitionResult_ACU> {
  const currentState = readCurrentFlightModeState();
  if (currentState.enabled) return { ok: true, reason: 'already_enabled' };

  const config = flightModeConfig();
  const chat = readChat();
  if (!Array.isArray(chat) || chat.length === 0) return { ok: false, reason: 'template_unavailable' };
  const database = runtimeTableDatabase();
  const chronicleInDb = findChronicleSheet(database, config.chronicleSheetName);
  if (!chronicleInDb) {
    return { ok: false, reason: 'chronicle_not_found', visibleChronicleRowCount: 0 };
  }
  const check = evaluateFlightModeEnable(chronicleInDb.sheet, currentState.hiddenRowIds, config);
  if (!check.canEnable) {
    return { ok: false, reason: check.reason, visibleChronicleRowCount: check.visibleChronicleRowCount };
  }

  const resolved = resolveTemplateScope();
  if (!resolved?.template) return { ok: false, reason: 'template_unavailable' };
  const template = cloneJson(resolved.template) as Record<string, any>;
  const chronicleInTemplate = findTemplateSheetByName(template, config.chronicleSheetName);
  if (!chronicleInTemplate) {
    return { ok: false, reason: 'chronicle_not_found', visibleChronicleRowCount: check.visibleChronicleRowCount };
  }
  if (findTemplateSheetByName(template, FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME)) {
    return { ok: false, reason: 'big_summary_sheet_key_conflict', visibleChronicleRowCount: check.visibleChronicleRowCount };
  }

  const originalExportConfig = deepClone(chronicleInTemplate.sheet.exportConfig);
  chronicleInTemplate.sheet.exportConfig = {
    ...chronicleInTemplate.sheet.exportConfig,
    entryType: 'constant',
    extraIndexEnabled: false,
  };
  const bigSummarySheet = buildFlightModeBigSummarySheet(chronicleInTemplate.sheet, template);
  template[FLIGHT_MODE_BIG_SUMMARY_REAL_KEY] = bigSummarySheet;

  const originalContainer = snapshotChatContainer(chat);
  const isolationKey = currentIsolationKey();
  const scope = createTemplateScope();
  const previousScopeState = scope.getScopeState(chat, isolationKey);
  const committed = scope.setChatOverride(chat, isolationKey, {
    template: template as unknown as TableDatabase,
    presetName: resolved.presetName,
    source: 'flight_mode_enable',
  }, { save: false });
  if (!committed) return { ok: false, reason: 'commit_failed' };
  try {
    await persistChatNow();
  } catch (error) {
    restoreChatContainer(chat, originalContainer);
    return { ok: false, reason: 'commit_failed', error: error instanceof Error ? error.message : String(error) };
  }

  const enabledTemplateStr = resolveTemplateScope()?.templateStr || JSON.stringify(template);
  const archive: FlightModeArchive = {
    chronicleExportConfig: originalExportConfig,
    templateScope: { templateStr: JSON.stringify(deepClone(resolved.template)), presetName: resolved.presetName },
    templateScopeWasAbsent: previousScopeState === null,
    enabledTemplateStr,
  };
  const nextState: FlightModeState = {
    enabled: true,
    enabledAt: Date.now(),
    hiddenRowIds: [...(currentState.hiddenRowIds || [])],
    bigSummarySheetKey: FLIGHT_MODE_BIG_SUMMARY_REAL_KEY,
    archive,
  };
  const nextDb = applyFlightModeTemplateToDatabase(
    database, true, archive, bigSummarySheet, FLIGHT_MODE_BIG_SUMMARY_REAL_KEY, config.chronicleSheetName,
  );
  try {
    if (!writeFlightModeState(chat, isolationKey, nextState)) throw new Error('飞行模式状态写入失败。');
    await persistChatNow();
  } catch (error) {
    restoreChatContainer(chat, originalContainer);
    try { await persistChatNow(); } catch { /* best-effort rollback */ }
    return { ok: false, reason: 'state_persist_failed', error: error instanceof Error ? error.message : String(error) };
  }
  setRuntimeDatabase(nextDb);
  return { ok: true, visibleChronicleRowCount: check.visibleChronicleRowCount };
}

export async function disableFlightMode_ACU(options: { confirmTemplateScopeChange?: boolean } = {}): Promise<FlightModeTransitionResult_ACU> {
  const currentState = readCurrentFlightModeState();
  if (!currentState.enabled) return { ok: true, reason: 'already_disabled' };

  const config = flightModeConfig();
  const chat = readChat();
  if (!Array.isArray(chat) || chat.length === 0) return { ok: false, reason: 'restore_archive_missing' };
  const archive = currentState.archive;
  let restore = parseFlightTemplateScope(archive?.templateScope);
  let restorePresetName = restore?.presetName || '';
  let restoreTemplate = restore?.template || null;
  if (!restoreTemplate) {
    const current = resolveTemplateScope();
    if (!current) {
      return {
        ok: false,
        reason: 'restore_archive_missing',
        error: '飞行模式缺少可验证的启用前模板归档，无法安全恢复纪要配置并删除大总结表。',
      };
    }
    restoreTemplate = cloneJson(current.template) as Record<string, any>;
    delete restoreTemplate[FLIGHT_MODE_BIG_SUMMARY_REAL_KEY];
    const chronicle = findTemplateSheetByName(restoreTemplate, config.chronicleSheetName);
    if (chronicle && archive?.chronicleExportConfig && typeof archive.chronicleExportConfig === 'object') {
      chronicle.sheet.exportConfig = deepClone(archive.chronicleExportConfig);
    }
    for (const key of Object.keys(restoreTemplate)) {
      if (!key.startsWith('sheet_')) continue;
      if (restoreTemplate[key]?.name === FLIGHT_MODE_BIG_SUMMARY_SHEET_NAME) delete restoreTemplate[key];
    }
    restorePresetName = current.presetName;
  }

  const currentTemplateStr = resolveTemplateScope()?.templateStr;
  const enabledTemplateStr = String(archive?.enabledTemplateStr || '');
  if (enabledTemplateStr && currentTemplateStr && enabledTemplateStr !== currentTemplateStr && !options.confirmTemplateScopeChange) {
    return { ok: false, reason: 'template_scope_changed' };
  }

  const originalContainer = snapshotChatContainer(chat);
  const isolationKey = currentIsolationKey();
  const scope = createTemplateScope();
  const committed = scope.setChatOverride(chat, isolationKey, {
    template: restoreTemplate as TableDatabase,
    presetName: restorePresetName,
    source: 'flight_mode_disable',
  }, { save: false });
  if (!committed) return { ok: false, reason: 'commit_failed' };
  try {
    await persistChatNow();
  } catch (error) {
    restoreChatContainer(chat, originalContainer);
    return { ok: false, reason: 'commit_failed', error: error instanceof Error ? error.message : String(error) };
  }

  const bigSummaryKey = currentState.bigSummarySheetKey || FLIGHT_MODE_BIG_SUMMARY_REAL_KEY;
  try {
    const disabledState: FlightModeState = {
      enabled: false,
      enabledAt: 0,
      hiddenRowIds: [],
      bigSummarySheetKey: bigSummaryKey,
    };
    if (!writeFlightModeState(chat, isolationKey, disabledState)) throw new Error('飞行模式状态写入失败。');
    await persistChatNow();
  } catch (error) {
    restoreChatContainer(chat, originalContainer);
    try { await persistChatNow(); } catch { /* best-effort rollback */ }
    return { ok: false, reason: 'state_persist_failed', error: error instanceof Error ? error.message : String(error) };
  }
  const database = runtimeTableDatabase();
  const nextDb = applyFlightModeTemplateToDatabase(
    database, false, archive, null, bigSummaryKey, config.chronicleSheetName,
  );
  setRuntimeDatabase(nextDb);
  return { ok: true };
}

// ─── Content optimization marker lookup ─────────────────────────────────────

export function getLastOptimizedMessageIndex_ACU(): number {
  const chat = readChat();
  let latestIndex = -1;
  let latestTimestamp = -1;
  for (let i = 0; i < chat.length; i += 1) {
    const msg = chat[i];
    if (!isAiFloor(msg)) continue;
    const extra = (msg as any)?.extra || {};
    const ts = Number(extra._acu_last_optimized_at || 0);
    if (extra._acu_original_content && ts >= latestTimestamp) {
      latestTimestamp = ts;
      latestIndex = i;
    }
  }
  return latestIndex;
}
