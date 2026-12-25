/**
 * ui-bridge/v3-extra-facades.ts — Additional strongly typed facades, constants,
 * and structural types required by `presentation-v3/` components after removing
 * direct legacy imports from `shared/`, `data/`, `service/`, and `presentation/`.
 *
 * 100% backed by `vnext/core`, `vnext/domain`, and `ui-bridge/*`.
 * Zero legacy imports, zero global mutable business singletons, zero `any`.
 */

import { mapWithBoundedConcurrency } from '../core/concurrency';
import type { WorldbookEntryRecord } from '../core/contracts';
import { isSheetKey, type TableCellValue, type TableSheet } from '../core/table-model';
import { estimateTextTokens } from '../domain/ai/token-trimmer';
import type { ApiPresetConfig, FeaturePresetRole } from '../domain/contracts';
import type { TokenSavingsSettings } from '../domain/m5-contracts';
import {
  DEFAULT_AUDIT_SYSTEM_PROMPT,
  DEFAULT_COMPRESSION_SYSTEM_PROMPT,
  normalizeTokenSavingsSettings,
  parseAuditVerdict,
} from '../domain/optimization/token-savings';
import { isDatabaseGeneratedEntry } from '../domain/worldbook/comment-meta';
import type { DecisionRecallProvider } from './constants';
import { getUiBridge, getUiLogger, readSectionFromSettings, writeSectionToSettings } from './runtime-context';
import { readTokenSavingsSettings } from './v3-facades';

// ─── Logging Facades ────────────────────────────────────────────────────────

function formatLogArgs(args: readonly unknown[]): [string, ...unknown[]] {
  if (args.length === 0) return [''];
  const [first, ...rest] = args;
  return [typeof first === 'string' ? first : String(first), ...rest];
}

/**
 * Writes an error message through the bound UI logger.
 */
export function logError(...args: unknown[]): void {
  const [message, ...rest] = formatLogArgs(args);
  getUiLogger().error(message, ...rest);
}

/**
 * Writes a warning message through the bound UI logger.
 */
export function logWarn(...args: unknown[]): void {
  const [message, ...rest] = formatLogArgs(args);
  getUiLogger().warn(message, ...rest);
}

/**
 * Writes a debug message through the bound UI logger.
 */
export function logDebug(...args: unknown[]): void {
  const [message, ...rest] = formatLogArgs(args);
  getUiLogger().debug(message, ...rest);
}

// ─── Feature Gate & Settings Facades ────────────────────────────────────────

export interface FeatureGateSettingsSnapshot {
  readonly continuationPageEnabled: boolean;
  readonly summaryVectorIndexModeDefault: boolean;
  readonly decisionRecallSettings: unknown;
}

/**
 * Reads the authoritative feature-gate flags from the bound runtime settings.
 */
export function readFeatureGateSettings(): FeatureGateSettingsSnapshot {
  const bridge = getUiBridge();
  const continuationRaw = readSectionFromSettings<unknown>('continuationSettings', undefined);
  const continuationObj =
    continuationRaw && typeof continuationRaw === 'object' && !Array.isArray(continuationRaw)
      ? (continuationRaw as Record<string, unknown>)
      : undefined;
  const continuationPageEnabled =
    typeof continuationObj?.['enabled'] === 'boolean'
      ? continuationObj['enabled']
      : readSectionFromSettings<unknown>('continuationPageEnabled', true) !== false;
  const globalVectorDefault = bridge?.runtime.services.settings.getSnapshot().globalMeta.summaryVectorIndexModeGlobal;
  const summaryVectorIndexModeDefault =
    typeof globalVectorDefault === 'boolean'
      ? globalVectorDefault
      : readSectionFromSettings<unknown>('summaryVectorIndexModeDefault', false) === true;
  const decisionRecallSettings = readSectionFromSettings<unknown>('decisionRecallSettings', undefined);
  return {
    continuationPageEnabled,
    summaryVectorIndexModeDefault,
    decisionRecallSettings,
  };
}

export interface SettingsWriteSyncResult {
  readonly ok: boolean;
  readonly message?: string;
}

// Runtime-scoped pending token-savings overlay so synchronous callers see their
// just-written patch immediately while `ISettingsDomain.withWrite` persists async.
const pendingTokenSavingsByRuntime = new WeakMap<object, TokenSavingsSettings>();

/**
 * Reads the effective token-savings settings, including any in-flight write
 * queued on the currently bound runtime instance.
 */
export function readTokenSavingsSettingsLive(): TokenSavingsSettings {
  const bridge = getUiBridge();
  if (bridge) {
    const pending = pendingTokenSavingsByRuntime.get(bridge.runtime);
    if (pending) {
      return pending;
    }
  }
  return readTokenSavingsSettings();
}

/**
 * Updates `tokenSavings` on the active profile settings via `ISettingsDomain.withWrite`.
 * Returns synchronously with `{ ok, message }` for UI toggle handlers.
 */
export function writeTokenSavingsSettingsSection(
  next: TokenSavingsSettings,
): SettingsWriteSyncResult {
  const bridge = getUiBridge();
  if (!bridge) {
    return { ok: false, message: '运行时未初始化，设置未保存。' };
  }
  const normalized = normalizeTokenSavingsSettings(next);
  const runtimeKey = bridge.runtime;
  pendingTokenSavingsByRuntime.set(runtimeKey, normalized);
  void writeSectionToSettings<TokenSavingsSettings>(
    'tokenSavings',
    () => normalized,
    normalized,
  )
    .catch((error: unknown) => {
      getUiLogger().warn('[ui-bridge] 保存 tokenSavings 设置失败:', error);
    })
    .finally(() => {
      if (pendingTokenSavingsByRuntime.get(runtimeKey) === normalized) {
        pendingTokenSavingsByRuntime.delete(runtimeKey);
      }
    });
  return { ok: true };
}

// ─── Decision Gate & Decision Recall Defaults ───────────────────────────────

export const DEFAULT_DECISION_MODEL = '~typesafe/jev-latest';
export const DEFAULT_SILICONFLOW_DECISION_MODEL = 'SemIf';
export const DEFAULT_DECISION_THRESHOLD = 50;

export const DECISION_RECALL_FIXED_RECENT_COUNT = 5;
export const DECISION_RECALL_BATCH_SIZE = 20;
export const DECISION_RECALL_MAX_TOTAL = 50;
export const DECISION_RECALL_MAX_COUNT = DECISION_RECALL_MAX_TOTAL - DECISION_RECALL_FIXED_RECENT_COUNT;
export const DEFAULT_DECISION_RECALL_COUNT = 20;
export const DECISION_RECALL_CONTEXT_AI_FLOORS = 2;
export const DECISION_RECALL_MAX_CONTEXT_AI_FLOORS = 10;
export const DECISION_RECALL_CONCURRENCY = 3;
export const DECISION_RECALL_MAX_CONCURRENCY = 100;
export const DECISION_RECALL_MAX_BATCH_SIZE = 50;
export const DEFAULT_DECISION_RECALL_JUDGE_RUNS = 1;
export const DECISION_RECALL_MAX_JUDGE_RUNS = 10;
export const DEFAULT_DECISION_RECALL_MAX_RETRIES = 2;
export const DECISION_RECALL_MAX_RETRIES_LIMIT = 5;
export const DECISION_RECALL_TIMEOUT_MS = 60_000;
export const AIHUBMIX_DECISION_API_URL = 'https://aihubmix.com/v1/systemone';
export const DEFAULT_AIHUBMIX_DECISION_MODEL = 'jev-latest';
export const DECISION_RECALL_INPUT_PLACEHOLDER = '$8';
export const DECISION_RECALL_CODES_PLACEHOLDER = '{{recall}}';

export const DEFAULT_DECISION_RECALL_DIRECTIVE = [
  '以下是用户的本轮输入：',
  '<本轮用户输入>',
  DECISION_RECALL_INPUT_PLACEHOLDER,
  '</本轮用户输入>',
  '',
  '以下编码是与本轮剧情相关的既定事实记忆的索引编码，按时间先后排列。请参考这些过去的记忆保持剧情连续性，不要在正文里直接引用编码：',
  DECISION_RECALL_CODES_PLACEHOLDER,
].join('\n');

export type { DecisionRecallProvider };

export type DecisionRecallWorldbookSource = 'character' | 'manual' | 'active';

export interface DecisionRecallWorldbookConfig {
  source: DecisionRecallWorldbookSource;
  manualSelection: string[];
  enabledEntries: Record<string, number[]>;
}

const VALID_RECALL_WORLDBOOK_SOURCES: ReadonlySet<string> = new Set<string>([
  'character',
  'manual',
  'active',
]);

const recallWorldbookConfigByRuntime = new WeakMap<object, Map<string, DecisionRecallWorldbookConfig>>();

function getRecallWorldbookConfigMap(runtime: object): Map<string, DecisionRecallWorldbookConfig> {
  let map = recallWorldbookConfigByRuntime.get(runtime);
  if (!map) {
    map = new Map<string, DecisionRecallWorldbookConfig>();
    recallWorldbookConfigByRuntime.set(runtime, map);
  }
  return map;
}

function normalizeRecallWorldbookConfig(raw: unknown): DecisionRecallWorldbookConfig {
  const sourceRecord = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const rawSource = typeof sourceRecord['source'] === 'string' ? sourceRecord['source'] : '';
  const source: DecisionRecallWorldbookSource = VALID_RECALL_WORLDBOOK_SOURCES.has(rawSource)
    ? (rawSource as DecisionRecallWorldbookSource)
    : 'active';
  const rawManual = sourceRecord['manualSelection'];
  const manualSelection = Array.isArray(rawManual)
    ? rawManual.filter((item): item is string => typeof item === 'string')
    : [];
  const rawEnabled = sourceRecord['enabledEntries'];
  const enabledEntries: Record<string, number[]> = {};
  if (rawEnabled && typeof rawEnabled === 'object' && !Array.isArray(rawEnabled)) {
    for (const [key, value] of Object.entries(rawEnabled as Record<string, unknown>)) {
      if (Array.isArray(value)) {
        enabledEntries[key] = value.filter((item): item is number => typeof item === 'number' && Number.isFinite(item));
      }
    }
  }
  return { source, manualSelection, enabledEntries };
}

function resolveRecallCharacterKey(host: {
  getCharacterAvatar?: () => string | null;
  getCharacterId: () => string | null;
}): string {
  const avatar = typeof host.getCharacterAvatar === 'function' ? host.getCharacterAvatar() : null;
  const charId = host.getCharacterId();
  return String(avatar || charId || '').trim() || '__default__';
}

/**
 * Returns the active character's decision-recall worldbook selection config,
 * persisted under `sections.characterSettings[charKey].decisionRecallWorldbookConfig`
 * (kept strictly separate from form-fill's `worldbookConfig`), with read-only
 * fallback to legacy `chatId` keys.
 */
export function getCurrentDecisionRecallWorldbookConfig(): DecisionRecallWorldbookConfig {
  const bridge = getUiBridge();
  if (!bridge) {
    const saved = readSectionFromSettings<unknown>('decisionRecallWorldbookConfig', undefined);
    return normalizeRecallWorldbookConfig(saved);
  }
  const runtimeMap = getRecallWorldbookConfigMap(bridge.runtime);
  const host = bridge.runtime.services.host;
  const charKey = resolveRecallCharacterKey(host);
  const legacyChatKey = String(host.getChatId() ?? '').trim();
  const existing = runtimeMap.get(charKey);
  const rawCharSettings = readSectionFromSettings<unknown>('characterSettings', undefined);
  const charSettings = rawCharSettings && typeof rawCharSettings === 'object' && !Array.isArray(rawCharSettings)
    ? (rawCharSettings as Record<string, unknown>)
    : {};
  const existingCharEntry = charSettings[charKey] && typeof charSettings[charKey] === 'object' && !Array.isArray(charSettings[charKey])
    ? (charSettings[charKey] as Record<string, unknown>)
    : null;

  if (existing && existingCharEntry && existingCharEntry['decisionRecallWorldbookConfig'] !== undefined) {
    return existing;
  }

  if (existingCharEntry && existingCharEntry['decisionRecallWorldbookConfig'] !== undefined) {
    const normalized = normalizeRecallWorldbookConfig(existingCharEntry['decisionRecallWorldbookConfig']);
    runtimeMap.set(charKey, normalized);
    return normalized;
  }

  const legacyChatEntry =
    legacyChatKey
    && legacyChatKey !== charKey
    && charSettings[legacyChatKey]
    && typeof charSettings[legacyChatKey] === 'object'
    && !Array.isArray(charSettings[legacyChatKey])
      ? (charSettings[legacyChatKey] as Record<string, unknown>)
      : null;

  const fallbackSaved =
    legacyChatEntry?.['decisionRecallWorldbookConfig']
    ?? readSectionFromSettings<unknown>('decisionRecallWorldbookConfig', undefined);
  return normalizeRecallWorldbookConfig(fallbackSaved);
}

/**
 * Persists the current decision-recall worldbook config back into
 * `sections.characterSettings[charKey].decisionRecallWorldbookConfig`.
 */
export async function saveDecisionRecallWorldbookConfig(
  cfg: DecisionRecallWorldbookConfig,
): Promise<boolean> {
  const bridge = getUiBridge();
  if (!bridge) return false;
  const charKey = resolveRecallCharacterKey(bridge.runtime.services.host);
  const normalized = normalizeRecallWorldbookConfig(cfg);
  getRecallWorldbookConfigMap(bridge.runtime).set(charKey, normalized);
  return writeSectionToSettings<Record<string, unknown>>(
    'characterSettings',
    current => {
      const base = current && typeof current === 'object' && !Array.isArray(current)
        ? { ...current }
        : {};
      const entry = base[charKey] && typeof base[charKey] === 'object' && !Array.isArray(base[charKey])
        ? { ...(base[charKey] as Record<string, unknown>) }
        : {};
      entry['decisionRecallWorldbookConfig'] = normalized;
      base[charKey] = entry;
      return base;
    },
    {},
  );
}

// ─── API Preset Validation & Extra Prompt Keys ──────────────────────────────

export const DEFAULT_UNIQUE_SESSION_HEADER_NAME = 'x-unbirthdb-session';

const RESERVED_UNIQUE_SESSION_HEADER_NAMES: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'host',
  'content-type',
  'content-length',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-goog-api-key',
  'x-csrf-token',
  'csrf-token',
  'anthropic-version',
  'anthropic-dangerous-direct-browser-access',
]);

/**
 * Validates a custom unique session header name (empty string is allowed).
 */
export function isValidUniqueSessionHeaderName(value: unknown): boolean {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return true;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(trimmed)) return false;
  return !RESERVED_UNIQUE_SESSION_HEADER_NAMES.has(trimmed.toLowerCase());
}

/**
 * Parses a positive integer context limit token count, or returns `undefined`.
 */
export function normalizeContextLimitTokens(value: unknown): number | undefined {
  if (typeof value === 'boolean') return undefined;
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw < 1) return undefined;
  return Math.floor(raw);
}

export const EXTRA_PROMPT_KIND_KEYS = ['scopeGuard', 'safetyReview'] as const;
export type ExtraPromptKind = (typeof EXTRA_PROMPT_KIND_KEYS)[number];

export interface ApiConnectionTestResult {
  ok: boolean;
  elapsedMs: number;
  reply?: string;
  note?: string;
  status?: number;
  error?: string;
}

// ─── API Call Log Types ─────────────────────────────────────────────────────

export type ApiCallChannel = 'direct' | 'tavern';
export type ApiCallStatus = 'pending' | 'success' | 'error' | 'aborted';
export type ApiCallKind = 'chat' | 'models' | 'embedding' | 'rerank';

export interface ApiCallHeaderEntry {
  name: string;
  value: string;
}

export interface ApiCallToolCall {
  id?: string;
  name: string;
  arguments: string;
}

export interface ApiCallMessageEntry {
  role: string;
  content: string;
  toolCalls?: ApiCallToolCall[];
  toolCallId?: string;
}

export interface ApiCallUsage {
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
}

export interface ApiCallLogEntry {
  id: number;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  status: ApiCallStatus;
  channel: ApiCallChannel;
  kind: ApiCallKind;
  source: string;
  presetName?: string;
  model: string;
  format?: string;
  stream: boolean;
  method: string;
  url: string;
  proxyPath?: string;
  httpStatus?: number;
  requestHeaders: ApiCallHeaderEntry[];
  requestMessages?: ApiCallMessageEntry[];
  requestBodyText?: string;
  responseText?: string;
  reasoningText?: string;
  responseToolCalls?: ApiCallToolCall[];
  responseRawText?: string;
  error?: string;
  usage?: ApiCallUsage;
}

// ─── Agent Worldbook & Favorite Worldbooks Types ────────────────────────────

export type AgentWorldbookControlMode = 'disabled' | 'passive' | 'agent';

export interface PromptSegment {
  role: string;
  content: string;
  deletable: boolean;
  mainSlot?: string;
  isMain?: boolean;
  isMain2?: boolean;
}

export interface FavoriteWorldbookSkillStatus {
  bookName: string;
  exists: boolean;
  candidateCount: number;
  skilledCount: number;
}

// ─── Data Management & Dormant Data Types ───────────────────────────────────

export type MixedStorageCommitAction = 'keep_v2' | 'commit_merge_candidate';

export interface DormantTableEntry {
  sheetKey: string;
  name: string;
  rowCount: number;
  columnCount: number;
  hiddenAtMessageIndex?: number;
  hiddenAtTime?: number;
  sourcePresetName?: string;
  canWake: boolean;
  wakeBlockedReason?: string;
}

// ─── Template Assistant Placeholders ────────────────────────────────────────

export const TEMPLATE_ASSISTANT_REFERENCE_DOCS_PLACEHOLDER = '{{assistant.referenceDocs}}';
export const TEMPLATE_ASSISTANT_PLACEHOLDER_USER_REQUEST = '$1';
export const TEMPLATE_ASSISTANT_PLACEHOLDER_CURRENT_SHEET = '$2';
export const TEMPLATE_ASSISTANT_PLACEHOLDER_ALL_SHEETS = '$3';
export const TEMPLATE_ASSISTANT_PLACEHOLDER_PROTOCOL = '$4';

export interface TemplateAssistantPlaceholderDoc {
  token: string;
  label: string;
  description: string;
  kind: 'data' | 'reference';
}

export const TEMPLATE_ASSISTANT_PLACEHOLDER_DOCS: readonly TemplateAssistantPlaceholderDoc[] = [
  {
    token: TEMPLATE_ASSISTANT_PLACEHOLDER_USER_REQUEST,
    label: '用户输入',
    description: '本轮改表需求原文。删除后 AI 收不到需求，且历史上下文将追加到提示词末尾。',
    kind: 'data',
  },
  {
    token: TEMPLATE_ASSISTANT_PLACEHOLDER_CURRENT_SHEET,
    label: '当前表格结构',
    description: '当前选中表的 sheetKey 与结构快照。',
    kind: 'data',
  },
  {
    token: TEMPLATE_ASSISTANT_PLACEHOLDER_ALL_SHEETS,
    label: '全局表格结构',
    description: '全部表格结构快照、表数量与全局注入配置。',
    kind: 'data',
  },
  {
    token: TEMPLATE_ASSISTANT_PLACEHOLDER_PROTOCOL,
    label: '表格结构协议（规则）',
    description: '表格结构指纹与协议约束。删除后 AI 拿不到结构指纹，草稿校验将失败。',
    kind: 'data',
  },
  {
    token: TEMPLATE_ASSISTANT_REFERENCE_DOCS_PLACEHOLDER,
    label: '语法参考文档',
    description: '两份本地语法文档原文嵌入。删除后系统会自动追加到最后一张 SYSTEM 卡末尾。',
    kind: 'reference',
  },
];

// ─── Continuation Types (Structural Mirror for v3 UI Components) ────────────

export type AgentWritableModule =
  | 'hooks'
  | 'infoGap'
  | 'constraints'
  | 'storyArc'
  | 'chronology'
  | 'webRefs';

export type ContinuationStageSize = 'short' | 'standard' | 'long' | 'custom';
export type ContinuationStoryArcVolumePlan = 'short' | 'medium' | 'long' | 'custom';
export type ContinuationTaskStatus =
  | 'drafting'
  | 'awaiting_outline_review'
  | 'paused'
  | 'running'
  | 'stopping_after_inflight'
  | 'completed'
  | 'abandoned'
  | 'failed';
export type ContinuationStageStatus =
  | 'planning'
  | 'awaiting_review'
  | 'running'
  | 'completed'
  | 'abandoned'
  | 'failed';
export type ContinuationRevisionReason = 'initial' | 'auto_next_stage' | 'manual_replan';
export type ContinuationStopReason =
  | 'manual'
  | 'duration_reached'
  | 'stage_limit_reached'
  | 'outline_validation_failed'
  | 'internal_ai_retry_exhausted'
  | 'generation_retry_exhausted'
  | 'host_input_unavailable'
  | 'api_preset_missing'
  | 'state_invalid'
  | 'chat_changed'
  | 'completed';

export type ContinuationErrorPhase =
  | 'load'
  | 'persist'
  | 'outline_prompt'
  | 'outline_call'
  | 'outline_parse'
  | 'outline_validate'
  | 'turn_prompt'
  | 'turn_call'
  | 'host_send'
  | 'generation_evaluate'
  | 'replan'
  | 'agent_loop'
  | 'agent_delegate'
  | 'agent_persist';

export interface ContinuationError {
  code: string;
  message: string;
  phase: ContinuationErrorPhase;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export interface ContinuationRulePair {
  start: string;
  end: string;
}

export interface ContinuationPromptSegment {
  role: string;
  content: string;
  enabled?: boolean;
  deletable?: boolean;
  pinned?: boolean;
}

export interface ContinuationAgentPrompts {
  main: ContinuationPromptSegment[];
  arcArchitect: ContinuationPromptSegment[];
  maintainer: ContinuationPromptSegment[];
  mainlinePlanner: ContinuationPromptSegment[];
  beatPlanner: ContinuationPromptSegment[];
  reviewer: ContinuationPromptSegment[];
  finalReviewer: ContinuationPromptSegment[];
  webResearcher: ContinuationPromptSegment[];
  instructionComposer: ContinuationPromptSegment[];
  requirementsMaintainer: ContinuationPromptSegment[];
}

export type ContinuationAgentApiPresetRole =
  | 'main'
  | 'outline'
  | 'arcArchitect'
  | 'maintainer'
  | 'mainlinePlanner'
  | 'beatPlanner'
  | 'reviewer'
  | 'finalReviewer'
  | 'webResearcher'
  | 'instructionComposer'
  | 'requirementsMaintainer';

export interface ContinuationAgentApiPresetChoice {
  mode: 'inherit' | 'current' | 'fixed';
  presetName: string;
}

export type ContinuationAgentApiPresets = Record<
  ContinuationAgentApiPresetRole,
  ContinuationAgentApiPresetChoice
>;

export interface ContinuationWorkflowSettings {
  autoFixEnabled: boolean;
  autoFixMaxAttempts: number;
  reviseLimit: number;
  repairMaxExtraReads: number;
}

export interface ContinuationFinalReviewSettings {
  enabled: boolean;
  readTokenBudget: number | string;
  maxExtraReads: number;
}

export type ContinuationWebSearchProvider = 'duckduckgo' | 'serper' | 'tavily' | 'searxng';

export interface ContinuationWebResearchSources {
  moegirl: boolean;
  wikipediaZh: boolean;
  wikipediaEn: boolean;
  baidu: boolean;
}

export interface ContinuationWebResearchSettings {
  enabled: boolean;
  sources: ContinuationWebResearchSources;
  searchProvider: ContinuationWebSearchProvider;
  searxngBaseUrl: string;
  maxToolRounds: number;
  maxPages: number;
  pageCharLimit: number;
  blockedDomains: string;
}

export type StageTurnPacing = 'setup' | 'pressure' | 'turn' | 'cooldown';
export type StageTurnFunction =
  | 'daily_bond'
  | 'daily_world'
  | 'recovery'
  | 'preparation'
  | 'training'
  | 'economy'
  | 'side_thread'
  | 'conflict'
  | 'reveal'
  | 'payoff'
  | 'transition';
export type StageTurnMainlineDelta = 'hold' | 'micro' | 'step' | 'milestone';
export type StageTurnTimeAdvance =
  | 'continuous'
  | 'same_day'
  | 'overnight'
  | 'days'
  | 'weeks'
  | 'months'
  | 'years';
export type StageTempo = 'buildup' | 'mixed' | 'surge' | 'aftermath';
export type StageRole = 'setup' | 'development' | 'escalation' | 'turn' | 'payoff' | 'aftermath';
export type StageTurnSoftField = 'function' | 'mainlineDelta' | 'timeAdvance';

export interface StageTurn {
  id: string;
  goal: string;
  pacing: StageTurnPacing;
  function?: StageTurnFunction;
  mainlineDelta?: StageTurnMainlineDelta;
  timeAdvance?: StageTurnTimeAdvance;
  timeAnchor?: string;
  inferred?: StageTurnSoftField[];
}

export interface StageNode {
  id: string;
  title: string;
  goal: string;
  suggestedTurns: number;
  turns: StageTurn[];
}

export interface StageOutline {
  schemaVersion: 1;
  title: string;
  goal: string;
  role?: StageRole;
  timeSpanGoal?: string;
  tempo: StageTempo;
  totalTurns: number;
  nodes: StageNode[];
}

export interface ContinuationAgentRunBudgetSettings {
  maxIterations: number;
  maxDelegations: number;
  maxSameAgent: number;
  maxConcurrent: number;
  maxReads: number;
  maxExtraReads: number;
}

export interface ContinuationSettings {
  stageSize: ContinuationStageSize;
  customTurnMin: number | null;
  customTurnMax: number | null;
  storyArcVolumePlan: ContinuationStoryArcVolumePlan;
  customStoryArcVolumeCount: number | null;
  outlinePreview: boolean;
  autoNextStage: boolean;
  maxAutomaticStages: number;
  loopTags: string;
  loopDelaySeconds: number;
  totalDurationMinutes: number;
  retryDelaySeconds: number;
  generationRetryLimit: number;
  internalAiRetryLimit: number;
  minGenerationTokens: number;
  maxConsecutivePressureTurns: number;
  storyWindowFloors: number;
  agentHistoryTokenBudget: number;
  storyTailFloors: number;
  agentReadTokenBudget: number | string;
  agentReadFallbackTokens: number;
  finalReview: ContinuationFinalReviewSettings;
  workflow: ContinuationWorkflowSettings;
  webResearch: ContinuationWebResearchSettings;
  contextExtractRules: ContinuationRulePair[];
  contextExcludeRules: ContinuationRulePair[];
  agentRunBudget: ContinuationAgentRunBudgetSettings;
  apiPresetMode: 'current' | 'fixed';
  fixedApiPresetName: string;
  promptCacheEnabled: boolean;
  agentApiPresets: ContinuationAgentApiPresets;
  outlinePrompt: ContinuationPromptSegment[];
  agentPrompts: ContinuationAgentPrompts;
  promptForceDefaultVersion?: string;
}

export type ContinuationPromptKind =
  | 'outline'
  | 'agent_main'
  | 'agent_arc'
  | 'agent_maintainer'
  | 'agent_mainline'
  | 'agent_beat'
  | 'agent_reviewer'
  | 'agent_final_reviewer'
  | 'agent_web_researcher'
  | 'agent_instruction_composer'
  | 'agent_requirements_maintainer';

export interface ContinuationProgressAdjustment {
  revision: number;
  completedTurns: number;
  timelineOffset: number;
  messageIndex: number;
  reason: string;
}

export interface StageRevision {
  revision: number;
  createdAt: number;
  reason: ContinuationRevisionReason;
  replanInstruction: string;
  frozen: boolean;
  outline: StageOutline;
}

export interface ContinuationTimelineEntry {
  id: string;
  at: number;
  kind:
    | 'task_created'
    | 'outline_ready'
    | 'turn_sent'
    | 'turn_completed'
    | 'turn_retry'
    | 'stage_completed'
    | 'paused'
    | 'stopped'
    | 'failed';
  stageId?: string;
  revision?: number;
  nodeId?: string;
  turnId?: string;
  attemptId?: string;
  messageIndex?: number;
  messageId?: string | number;
  messageFingerprint?: string;
  errorCode?: string;
}

export interface TurnAttemptIdentity {
  chatIdentity: string;
  taskId: string;
  stageId: string;
  revision: number;
  nodeId: string;
  turnId: string;
  attemptId: string;
}

export interface ContinuationHostGenerationCapture {
  capturedAt: number;
  capturedChatLength: number;
  capturedAiFloorCount: number;
  generationSeq: number | null;
  instructionIndex?: number;
  instructionFingerprint?: string;
  boundaryFingerprint?: string;
}

export interface ContinuationPendingHostTurn {
  identity: TurnAttemptIdentity;
  capture: ContinuationHostGenerationCapture;
  retryCount: number;
  status: 'awaiting_generation' | 'retry_ready' | 'exhausted';
  evaluationSettings?: Pick<
    ContinuationSettings,
    'loopTags' | 'retryDelaySeconds' | 'minGenerationTokens' | 'generationRetryLimit'
  >;
}

export interface ContinuationStage {
  stageId: string;
  stageNumber: number;
  status: ContinuationStageStatus;
  activeRevision: number;
  revisions: StageRevision[];
  activeNodeIndex: number;
  activeTurnIndex: number;
  completedTurns: number;
  progressAdjustments?: ContinuationProgressAdjustment[];
}

export interface ContinuationTask {
  taskId: string;
  originInstruction: string;
  status: ContinuationTaskStatus;
  createdAt: number;
  updatedAt: number;
  runStartedAt: number | null;
  deadlineAt: number | null;
  runStageCount: number;
  stageBudgetBaseCount?: number;
  activeStageId: string | null;
  stages: ContinuationStage[];
  timeline: ContinuationTimelineEntry[];
  stopReason: ContinuationStopReason | null;
  lastError: ContinuationError | null;
  pendingHostTurn?: ContinuationPendingHostTurn | null;
  progressSelections?: { stageId: string; messageIndex: number; timelineOffset: number }[];
}

export type AgentSessionEventKind =
  | 'run_started'
  | 'run_resumed'
  | 'user_message'
  | 'thought'
  | 'main_action'
  | 'protocol_retry'
  | 'tool_read'
  | 'delegation'
  | 'outline_op'
  | 'handoff'
  | 'finalize'
  | 'block'
  | 'run_failed'
  | 'run_completed';

export type AgentSessionEntryStatus = 'running' | 'done' | 'failed';

export interface AgentSessionEntry {
  id: number;
  at: number;
  kind: AgentSessionEventKind;
  title: string;
  detail: string;
  agentName: string;
  ok: boolean;
  status: AgentSessionEntryStatus;
}

// ─── Worldbook Placeholder Classification Facades ───────────────────────────

export const EXTERNAL_CUSTOM_TABLE_EXPORT_MARKER_VERSION = 1;
const EXTERNAL_CUSTOM_TABLE_MARKER_PATTERN = /<!--\s*ACU_CUSTOM_TABLE_EXPORT_V1\s+({[\s\S]*?})\s*-->/;
const VALID_EXPORT_MARKER_ROLES: ReadonlySet<string> = new Set([
  'main',
  'row',
  'header',
  'wrapper_before',
  'wrapper_after',
  'index',
]);

export interface ExternalCustomTableExportMarker {
  version: 1;
  kind: 'custom_table_export';
  sheetKey: string;
  tableName: string;
  entryName: string;
  role: 'main' | 'row' | 'header' | 'wrapper_before' | 'wrapper_after' | 'index';
  rowIndex?: number;
}

/**
 * Parses an `ACU_CUSTOM_TABLE_EXPORT_V1` marker comment attached to an exported worldbook entry.
 */
export function parseExternalCustomTableExportMarker(
  comment: unknown,
): ExternalCustomTableExportMarker | null {
  const match = String(comment ?? '').match(EXTERNAL_CUSTOM_TABLE_MARKER_PATTERN);
  if (!match || !match[1]) return null;
  try {
    const raw: unknown = JSON.parse(match[1]);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const value = raw as Record<string, unknown>;
    const role = String(value['role'] ?? '');
    if (
      value['version'] !== EXTERNAL_CUSTOM_TABLE_EXPORT_MARKER_VERSION
      || value['kind'] !== 'custom_table_export'
      || !VALID_EXPORT_MARKER_ROLES.has(role)
    ) {
      return null;
    }
    const sheetKey = value['sheetKey'];
    const tableName = value['tableName'];
    const entryName = value['entryName'];
    if (
      typeof sheetKey !== 'string' || !sheetKey.trim()
      || typeof tableName !== 'string' || !tableName.trim()
      || typeof entryName !== 'string' || !entryName.trim()
    ) {
      return null;
    }
    const rowIndex = Number(value['rowIndex']);
    return {
      version: 1,
      kind: 'custom_table_export',
      sheetKey: sheetKey.trim(),
      tableName: tableName.trim(),
      entryName: entryName.trim(),
      role: role as ExternalCustomTableExportMarker['role'],
      ...(Number.isInteger(rowIndex) && rowIndex > 0 ? { rowIndex } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Determines whether a raw worldbook entry is database-maintained (delegating
 * prefix/metadata recognition to `vnext/domain/worldbook/comment-meta`).
 */
export function isDatabaseGeneratedLorebookEntry(entry: {
  comment?: unknown;
  name?: unknown;
  keys?: unknown;
  raw?: unknown;
}): boolean {
  const rawComment = String(entry.comment ?? entry.name ?? '').trim().replace(/^ACU-\[[^\]]+\]-/, '');
  if (rawComment.startsWith('外部导入-')) return false;
  const cleanedComment = String(entry.comment ?? entry.name ?? '')
    .replace(EXTERNAL_CUSTOM_TABLE_MARKER_PATTERN, '')
    .trim()
    .replace(/^ACU-\[[^\]]+\]-/, '');
  if (!cleanedComment || cleanedComment.startsWith('TavernDB-ACU-AgentGreenlight')) return false;
  if (
    cleanedComment.startsWith('TavernDB-ACU-AgentWorldbookConfig')
    || cleanedComment.startsWith('TavernDB-ACU-AgentWorldbookSnapshot')
    || cleanedComment.startsWith('TavernDB-ACU-AgentFinalGenerationGreenlights')
    || cleanedComment.startsWith('重要人物条目')
    || cleanedComment.startsWith('总结条目')
    || cleanedComment.startsWith('小总结条目')
  ) {
    return true;
  }
  const keys = Array.isArray(entry.keys)
    ? entry.keys.filter((k): k is string => typeof k === 'string')
    : [];
  const rawObj = entry.raw && typeof entry.raw === 'object' && !Array.isArray(entry.raw)
    ? (entry.raw as Record<string, unknown>)
    : undefined;
  return isDatabaseGeneratedEntry({
    comment: cleanedComment,
    keys,
    raw: rawObj,
  });
}

// ─── Token Savings Worldbook & Chronicle Facades ────────────────────────────

export type TokenSavingsSource = 'chronicle' | 'worldbook';

export interface TokenSavingsItem {
  id: string;
  label: string;
  original: string;
  blocked?: string;
}

export interface TokenSavingsCandidate {
  text: string;
  before: number;
  after: number;
  estimated: boolean;
}

export interface TokenSavingsPreview {
  item: TokenSavingsItem;
  candidate?: TokenSavingsCandidate;
  skipped?: string;
}

export interface TokenSavingsPresetBinding {
  presetName: string;
  resolved: boolean;
  apiConfig: {
    url: string;
    model: string;
  };
  preset: ApiPresetConfig | null;
}

export interface TokenSavingsPresets {
  compression: TokenSavingsPresetBinding;
  audit: TokenSavingsPresetBinding;
}

export interface ChronicleCompressionScope {
  chatKey: string;
  isolationKey: string;
  sheetKey: string;
  column: string;
}

function isStructuredJsonText(content: string): boolean {
  try {
    const parsed: unknown = JSON.parse(content);
    return parsed !== null && typeof parsed === 'object';
  } catch {
    return false;
  }
}

/**
 * Returns a protection reason string when a worldbook entry contains scripts,
 * template variables, fenced code, or structured JSON and must not be compressed.
 */
export function getWorldbookCompressionBlock(
  label: string,
  content: string,
  automationId?: unknown,
): string | undefined {
  if (
    automationId
    || /^\s*(?:\[(?:initvar|mvu_update)\]|EJS预处理)/i.test(label)
    || /<%|{{|\$\{|(?:^|\n)[^\S\r\n]*(?:`{3,}|~{3,}|@@)|<script\b|<(?:JSONPatch|UpdateVariable|StatusPlaceHolderImpl)\b/i.test(content)
    || (/^\s*[[{]/.test(content) && isStructuredJsonText(content))
  ) {
    return '含脚本、变量或固定输出格式，已保护';
  }
  return undefined;
}

function resolveTokenSavingsPresetBinding(
  name: string,
  role: string,
  featureRole: FeaturePresetRole,
): TokenSavingsPresetBinding {
  const bridge = getUiBridge();
  if (!bridge) {
    throw new Error('运行时未初始化，无法读取预设。');
  }
  const settings = bridge.runtime.services.settings;
  const preset = name
    ? settings.listApiPresets().find(item => item.name === name || item.id === name) ?? null
    : settings.resolveApiPreset(featureRole);
  if ((name && !preset) || !preset?.endpoint || !preset?.model) {
    throw new Error(`${role}预设不可用，请在「Token 节省」选择可用的预设，或检查当前接口配置。`);
  }
  return {
    presetName: name || preset.name,
    resolved: true,
    apiConfig: {
      url: preset.endpoint,
      model: preset.model,
    },
    preset,
  };
}

/**
 * Resolves the active compression and audit API presets for token-savings preview.
 */
export function resolveTokenSavingsPresets(): TokenSavingsPresets {
  const config = readTokenSavingsSettingsLive();
  return {
    compression: resolveTokenSavingsPresetBinding(config.compressionPreset, '压缩', 'optimization'),
    audit: resolveTokenSavingsPresetBinding(config.auditPreset, '核验', 'optimization'),
  };
}

/**
 * Lists worldbook names live via the bound `IHostGateway`.
 */
export async function listWorldbookNamesLive(): Promise<string[]> {
  const bridge = getUiBridge();
  if (!bridge) return [];
  return bridge.runtime.services.host.listWorldbooks();
}

/**
 * Loads a worldbook through `IHostGateway.getWorldbookEntries` and shapes it
 * as `{ entries: Record<string, Record<string, unknown>> }` for TokenSavingsPage.
 */
export async function loadWorldbookFile(
  name: string,
): Promise<{ entries: Record<string, Record<string, unknown>> } | null> {
  const bridge = getUiBridge();
  if (!bridge) return null;
  const entries = await bridge.runtime.services.host.getWorldbookEntries(name);
  const byId: Record<string, Record<string, unknown>> = {};
  for (const entry of entries) {
    const id = String(entry.uid);
    const rawObj = entry.raw && typeof entry.raw === 'object' && !Array.isArray(entry.raw)
      ? (entry.raw as Record<string, unknown>)
      : {};
    byId[id] = {
      ...rawObj,
      uid: entry.uid,
      comment: entry.comment,
      content: entry.content,
      keys: entry.keys,
      automationId: rawObj['automationId'],
    };
  }
  return { entries: byId };
}

/**
 * Safely replaces worldbook entry contents only if every original matches verbatim.
 */
export async function replaceWorldbookContentsIfUnchanged(
  name: string,
  replacements: readonly { uid: string | number; original: string; replacement: string }[],
): Promise<void> {
  if (!replacements.length) return;
  const bridge = getUiBridge();
  if (!bridge) {
    throw new Error('运行时未初始化，无法保存世界书。');
  }
  const host = bridge.runtime.services.host;
  const entries = await host.getWorldbookEntries(name);
  const byId = new Map<string, WorldbookEntryRecord>();
  for (const entry of entries) {
    byId.set(String(entry.uid), entry);
  }
  const replacementMap = new Map<string, string>();
  for (const item of replacements) {
    const key = String(item.uid);
    const current = byId.get(key);
    if (!current || current.content !== item.original) {
      throw new Error('所选世界书条目原文已变更，已取消替换。');
    }
    replacementMap.set(key, item.replacement);
  }
  const updated: WorldbookEntryRecord[] = entries.map(entry => {
    const nextContent = replacementMap.get(String(entry.uid));
    return nextContent !== undefined ? { ...entry, content: nextContent } : entry;
  });
  const ok = await host.setWorldbookEntries(name, updated);
  if (!ok) {
    throw new Error('写入世界书条目失败，请重试。');
  }
}

const CHRONICLE_COLUMN_ALIASES = [
  '纪要',
  'chronicle_entry',
  '纪要正文',
  '纪要内容',
  '事件纪要',
  '详细纪要',
  '正文',
] as const;

/**
 * Lists compressible chronicle rows from the active chat's table catalog.
 */
export function listChronicleCompressionItems(): {
  scope: ChronicleCompressionScope;
  items: TokenSavingsItem[];
} | null {
  const bridge = getUiBridge();
  if (!bridge) return null;
  const chatKey = bridge.runtime.services.host.getChatId() ?? '';
  if (!chatKey || chatKey === 'unknown_chat_init') return null;

  const catalog = bridge.runtime.services.table.getCatalog();
  if (!catalog) return null;

  let summaryKey = '';
  let summarySheet: TableSheet | null = null;
  for (const [key, entry] of Object.entries(catalog)) {
    if (!isSheetKey(key)) continue;
    const sheet = entry as TableSheet;
    const name = sheet.name.trim();
    if (name === '纪要表' || name === '总结表' || key.includes('summary') || key.includes('chronicle')) {
      summaryKey = key;
      summarySheet = sheet;
      break;
    }
  }
  if (!summarySheet || summarySheet.name.trim() === '总体大纲') return null;

  const headers = Array.isArray(summarySheet.content[0]) ? summarySheet.content[0] : [];
  const normalized = headers.map((header: TableCellValue) => String(header ?? '').replace(/\s+/g, ''));
  const columnIndex = CHRONICLE_COLUMN_ALIASES
    .map(alias => normalized.indexOf(alias))
    .find(index => index > 0);
  if (columnIndex === undefined || normalized.lastIndexOf(normalized[columnIndex] ?? '') !== columnIndex) {
    return null;
  }

  const column = String(headers[columnIndex] ?? '');
  const codeIndex = normalized.findIndex((header: string) => header === '编码索引' || header === 'code_index');
  const items: TokenSavingsItem[] = [];
  for (let i = 1; i < summarySheet.content.length; i += 1) {
    const row = summarySheet.content[i];
    if (!Array.isArray(row)) continue;
    const id = String(row[0] ?? '');
    const original = row[columnIndex];
    if (!id.trim() || typeof original !== 'string' || !original.trim()) continue;
    const label = String(row[codeIndex] ?? '').trim() || `第 ${i} 条纪要`;
    items.push({ id, label, original });
  }

  return {
    scope: {
      chatKey,
      isolationKey: bridge.runtime.services.settings.getActiveIsolationCode(),
      sheetKey: summaryKey,
      column,
    },
    items,
  };
}

/**
 * Replaces chronicle cells atomically only if every original cell value matches verbatim.
 */
export async function replaceChronicleContentsIfUnchanged(
  scope: ChronicleCompressionScope,
  replacements: readonly { id: string; original: string; replacement: string }[],
  isCurrent?: () => boolean,
): Promise<void> {
  if (!replacements.length || isCurrent?.() === false) return;
  const bridge = getUiBridge();
  if (!bridge) {
    throw new Error('运行时未初始化，无法替换纪要内容。');
  }
  const activeChatKey = bridge.runtime.services.host.getChatId() ?? '';
  if (activeChatKey !== scope.chatKey) {
    throw new Error('当前聊天已变更，已取消替换。');
  }
  const tableService = bridge.runtime.services.table;
  const catalog = tableService.getCatalog();
  const rawEntry = catalog && isSheetKey(scope.sheetKey) ? catalog[scope.sheetKey] : undefined;
  const sheet = rawEntry ? (rawEntry as TableSheet) : null;
  if (!sheet) {
    throw new Error('纪要表已不存在，已取消替换。');
  }
  const headers = Array.isArray(sheet.content[0]) ? sheet.content[0] : [];
  const columnIndex = headers.findIndex((header: TableCellValue) => String(header ?? '') === scope.column);
  if (columnIndex <= 0) {
    throw new Error('纪要列已变更，已取消替换。');
  }

  const rowMap = new Map<string, TableCellValue[]>();
  for (let i = 1; i < sheet.content.length; i += 1) {
    const row = sheet.content[i];
    if (!Array.isArray(row)) continue;
    rowMap.set(String(row[0] ?? ''), [...row]);
  }

  const updates: Array<{ rowId: string; values: TableCellValue[] }> = [];
  for (const change of replacements) {
    const row = rowMap.get(change.id);
    if (!row || String(row[columnIndex] ?? '') !== change.original) {
      throw new Error('所选纪要原文已变更，已取消替换。');
    }
    const nextRow = [...row];
    nextRow[columnIndex] = change.replacement;
    updates.push({ rowId: change.id, values: nextRow });
  }

  if (isCurrent?.() === false) {
    throw new Error('纪要自动压缩已停止。');
  }

  const batchCapable = tableService as unknown as {
    batchUpdateRows?: (
      sheetKey: string,
      items: readonly { rowId: string; values: readonly TableCellValue[] }[],
    ) => Promise<unknown>;
  };
  if (typeof batchCapable.batchUpdateRows === 'function') {
    await batchCapable.batchUpdateRows(scope.sheetKey, updates);
  } else {
    for (const item of updates) {
      if (isCurrent?.() === false) {
        throw new Error('纪要自动压缩已停止。');
      }
      await tableService.updateRow(scope.sheetKey, item.rowId, item.values);
    }
  }

  // Sync updated chronicle catalog back to target worldbook and vector index.
  const updatedCatalog = tableService.getCatalog();
  if (updatedCatalog) {
    const host = bridge.runtime.services.host;
    const isolationKey = bridge.runtime.services.settings.getActiveIsolationCode();
    if (host.isWorldbookAvailable()) {
      try {
        const wbCfg = readSectionFromSettings<unknown>('worldbookConfig', undefined);
        const wbRecord = wbCfg && typeof wbCfg === 'object' && !Array.isArray(wbCfg)
          ? (wbCfg as Record<string, unknown>)
          : undefined;
        const rawTarget = typeof wbRecord?.['injectionTarget'] === 'string' && wbRecord['injectionTarget'].trim()
          ? wbRecord['injectionTarget'].trim()
          : 'character';
        const resolvedBook = rawTarget === 'character'
          ? (await host.getCharacterWorldbookBinding()).primary
          : rawTarget;
        if (resolvedBook) {
          await bridge.runtime.services.worldbook.syncCatalogToWorldbook(
            updatedCatalog,
            resolvedBook,
            { isolationKey },
          );
        }
      } catch (syncErr) {
        getUiLogger().warn('[ui-bridge] 纪要压缩后同步世界书失败:', syncErr);
      }
    }
    try {
      await bridge.runtime.services.vector.syncChronicleIndex({
        chatId: scope.chatKey,
        isolationKey,
        catalog: updatedCatalog,
      });
    } catch (vecErr) {
      getUiLogger().warn('[ui-bridge] 纪要压缩后同步向量索引失败:', vecErr);
    }
  }
}

async function resolveTokenCount(text: string): Promise<{ count: number; estimated: boolean }> {
  const bridge = getUiBridge();
  const host = bridge?.runtime.services.host;
  if (host && typeof host.getTokenCountAsync === 'function') {
    try {
      const count = await host.getTokenCountAsync(text);
      if (typeof count === 'number' && Number.isFinite(count) && count >= 0) {
        return { count: Math.ceil(count), estimated: false };
      }
    } catch {
      // Fall back to local estimator when host tokenizer fails.
    }
  }
  return { count: estimateTextTokens(text), estimated: true };
}

async function previewSingleTokenSavingsItem(
  item: TokenSavingsItem,
  source: TokenSavingsSource,
  presets: TokenSavingsPresets,
  signal: AbortSignal,
): Promise<TokenSavingsPreview> {
  if (item.blocked) {
    return { item, skipped: item.blocked };
  }
  const bridge = getUiBridge();
  if (!bridge) {
    return { item, skipped: '运行时未初始化' };
  }
  const ai = bridge.runtime.services.ai;
  const beforeRes = await resolveTokenCount(item.original);
  const before = beforeRes.count;

  let compressionText = '';
  try {
    const compressionRes = await ai.complete({
      presetOverride: presets.compression.preset ?? undefined,
      role: 'optimization',
      namespace: `token-savings:${source}:compress`,
      messages: [
        { role: 'system', content: DEFAULT_COMPRESSION_SYSTEM_PROMPT },
        { role: 'user', content: item.original },
      ],
      signal,
    });
    compressionText = compressionRes.content.trim();
  } catch (error) {
    if (signal.aborted) return { item, skipped: '已停止压缩' };
    return { item, skipped: error instanceof Error ? error.message : '压缩请求失败' };
  }
  if (signal.aborted) return { item, skipped: '已停止压缩' };
  if (!compressionText) {
    return { item, skipped: '压缩结果为空' };
  }

  const candidateText = compressionText;
  const afterRes = await resolveTokenCount(candidateText);
  const after = afterRes.count;
  if (after >= before) {
    return { item, skipped: '未节省 Token' };
  }

  let auditText = '';
  try {
    const auditRes = await ai.complete({
      presetOverride: presets.audit.preset ?? undefined,
      role: 'optimization',
      namespace: `token-savings:${source}:audit`,
      messages: [
        { role: 'system', content: DEFAULT_AUDIT_SYSTEM_PROMPT },
        {
          role: 'user',
          content: `<原文>\n${item.original}\n</原文>\n\n<压缩版>\n${candidateText}\n</压缩版>`,
        },
      ],
      signal,
    });
    auditText = auditRes.content;
  } catch (error) {
    if (signal.aborted) return { item, skipped: '已停止压缩' };
    return { item, skipped: error instanceof Error ? error.message : '核验请求失败' };
  }
  if (signal.aborted) return { item, skipped: '已停止压缩' };
  if (!parseAuditVerdict(auditText)) {
    return { item, skipped: '核验未通过' };
  }

  return {
    item,
    candidate: {
      text: candidateText,
      before,
      after,
      estimated: beforeRes.estimated || afterRes.estimated,
    },
  };
}

/**
 * Generates compression + audit previews for a batch of items with bounded concurrency.
 */
export function previewTokenSavingsBatch(
  items: readonly TokenSavingsItem[],
  source: TokenSavingsSource,
  presets: TokenSavingsPresets,
  signal: AbortSignal,
  concurrency: number,
  onProgress?: (completed: number, total: number) => void,
): Promise<TokenSavingsPreview[]> {
  let completed = 0;
  onProgress?.(completed, items.length);
  return mapWithBoundedConcurrency(items, Math.max(1, Math.floor(concurrency) || 1), async item => {
    if (signal.aborted) {
      return { item, skipped: '已停止压缩' };
    }
    try {
      const result = await previewSingleTokenSavingsItem(item, source, presets, signal);
      completed += 1;
      onProgress?.(completed, items.length);
      return result;
    } catch (error) {
      if (!signal.aborted) throw error;
      return { item, skipped: '已停止压缩' };
    }
  });
}
