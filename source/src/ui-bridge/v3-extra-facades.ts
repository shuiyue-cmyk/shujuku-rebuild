/**
 * ui-bridge/v3-extra-facades.ts — Additional strongly typed facades, constants,
 * and structural types required by `presentation-v3/` components after removing
 * direct legacy imports from `shared/`, `data/`, `service/`, and `presentation/`.
 *
 * 100% backed by `vnext/core`, `vnext/domain`, and `ui-bridge/*`.
 * Zero legacy imports, zero global mutable business singletons, zero `any`.
 */

import { mapWithBoundedConcurrency } from '../core/concurrency';
import type { ChatMessageRecord, WorldbookEntryRecord } from '../core/contracts';
import {
  getSortedSheets,
  isSheetKey,
  type TableCatalog,
  type TableCellValue,
  type TableSheet,
} from '../core/table-model';
import { estimateTextTokens } from '../domain/ai/token-trimmer';
import {
  mapSupportOfflineError,
  resolveSupportApiTarget,
  type SupportConnectionTestResult,
  type SupportOfflineErrorItem,
} from '../domain/assistants/support-assistant';
import type { ContinuationMaterialSnapshot } from '../domain/continuation/material-store';
import type { ApiPresetConfig, FeaturePresetRole } from '../domain/contracts';
import type {
  ContinuationMaterial,
  ContinuationSessionState,
  SupportAssistantSettings,
  TokenSavingsSettings,
} from '../domain/m5-contracts';
import {
  findChronicleCompressionColumnIndex,
  getWorldbookCompressionBlock as getWorldbookCompressionBlockFromDomain,
  isChronicleCompressionSheet,
  normalizeTokenSavingsSettings,
  previewTokenSavingsItem as previewTokenSavingsItemFromDomain,
} from '../domain/optimization/token-savings';
import {
  recallCharacterKeyCandidates,
  DEFAULT_DECISION_RECALL_DIRECTIVE as DOMAIN_DEFAULT_DECISION_RECALL_DIRECTIVE,
} from '../domain/recall/recall-settings';
import { isDatabaseGeneratedEntry } from '../domain/worldbook/comment-meta';
import { UdbChatMetaStore } from '../infra/persistence/chat-meta-store';
import type { UdbV3ChatSheetGuide } from '../infra/persistence/types';
import {
  LEGACY_TABLE_CHECKPOINT_FORMAT,
  TABLE_CHECKPOINT_FORMAT,
  type DecisionRecallProvider,
} from './constants';
import {
  getUiBridge,
  getUiLogBuffer,
  getUiLogger,
  notifyContinuationSessionChanged,
  readSectionFromSettings,
  writeSectionToSettings,
} from './runtime-context';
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
// Last persistence failure per runtime, surfaced via
// `getTokenSavingsSettingsWriteError` so a failed write is never silent.
const tokenSavingsWriteErrorByRuntime = new WeakMap<object, string>();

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
 * Returns the message of the most recent failed token-savings settings write
 * on the bound runtime, or `null` when the last write succeeded / none ran.
 * The synchronous `writeTokenSavingsSettingsSection` cannot report async
 * failure through its return value, so callers that need honesty should use
 * `writeTokenSavingsSettingsSectionAsync` (which returns the real outcome)
 * or poll this accessor after a write.
 */
export function getTokenSavingsSettingsWriteError(): string | null {
  const bridge = getUiBridge();
  if (!bridge) return null;
  return tokenSavingsWriteErrorByRuntime.get(bridge.runtime) ?? null;
}

/**
 * Persists `tokenSavings` and resolves with the REAL persistence outcome:
 * the optimistic overlay is kept only while the write is in flight, cleared
 * on success, and rolled back (with the failure recorded + logged) on
 * failure. Prefer this over the synchronous variant wherever the caller can
 * await — it is the only way to know the write actually landed.
 */
export async function writeTokenSavingsSettingsSectionAsync(
  next: TokenSavingsSettings,
): Promise<SettingsWriteSyncResult> {
  const bridge = getUiBridge();
  if (!bridge) {
    return { ok: false, message: '运行时未初始化，设置未保存。' };
  }
  const normalized = normalizeTokenSavingsSettings(next);
  const runtimeKey = bridge.runtime;
  pendingTokenSavingsByRuntime.set(runtimeKey, normalized);
  const ok = await writeSectionToSettings<TokenSavingsSettings>(
    'tokenSavings',
    () => normalized,
    normalized,
  );
  if (pendingTokenSavingsByRuntime.get(runtimeKey) === normalized) {
    pendingTokenSavingsByRuntime.delete(runtimeKey);
  }
  if (!ok) {
    const message = 'Token 节省设置保存失败，已恢复为上次保存的值。';
    tokenSavingsWriteErrorByRuntime.set(runtimeKey, message);
    getUiLogger().warn('[ui-bridge] 保存 tokenSavings 设置失败（已回滚乐观值）。');
    return { ok: false, message };
  }
  tokenSavingsWriteErrorByRuntime.delete(runtimeKey);
  return { ok: true };
}

/**
 * Updates `tokenSavings` on the active profile settings via `ISettingsDomain.withWrite`.
 * Returns synchronously with `{ ok, message }` for UI toggle handlers.
 *
 * NOTE: `ok: true` here only means "queued" — persistence is asynchronous.
 * A later failure rolls the overlay back, is logged, and is retrievable via
 * `getTokenSavingsSettingsWriteError()`. Callers must not treat the sync
 * result as proof of persistence (e.g. do not stop background compression
 * solely on it); use `writeTokenSavingsSettingsSectionAsync` for that.
 */
export function writeTokenSavingsSettingsSection(
  next: TokenSavingsSettings,
): SettingsWriteSyncResult {
  const bridge = getUiBridge();
  if (!bridge) {
    return { ok: false, message: '运行时未初始化，设置未保存。' };
  }
  void writeTokenSavingsSettingsSectionAsync(next).catch((error: unknown) => {
    getUiLogger().warn('[ui-bridge] 保存 tokenSavings 设置异常:', error);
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

/**
 * Default standalone-recall directive. Single source of truth lives in the
 * recall domain (`DEFAULT_RECALL_DIRECTIVE`); this alias guarantees the
 * "restore default" UI text can never drift from the engine default again.
 */
export const DEFAULT_DECISION_RECALL_DIRECTIVE = DOMAIN_DEFAULT_DECISION_RECALL_DIRECTIVE;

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

interface RecallCharacterIdentity {
  /** Canonical write key (bare avatar when available, matching current UI). */
  readonly canonicalKey: string;
  /** Every key under which this character's config may have been stored. */
  readonly candidateKeys: readonly string[];
}

/**
 * Resolves the current character's recall-config identity. Write key stays
 * the bare avatar (current UI convention); reads additionally honour the
 * legacy baseline formats `char:<avatar>`, `charname:<name>`, and
 * `group:<id>` (see `d681465c` host-state-gateway) via the recall domain's
 * candidate bridging, so pre-rewrite per-character configs are not orphaned.
 */
function resolveRecallCharacterIdentity(host: {
  getCharacterAvatar?: () => string | null;
  getCharacterId: () => string | null;
  getCurrentCharacter?: () => { readonly name?: string } | null;
}): RecallCharacterIdentity {
  const avatar = typeof host.getCharacterAvatar === 'function'
    ? String(host.getCharacterAvatar() ?? '').trim()
    : '';
  const charId = String(host.getCharacterId() ?? '').trim();
  const characterName = typeof host.getCurrentCharacter === 'function'
    ? String(host.getCurrentCharacter()?.name ?? '').trim()
    : '';
  const bases: string[] = [];
  if (avatar) bases.push(avatar);
  if (characterName) bases.push(`charname:${characterName}`);
  if (charId) bases.push(charId);
  const candidates: string[] = [];
  for (const base of bases) {
    for (const candidate of recallCharacterKeyCandidates(base)) {
      if (!candidates.includes(candidate)) candidates.push(candidate);
    }
  }
  if (!candidates.includes('__default__')) candidates.push('__default__');
  return {
    canonicalKey: avatar || charId || '__default__',
    candidateKeys: candidates,
  };
}

function readRecordField(record: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const value = record[key];
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Cache key includes the isolation code: the same character under two
 * isolation profiles must never share a cached recall worldbook config.
 */
function recallWorldbookCacheKey(isolationCode: string, canonicalKey: string): string {
  return `${isolationCode}::${canonicalKey}`;
}

/**
 * Returns the active character's decision-recall worldbook selection config.
 *
 * Read order (persisted storage always wins over the in-memory cache, which
 * exists only as a write-through memo):
 * 1. `sections.characterSettings[key].decisionRecallWorldbookConfig` for any
 *    candidate key of the current character (bare avatar, legacy `char:` /
 *    `charname:` / `group:` formats, then `__default__`);
 * 2. legacy per-chat entry under `characterSettings[chatId]`;
 * 3. top-level `sections.decisionRecallWorldbookConfig` (oldest fallback).
 * The engine-global `decisionRecallSettings` section is intentionally not
 * surfaced here (see `saveDecisionRecallWorldbookConfig`).
 */
export function getCurrentDecisionRecallWorldbookConfig(): DecisionRecallWorldbookConfig {
  const bridge = getUiBridge();
  if (!bridge) {
    const saved = readSectionFromSettings<unknown>('decisionRecallWorldbookConfig', undefined);
    return normalizeRecallWorldbookConfig(saved);
  }
  const host = bridge.runtime.services.host;
  const identity = resolveRecallCharacterIdentity(host);
  const isolationCode = bridge.runtime.services.settings.getActiveIsolationCode();
  const cacheKey = recallWorldbookCacheKey(isolationCode, identity.canonicalKey);
  const runtimeMap = getRecallWorldbookConfigMap(bridge.runtime);

  const rawCharSettings = readSectionFromSettings<unknown>('characterSettings', undefined);
  const charSettings = rawCharSettings && typeof rawCharSettings === 'object' && !Array.isArray(rawCharSettings)
    ? (rawCharSettings as Record<string, unknown>)
    : {};

  let persisted: DecisionRecallWorldbookConfig | null = null;
  for (const candidate of identity.candidateKeys) {
    const entry = readRecordField(charSettings, candidate);
    if (entry && entry['decisionRecallWorldbookConfig'] !== undefined) {
      persisted = normalizeRecallWorldbookConfig(entry['decisionRecallWorldbookConfig']);
      break;
    }
  }

  if (!persisted) {
    const legacyChatKey = String(host.getChatId() ?? '').trim();
    const legacyEntry = legacyChatKey ? readRecordField(charSettings, legacyChatKey) : null;
    if (legacyEntry && legacyEntry['decisionRecallWorldbookConfig'] !== undefined) {
      persisted = normalizeRecallWorldbookConfig(legacyEntry['decisionRecallWorldbookConfig']);
    }
  }

  // NOTE: `sections.decisionRecallSettings.decisionRecallWorldbookConfig` is
  // deliberately NOT a UI read fallback — it is engine-global storage, and
  // surfacing it here would leak one character's saved selection into every
  // other character's page. The recall domain merges the per-character
  // config from `characterSettings` (see `getSettings` +
  // `extractCharacterRecallWorldbookConfig`) and only then falls back to
  // that global section.
  if (!persisted) {
    const fallbackSaved = readSectionFromSettings<unknown>('decisionRecallWorldbookConfig', undefined);
    if (fallbackSaved !== undefined) {
      persisted = normalizeRecallWorldbookConfig(fallbackSaved);
    }
  }

  if (persisted) {
    // Refresh the memo from persisted truth (never serve a stale cached
    // value when storage was changed by import/another entry point).
    runtimeMap.set(cacheKey, persisted);
    return persisted;
  }

  // Nothing persisted yet: a same-session save may exist only in the memo
  // if its persistence is still in flight (pending overlay normally covers
  // this; the memo is the last resort for the synchronous read path).
  const cached = runtimeMap.get(cacheKey);
  if (cached) return cached;
  return normalizeRecallWorldbookConfig(undefined);
}

/**
 * Persists the current decision-recall worldbook config under
 * `sections.characterSettings[charKey].decisionRecallWorldbookConfig`.
 * This is the storage the Wave-2 recall domain reads back: its
 * `getSettings()` merges the current character's config (via
 * `extractCharacterRecallWorldbookConfig`, honouring the same candidate
 * keys) over the global `decisionRecallSettings` fallback, and
 * `resolveEffectiveWorldbookConfig` prefers it during scoring. Writing the
 * per-character selection into the global section instead would leak it to
 * every other character — deliberately NOT done here.
 *
 * Returns the real persistence outcome; on failure the in-memory cache
 * entry is dropped so a later read cannot resurrect an unsaved value.
 */
export async function saveDecisionRecallWorldbookConfig(
  cfg: DecisionRecallWorldbookConfig,
): Promise<boolean> {
  const bridge = getUiBridge();
  if (!bridge) return false;
  const identity = resolveRecallCharacterIdentity(bridge.runtime.services.host);
  const isolationCode = bridge.runtime.services.settings.getActiveIsolationCode();
  const cacheKey = recallWorldbookCacheKey(isolationCode, identity.canonicalKey);
  const normalized = normalizeRecallWorldbookConfig(cfg);
  const runtimeMap = getRecallWorldbookConfigMap(bridge.runtime);
  runtimeMap.set(cacheKey, normalized);

  const ok = await writeSectionToSettings<Record<string, unknown>>(
    'characterSettings',
    current => {
      const base = current && typeof current === 'object' && !Array.isArray(current)
        ? { ...current }
        : {};
      const entry = base[identity.canonicalKey] && typeof base[identity.canonicalKey] === 'object' && !Array.isArray(base[identity.canonicalKey])
        ? { ...(base[identity.canonicalKey] as Record<string, unknown>) }
        : {};
      entry['decisionRecallWorldbookConfig'] = normalized;
      base[identity.canonicalKey] = entry;
      return base;
    },
    {},
  );
  if (!ok) {
    runtimeMap.delete(cacheKey);
    getUiLogger().warn('[ui-bridge] 保存决策召回世界书配置失败（characterSettings）。');
    return false;
  }
  return true;
}

/**
 * Canonical character key for the CURRENT host character, for the app
 * bootstrap to pass as the recall domain's `resolveCharacterKey` dependency:
 * `new RecallDomainService({ ..., resolveCharacterKey: resolveCurrentRecallCharacterKey })`.
 * With this wired, the domain's profile-section merge reads exactly the
 * config `saveDecisionRecallWorldbookConfig` wrote.
 */
export function resolveCurrentRecallCharacterKey(): string {
  const bridge = getUiBridge();
  if (!bridge) return '__default__';
  return resolveRecallCharacterIdentity(bridge.runtime.services.host).canonicalKey;
}

/**
 * Engine-facing provider for the recall domain's
 * `characterWorldbookConfigProvider`: returns the current character's
 * persisted config in domain shape, or `undefined` when none was saved
 * (so the domain falls back to the global recall-settings section).
 * Bootstrap wiring:
 * `characterWorldbookConfigProvider: getDecisionRecallWorldbookConfigForEngine`.
 */
export function getDecisionRecallWorldbookConfigForEngine():
  | { readonly source: DecisionRecallWorldbookSource; readonly manualSelection: readonly string[]; readonly enabledEntries: Readonly<Record<string, readonly number[]>> }
  | undefined {
  const bridge = getUiBridge();
  if (!bridge) return undefined;
  const host = bridge.runtime.services.host;
  const identity = resolveRecallCharacterIdentity(host);
  const rawCharSettings = readSectionFromSettings<unknown>('characterSettings', undefined);
  const charSettings = rawCharSettings && typeof rawCharSettings === 'object' && !Array.isArray(rawCharSettings)
    ? (rawCharSettings as Record<string, unknown>)
    : {};
  for (const candidate of identity.candidateKeys) {
    const entry = readRecordField(charSettings, candidate);
    if (entry && entry['decisionRecallWorldbookConfig'] !== undefined) {
      return normalizeRecallWorldbookConfig(entry['decisionRecallWorldbookConfig']);
    }
  }
  return undefined;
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

/**
 * Returns a protection reason string when a worldbook entry contains scripts,
 * template variables, fenced code, or structured JSON and must not be compressed.
 * Delegates to the domain implementation so manual and automatic compression
 * share exactly one protection rule set.
 */
export function getWorldbookCompressionBlock(
  label: string,
  content: string,
  automationId?: unknown,
): string | undefined {
  return getWorldbookCompressionBlockFromDomain(label, content, automationId);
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

/**
 * Lists compressible chronicle rows from the active chat's table catalog.
 * Sheet/column selection delegates to the domain helpers so the manual
 * listing and automatic compression agree exactly: the `总体大纲` sheet is
 * always excluded and only a unique strict-alias chronicle column matches.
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
    if (isChronicleCompressionSheet(sheet.name, key)) {
      summaryKey = key;
      summarySheet = sheet;
      break;
    }
  }
  if (!summarySheet) return null;

  const headers = Array.isArray(summarySheet.content[0]) ? summarySheet.content[0] : [];
  const normalized = headers.map((header: TableCellValue) => String(header ?? '').replace(/\s+/g, ''));
  const columnIndex = findChronicleCompressionColumnIndex(headers, summarySheet.name);
  if (columnIndex <= 0) {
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
  if (signal.aborted) {
    return { item, skipped: '已停止压缩' };
  }

  // Delegate to the domain pipeline — the exact same guarded path as
  // automatic compression: JSON `{original}` input with `expectJson`,
  // strict `{text}` unwrapping (a raw `{"text":…}` shell or plain-text reply
  // is a FAILURE, never a candidate), non-empty/shorter/anchor-preservation
  // and worldbook-block guards, strict single-key `{equivalent:true}` audit,
  // and the 2-round conservative retry. This facade only adds display token
  // counting on top of the already-verified candidate text.
  let domainResult: Awaited<ReturnType<typeof previewTokenSavingsItemFromDomain>>;
  try {
    domainResult = await previewTokenSavingsItemFromDomain({
      item: { id: item.id, label: item.label, original: item.original, blocked: item.blocked },
      source,
      aiGateway: bridge.runtime.services.ai,
      logger: getUiLogger(),
      signal,
      ...(presets.compression.preset ? { compressionPresetOverride: presets.compression.preset } : {}),
      ...(presets.audit.preset ? { auditPresetOverride: presets.audit.preset } : {}),
    });
  } catch (error) {
    if (signal.aborted) return { item, skipped: '已停止压缩' };
    return { item, skipped: error instanceof Error ? error.message : '压缩请求失败' };
  }
  if (signal.aborted) {
    return { item, skipped: '已停止压缩' };
  }
  if (!domainResult.candidate) {
    return { item, skipped: domainResult.skipped ?? '没有通过复核的压缩结果' };
  }

  const candidateText = domainResult.candidate.text;
  const [beforeRes, afterRes] = await Promise.all([
    resolveTokenCount(item.original),
    resolveTokenCount(candidateText),
  ]);
  if (afterRes.count >= beforeRes.count && candidateText.length >= item.original.length) {
    return { item, skipped: '未节省 Token' };
  }
  return {
    item,
    candidate: {
      text: candidateText,
      before: beforeRes.count,
      after: afterRes.count,
      estimated: beforeRes.estimated || afterRes.estimated,
    },
  };
}

/**
 * Generates compression + audit previews for a batch of items with bounded
 * concurrency. Every item goes through the domain's guarded pipeline (see
 * `previewSingleTokenSavingsItem`): raw JSON shells are never returned as
 * candidates, so applying a preview can never write `{"text":…}` back into
 * a chronicle cell or worldbook entry.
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
      completed += 1;
      onProgress?.(completed, items.length);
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

// ─── Continuation Runtime / Materials / Session Facades ─────────────────────

/**
 * The concrete continuation domain exposes richer live-state APIs than the
 * minimal `IContinuationDomain` contract (state subscriptions, material
 * snapshots, host persistence). Narrow structurally — never via `any` — so
 * facades degrade honestly when an older domain build lacks a capability.
 */
interface ContinuationDomainConcreteExtras {
  readonly subscribeStateChanges?: (
    listener: (state: ContinuationSessionState) => void,
  ) => () => void;
  readonly subscribeMaterialChanges?: (listener: (chatId: string | null) => void) => () => void;
  readonly getMaterialSnapshot?: (
    requiredModules?: readonly string[],
    chatId?: string | null,
  ) => ContinuationMaterialSnapshot;
  readonly loadFromHost?: (
    chatId?: string | null,
  ) => { readonly sessionsLoaded: number; readonly materialsLoaded: number };
  readonly persistToHost?: (chatId?: string | null) => Promise<boolean>;
  readonly flushPersist?: () => Promise<boolean>;
  readonly clearAll?: (chatId?: string | null) => void;
  readonly listSessions?: (chatId?: string | null) => readonly ContinuationSessionState[];
  readonly listMaterials?: (
    moduleKey?: string,
    chatId?: string | null,
  ) => readonly ContinuationMaterial[];
}

function getContinuationConcrete(): ContinuationDomainConcreteExtras | null {
  const bridge = getUiBridge();
  if (!bridge) return null;
  return bridge.runtime.services.continuation as unknown as ContinuationDomainConcreteExtras;
}

function notifyContinuationChanged(): void {
  notifyContinuationSessionChanged();
}

/** Returns one continuation session by id from the bound runtime, or `null`. */
export function getContinuationSessionLive(sessionId: string): ContinuationSessionState | null {
  const bridge = getUiBridge();
  return bridge?.runtime.services.continuation.getSession(sessionId) ?? null;
}

/** Lists continuation sessions (optionally scoped to one chat) from the bound runtime. */
export function listContinuationSessionsLive(
  chatId?: string | null,
): readonly ContinuationSessionState[] {
  const concrete = getContinuationConcrete();
  if (concrete?.listSessions) {
    return concrete.listSessions(chatId);
  }
  const bridge = getUiBridge();
  if (!bridge) return [];
  const sessions = bridge.runtime.services.continuation.listSessions();
  if (chatId === undefined) return sessions;
  const filterChat = chatId?.trim() || null;
  return sessions.filter(session => session.chatId === filterChat);
}

/** True when the session exists and may be resumed by the runner. */
export function canResumeContinuationLive(sessionId: string): boolean {
  const bridge = getUiBridge();
  return bridge?.runtime.services.continuation.canResume(sessionId) ?? false;
}

/** Pauses a running continuation session live; notifies session listeners. */
export function pauseContinuationLive(sessionId: string): ContinuationSessionState | null {
  const bridge = getUiBridge();
  if (!bridge) return null;
  const updated = bridge.runtime.services.continuation.pause(sessionId);
  if (updated) notifyContinuationChanged();
  return updated;
}

/** Stops a continuation session after its in-flight turn; notifies listeners. */
export function stopContinuationAfterInflightLive(
  sessionId: string,
): ContinuationSessionState | null {
  const bridge = getUiBridge();
  if (!bridge) return null;
  const updated = bridge.runtime.services.continuation.stopAfterInflight(sessionId);
  if (updated) notifyContinuationChanged();
  return updated;
}

/** Lists continuation materials live (optionally one module / one chat scope). */
export function listContinuationMaterialsLive(
  moduleKey?: string,
  chatId?: string | null,
): readonly ContinuationMaterial[] {
  const concrete = getContinuationConcrete();
  if (concrete?.listMaterials) {
    return concrete.listMaterials(moduleKey, chatId);
  }
  const bridge = getUiBridge();
  if (!bridge) return [];
  const materials = bridge.runtime.services.continuation.listMaterials();
  return moduleKey ? materials.filter(material => material.moduleKey === moduleKey) : materials;
}

/**
 * Returns the always-populated continuation materials snapshot (including
 * `materialCompletion` and `pendingFixes`, possibly empty) for UI tabs.
 * Returns `null` when the bound domain build lacks snapshot support.
 */
export function getContinuationMaterialSnapshotLive(
  requiredModules?: readonly string[],
  chatId?: string | null,
): ContinuationMaterialSnapshot | null {
  const concrete = getContinuationConcrete();
  if (!concrete?.getMaterialSnapshot) return null;
  return concrete.getMaterialSnapshot(requiredModules, chatId);
}

/**
 * Subscribes to live continuation session/material changes. Domain state
 * changes are also re-broadcast through the bridge's
 * `onContinuationSessionChanged` channel so existing UI listeners refresh.
 * Returns an unsubscribe function covering both subscriptions.
 */
export function subscribeContinuationChangesLive(
  listener: (state: ContinuationSessionState) => void,
): () => void {
  const concrete = getContinuationConcrete();
  const offDomain = concrete?.subscribeStateChanges?.(state => {
    try {
      listener(state);
    } catch (error) {
      getUiLogger().warn('[ui-bridge] continuation state listener failed:', error);
    }
    notifyContinuationChanged();
  });
  const offMaterials = concrete?.subscribeMaterialChanges?.(() => {
    notifyContinuationChanged();
  });
  return () => {
    offDomain?.();
    offMaterials?.();
  };
}

/**
 * Reloads persisted continuation sessions/materials from the host chat
 * anchor (`chat[0].extra.udb_v3_continuation`) for the given chat scope.
 * Returns zero counts when unsupported or nothing was persisted.
 */
export function loadContinuationFromHostLive(
  chatId?: string | null,
): { readonly sessionsLoaded: number; readonly materialsLoaded: number } {
  const concrete = getContinuationConcrete();
  const result = concrete?.loadFromHost?.(chatId) ?? { sessionsLoaded: 0, materialsLoaded: 0 };
  if (result.sessionsLoaded > 0 || result.materialsLoaded > 0) {
    notifyContinuationChanged();
  }
  return result;
}

/** Persists continuation state to the host chat anchor; `false` when unsupported/failed. */
export async function persistContinuationToHostLive(chatId?: string | null): Promise<boolean> {
  const concrete = getContinuationConcrete();
  if (!concrete?.persistToHost) return false;
  return concrete.persistToHost(chatId);
}

/** Awaits the continuation domain's queued host-persistence flush. */
export async function flushContinuationPersistLive(): Promise<boolean> {
  const concrete = getContinuationConcrete();
  if (!concrete?.flushPersist) return false;
  return concrete.flushPersist();
}

/**
 * Clears continuation sessions/materials for ONE chat scope only (never all
 * chats). Without a chatId the bound host's current chat is used; domains
 * without scoped clearing refuse (`false`) instead of wiping everything.
 */
export function clearContinuationDataLive(chatId?: string | null): boolean {
  const concrete = getContinuationConcrete();
  if (!concrete?.clearAll) {
    getUiLogger().warn('[ui-bridge] continuation domain 没有按聊天清除能力，已拒绝全局清空。');
    return false;
  }
  const bridge = getUiBridge();
  const scope = chatId !== undefined
    ? chatId
    : (bridge?.runtime.services.host.getChatId() ?? null);
  concrete.clearAll(scope);
  notifyContinuationChanged();
  return true;
}

// ─── Support Assistant Facades ──────────────────────────────────────────────

export type { SupportConnectionTestResult, SupportOfflineErrorItem };

/**
 * Resolves whether the support-assistant API target is actually usable.
 * A preset name that no longer resolves is reported NOT ready (never a
 * green "ready" badge on a dead preset), matching the domain resolver.
 */
export function resolveSupportApiTargetLive(
  settingsOverride?: SupportAssistantSettings,
): ReturnType<typeof resolveSupportApiTarget> {
  const bridge = getUiBridge();
  const settings = settingsOverride
    ?? bridge?.runtime.services.supportAssistant.getSettings()
    ?? null;
  if (!settings) {
    return { ok: false, error: '运行时未初始化，无法解析 AI 客服接口配置。', label: '未配置 API' };
  }
  return resolveSupportApiTarget(settings, name => {
    if (!bridge) return null;
    const preset = bridge.runtime.services.settings.resolveApiPreset('supportAssistant', name);
    return preset ? { name: preset.name, model: preset.model, endpoint: preset.endpoint } : null;
  });
}

/**
 * Collects the most recent error-level UI log entries in the offline-error
 * shape the support UI renders — always including a non-empty `tag`.
 */
export function collectRecentSupportOfflineErrors(limit = 5): SupportOfflineErrorItem[] {
  const max = Math.max(1, Math.floor(limit) || 1);
  const entries = getUiLogBuffer().getEntries();
  return entries
    .filter(entry => entry.level === 'error')
    .slice(-max)
    .reverse()
    .map(entry => mapSupportOfflineError({
      id: entry.id,
      timestamp: entry.timestamp,
      message: entry.message,
      detail: entry.detail,
    }));
}

/**
 * Builds the canonical support connection-test result shape (`ok`,
 * `elapsedMs`/`latencyMs`, `model`, `reply`, `note`) from a raw probe
 * outcome, so the test UI always has the model's actual reply available
 * and never renders a duplicated latency note.
 */
export function buildSupportConnectionTestResult(input: {
  readonly ok: boolean;
  readonly elapsedMs: number;
  readonly model: string;
  readonly reply?: string;
  readonly error?: string;
}): SupportConnectionTestResult {
  const elapsedMs = Math.max(0, Math.floor(Number(input.elapsedMs) || 0));
  const reply = input.reply ?? '';
  if (input.ok) {
    return {
      ok: true,
      elapsedMs,
      latencyMs: elapsedMs,
      model: input.model,
      reply,
      note: `连接正常（${elapsedMs}ms）`,
    };
  }
  const error = input.error?.trim() || '连接测试失败。';
  return {
    ok: false,
    elapsedMs,
    latencyMs: elapsedMs,
    model: input.model,
    reply,
    note: error,
    error,
  };
}

// ─── Vector Index Facades (temp cache vs. destructive delete) ───────────────

/**
 * Clears ONLY the in-memory vector temp cache for a scope. Persisted index
 * files are untouched and reload on next hydration — this is the safe
 * "clear temporary cache" action, never a data deletion.
 */
export function clearVectorTempCacheLive(chatId?: string, isolationKey?: string): boolean {
  const bridge = getUiBridge();
  if (!bridge) return false;
  const resolvedChatId = chatId ?? bridge.runtime.services.host.getChatId() ?? '';
  const resolvedIsolation = isolationKey ?? bridge.runtime.services.settings.getActiveIsolationCode();
  if (!resolvedChatId) return false;
  bridge.runtime.services.vector.clearScopeCache(resolvedChatId, resolvedIsolation);
  return true;
}

/**
 * DESTRUCTIVELY deletes the persisted vector index for a scope. Distinct
 * from `clearVectorTempCacheLive`: when the domain build cannot delete
 * persisted files this returns `false` (and logs) instead of silently
 * pretending the index was removed.
 */
export async function deleteVectorIndexLive(chatId?: string, isolationKey?: string): Promise<boolean> {
  const bridge = getUiBridge();
  if (!bridge) return false;
  const resolvedChatId = chatId ?? bridge.runtime.services.host.getChatId() ?? '';
  const resolvedIsolation = isolationKey ?? bridge.runtime.services.settings.getActiveIsolationCode();
  if (!resolvedChatId) return false;
  const vector = bridge.runtime.services.vector;
  if (typeof vector.deleteScopeIndex !== 'function') {
    getUiLogger().warn('[ui-bridge] 向量域不支持删除持久化索引，已拒绝用临时缓存清除冒充删除。');
    return false;
  }
  return vector.deleteScopeIndex(resolvedChatId, resolvedIsolation);
}

/** Returns the vector pack refs currently held for a scope (live domain read). */
export function getVectorPackRefsLive(chatId?: string, isolationKey?: string) {
  const bridge = getUiBridge();
  if (!bridge) return [];
  const resolvedChatId = chatId ?? bridge.runtime.services.host.getChatId() ?? '';
  const resolvedIsolation = isolationKey ?? bridge.runtime.services.settings.getActiveIsolationCode();
  if (!resolvedChatId) return [];
  return bridge.runtime.services.vector.getPackRefs(resolvedChatId, resolvedIsolation);
}

// ─── Checkpoint (full backup / restore) Facades ─────────────────────────────

export interface TableCheckpointTemplateSnapshot {
  /** Active global template preset name at export time. */
  readonly presetName: string;
  /** Per-chat override preset name (`chatTemplateOverrides[chatId]`), if any. */
  readonly chatOverridePresetName: string | null;
  /** Resolved active template JSON at export time (chat override aware). */
  readonly templateJson: string;
}

export interface TableCheckpointGuideSnapshot {
  /**
   * Per-isolation sheet guide stored in chat meta, when present. Legacy
   * catalog-shaped guides (`guideSnapshot.data` / `internalSheetGuide`) are
   * converted into this v3 meta guide at parse time.
   */
  readonly guide: UdbV3ChatSheetGuide | null;
}

/**
 * Full current-chat checkpoint: table catalog PLUS template snapshot and
 * sheet-guide snapshot. Exporting only the catalog (the old v3 behaviour)
 * silently drops the chat template scope and guides on restore.
 */
export interface TableCheckpointFile {
  readonly format: typeof TABLE_CHECKPOINT_FORMAT;
  readonly version: 1;
  readonly exportedAt: string;
  readonly isolationKey: string;
  readonly chatId: string;
  readonly source: { readonly storageMode: 'sqlite' };
  readonly catalog: TableCatalog;
  readonly templateSnapshot: TableCheckpointTemplateSnapshot;
  readonly guideSnapshot: TableCheckpointGuideSnapshot;
}

export interface TableCheckpointRestoreResult {
  readonly restoredSheets: number;
  readonly templateRestored: boolean;
  readonly guideRestored: boolean;
  readonly restoredUpToAiFloor?: number;
}

const CHECKPOINT_DANGEROUS_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function assertSafeCheckpointValue(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertSafeCheckpointValue(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (CHECKPOINT_DANGEROUS_KEYS.has(key)) {
      throw new Error(`Checkpoint 包含危险键：${path}.${key}。`);
    }
    assertSafeCheckpointValue(child, `${path}.${key}`);
  }
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function cloneCatalog(catalog: TableCatalog): TableCatalog {
  return JSON.parse(JSON.stringify(catalog)) as TableCatalog;
}

function cloneCheckpointJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Converts a legacy catalog-shaped sheet guide (`guideSnapshot.data` /
 * `internalSheetGuide` from pre-rewrite `d681465c` checkpoints) into the v3
 * chat-meta guide. Mirrors the legacy `normalizeGuideData_ACU` / domain
 * `buildSheetGuideFromCatalog` semantics: only the header row plus sheet
 * config/DDL is kept (data rows are NOT promoted to seed rows — the guide
 * stays a blank table), while an explicit legacy `seedRows` / `_seedRows`
 * field, when present, is preserved as v3 `seedRows`.
 */
function buildMetaGuideFromLegacyGuideCatalog(
  catalog: TableCatalog,
  updatedAt: number,
): UdbV3ChatSheetGuide {
  const sheets = getSortedSheets(catalog).map(({ sheetKey, sheet }) => {
    const sheetRecord = sheet as unknown as Record<string, unknown>;
    const headers = Array.isArray(sheet.content?.[0]) ? [...sheet.content[0]] : ['row_id'];
    const rawSeedRows = sheetRecord['seedRows'] ?? sheetRecord['_seedRows'];
    const seedRows = Array.isArray(rawSeedRows)
      ? rawSeedRows.map(row => (Array.isArray(row) ? [...row] : []))
      : undefined;
    return {
      sheetKey,
      uid: String(sheet.uid || sheetKey),
      name: String(sheet.name || sheetKey),
      orderNo: sheet.orderNo,
      headers,
      ...(seedRows && seedRows.length > 0 ? { seedRows } : {}),
      ddl: sheet.sourceData?.ddl,
      sourceData: sheet.sourceData ? cloneCheckpointJson(sheet.sourceData) : undefined,
      updateConfig: sheet.updateConfig ? cloneCheckpointJson(sheet.updateConfig) : undefined,
      exportConfig: sheet.exportConfig ? cloneCheckpointJson(sheet.exportConfig) : undefined,
    };
  });
  const mate = (catalog as unknown as Record<string, unknown>)['mate'];
  return {
    version: 1,
    updatedAt,
    ...(mate && typeof mate === 'object' && !Array.isArray(mate)
      ? { mate: cloneCheckpointJson(mate) as UdbV3ChatSheetGuide['mate'] }
      : {}),
    sheets,
  };
}

/**
 * Reads a guide candidate that may be either a v3 meta guide
 * (`{ version, updatedAt, sheets[] }`) or a legacy catalog-shaped guide
 * (keyed by `sheet_*`). Returns the v3 guide, or `null` when the candidate
 * is neither. Throws (via `readSheetEntries`) for malformed catalog-shaped
 * candidates so a corrupt legacy guide never silently drops.
 */
function readMetaGuideCandidate(
  candidate: unknown,
  label: string,
  updatedAt: number,
): UdbV3ChatSheetGuide | null {
  if (!isRecordValue(candidate)) return null;
  if (Array.isArray(candidate['sheets'])) {
    return candidate as unknown as UdbV3ChatSheetGuide;
  }
  if (!Object.keys(candidate).some(key => key.startsWith('sheet_'))) return null;
  const entries = readSheetEntries(candidate, label);
  const catalog: Record<string, unknown> = {};
  for (const [sheetKey, sheet] of entries) {
    catalog[sheetKey] = sheet;
  }
  if (isRecordValue(candidate['mate'])) {
    catalog['mate'] = candidate['mate'];
  }
  return buildMetaGuideFromLegacyGuideCatalog(catalog as TableCatalog, updatedAt);
}

function readSheetEntries(catalog: unknown, label: string): Array<[string, TableSheet]> {
  if (!isRecordValue(catalog)) {
    throw new Error(`${label} 必须是对象。`);
  }
  const entries = getSortedSheets(catalog as TableCatalog)
    .filter(({ sheetKey }) => isSheetKey(sheetKey));
  if (entries.length === 0) {
    throw new Error(`${label} 至少需要一张 sheet_ 表。`);
  }
  for (const { sheetKey, sheet } of entries) {
    const sheetRecord = sheet as unknown as Record<string, unknown>;
    if (!isRecordValue(sheetRecord) || !Array.isArray(sheetRecord['content']) || !Array.isArray((sheetRecord['content'] as unknown[])[0])) {
      throw new Error(`${label}.${sheetKey} 不是有效表格。`);
    }
  }
  return entries.map(({ sheetKey, sheet }) => [sheetKey, sheet] as [string, TableSheet]);
}

function readChatOverridePresetName(chatId: string): string | null {
  const raw = readSectionFromSettings<unknown>('chatTemplateOverrides', undefined);
  if (!isRecordValue(raw)) return null;
  const override = raw[chatId];
  return typeof override === 'string' && override.trim() ? override : null;
}

/**
 * Builds a FULL checkpoint of the current chat / isolation scope: catalog,
 * template snapshot (global preset + chat override + resolved template
 * JSON), and the per-isolation sheet guide from chat metadata. Returns
 * `null` when unbound or no catalog is loaded.
 */
export function buildTableCheckpoint(): TableCheckpointFile | null {
  const bridge = getUiBridge();
  if (!bridge) return null;
  const table = bridge.runtime.services.table;
  const catalog = table.getCatalog();
  if (!catalog) return null;
  const settings = bridge.runtime.services.settings;
  const host = bridge.runtime.services.host;
  const isolationKey = settings.getActiveIsolationCode();
  const chatId = String(host.getChatId() ?? '');
  const chatOverridePresetName = readChatOverridePresetName(chatId);
  let guide: UdbV3ChatSheetGuide | null = null;
  try {
    guide = new UdbChatMetaStore().getSheetGuide(host.getChat(), isolationKey);
  } catch (error) {
    getUiLogger().warn('[ui-bridge] 读取指导表快照失败:', error);
  }
  return {
    format: TABLE_CHECKPOINT_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    isolationKey,
    chatId,
    source: { storageMode: 'sqlite' },
    catalog: cloneCatalog(catalog),
    templateSnapshot: {
      presetName: settings.getActiveProfile().activeTemplatePresetName ?? '',
      chatOverridePresetName,
      templateJson: settings.getActiveTemplateJson(),
    },
    guideSnapshot: { guide },
  };
}

/**
 * Parses and normalizes any supported checkpoint payload:
 * - current v3 full checkpoints (`udb_v3_checkpoint` with `catalog`), and
 * - legacy pre-rewrite checkpoints (`acu-table-checkpoint` with
 *   `tableSnapshot` / `templateSnapshot` / `guideSnapshot.data`),
 * - bare catalogs / `{ catalog }` / `{ data }` wrappers (older v3 exports).
 * Throws a descriptive `Error` for anything else. Pure: needs no bridge.
 */
export function parseTableCheckpointFile(raw: unknown): TableCheckpointFile {
  assertSafeCheckpointValue(raw, '$');
  if (!isRecordValue(raw)) {
    throw new Error('Checkpoint 文件必须是 JSON 对象。');
  }

  const isLegacy = raw['format'] === LEGACY_TABLE_CHECKPOINT_FORMAT;
  const rawCatalog = isLegacy
    ? raw['tableSnapshot']
    : (raw['catalog'] ?? raw['data'] ?? raw);
  const catalogEntries = readSheetEntries(rawCatalog, isLegacy ? 'tableSnapshot' : 'catalog');
  const catalog: Record<string, unknown> = {};
  for (const [sheetKey, sheet] of catalogEntries) {
    catalog[sheetKey] = sheet;
  }

  let presetName = '';
  let chatOverridePresetName: string | null = null;
  let templateJson = '';
  let guide: UdbV3ChatSheetGuide | null = null;

  const templateSnapshot = raw['templateSnapshot'];
  if (isRecordValue(templateSnapshot)) {
    if (typeof templateSnapshot['presetName'] === 'string') {
      presetName = templateSnapshot['presetName'];
    }
    const override = templateSnapshot['chatOverridePresetName'];
    chatOverridePresetName = typeof override === 'string' && override.trim() ? override : null;
    if (typeof templateSnapshot['templateJson'] === 'string') {
      templateJson = templateSnapshot['templateJson'];
    }
    // Legacy templateSnapshot.data is a catalog-shaped template; its sheet
    // set must at least cover every restored sheet key.
    const legacyTemplateData = templateSnapshot['data'];
    if (legacyTemplateData !== undefined) {
      const templateKeys = new Set(readSheetEntries(legacyTemplateData, 'templateSnapshot.data').map(([key]) => key));
      for (const [sheetKey] of catalogEntries) {
        if (!templateKeys.has(sheetKey)) {
          throw new Error(`Checkpoint templateSnapshot.data.${sheetKey} 不存在，模板与数据表不一致。`);
        }
      }
    }
  }

  const sourceRecord = isRecordValue(raw['source']) ? raw['source'] : {};
  const exportedAtRaw = raw['exportedAt'] ?? raw['createdAt'];
  const exportedAt = typeof exportedAtRaw === 'string'
    ? exportedAtRaw
    : (typeof exportedAtRaw === 'number' && Number.isFinite(exportedAtRaw)
      ? new Date(exportedAtRaw).toISOString()
      : new Date().toISOString());
  const exportedAtMs = Number.isFinite(Date.parse(exportedAt)) ? Date.parse(exportedAt) : Date.now();

  const guideSnapshot = raw['guideSnapshot'];
  if (isRecordValue(guideSnapshot)) {
    const rawGuide = guideSnapshot['guide'];
    if (isRecordValue(rawGuide) && Array.isArray(rawGuide['sheets'])) {
      guide = rawGuide as unknown as UdbV3ChatSheetGuide;
    }
    // Legacy guideSnapshot.data (catalog-shaped guide): convert it into
    // the v3 meta guide so a restored chat keeps its blank guide table.
    // An explicit v3 guide above still wins; malformed legacy data throws.
    if (guideSnapshot['data'] !== undefined) {
      const converted = readMetaGuideCandidate(guideSnapshot['data'], 'guideSnapshot.data', exportedAtMs);
      if (!converted) {
        throw new Error('guideSnapshot.data 必须是对象。');
      }
      guide ??= converted;
    }
    if (!guide && guideSnapshot['internalSheetGuide'] !== undefined) {
      guide = readMetaGuideCandidate(
        guideSnapshot['internalSheetGuide'],
        'guideSnapshot.internalSheetGuide',
        exportedAtMs,
      );
    }
  }
  // Top-level legacy `internalSheetGuide` (v3-shaped or catalog-shaped).
  if (!guide && raw['internalSheetGuide'] !== undefined) {
    guide = readMetaGuideCandidate(raw['internalSheetGuide'], 'internalSheetGuide', exportedAtMs);
  }

  return {
    format: TABLE_CHECKPOINT_FORMAT,
    version: 1,
    exportedAt,
    isolationKey: typeof raw['isolationKey'] === 'string' ? raw['isolationKey'] : '',
    chatId: typeof raw['chatId'] === 'string' ? raw['chatId'] : '',
    source: { storageMode: sourceRecord['storageMode'] === 'native' ? 'sqlite' : 'sqlite' },
    catalog: catalog as TableCatalog,
    templateSnapshot: { presetName, chatOverridePresetName, templateJson },
    guideSnapshot: { guide },
  };
}

interface CheckpointTableDomain {
  getCatalog(): TableCatalog | null;
  upsertSheet(sheetKey: string, sheet: TableSheet, messageIndex?: number): Promise<unknown>;
  dropSheet(sheetKey: string, messageIndex?: number): Promise<unknown>;
  purgeChatData?: () => Promise<unknown>;
}

async function replaceCatalogViaFacade(
  table: CheckpointTableDomain,
  entries: readonly (readonly [string, TableSheet])[],
  messageIndex?: number,
): Promise<void> {
  if (typeof table.purgeChatData === 'function') {
    await table.purgeChatData();
  } else {
    const existing = table.getCatalog();
    if (existing) {
      for (const { sheetKey } of getSortedSheets(existing)) {
        if (isSheetKey(sheetKey)) {
          await table.dropSheet(sheetKey, messageIndex);
        }
      }
    }
  }
  for (const [sheetKey, sheet] of entries) {
    const result: unknown = await table.upsertSheet(sheetKey, sheet, messageIndex);
    if (isRecordValue(result) && 'written' in result && result['written'] === false) {
      throw new Error(`恢复表格 ${sheetKey} 失败：表域未写入该表。`);
    }
  }
}

/**
 * Restores a full checkpoint (as produced by `buildTableCheckpoint` or
 * parsed by `parseTableCheckpointFile` from legacy files) into the current
 * chat / isolation scope:
 * 1. snapshots the current catalog + chat template override for rollback;
 * 2. replaces the catalog (purge, then upsert every checkpoint sheet);
 * 3. restores the chat template override and (when present) the sheet
 *    guide into chat metadata, persisting the chat afterwards;
 * 4. on ANY failure, rolls the catalog and settings back to the snapshot
 *    and rethrows — a half-restored chat is never left behind silently.
 * Settings-write failures are checked (`withWrite` result) and abort the
 * restore rather than being swallowed.
 */
export async function restoreTableCheckpointFile(
  checkpoint: TableCheckpointFile,
  options?: { readonly messageIndex?: number; readonly restoredUpToAiFloor?: number },
): Promise<TableCheckpointRestoreResult> {
  const bridge = getUiBridge();
  if (!bridge) {
    throw new Error('运行时未初始化，无法恢复 Checkpoint。');
  }
  const table = bridge.runtime.services.table as unknown as CheckpointTableDomain;
  const settings = bridge.runtime.services.settings;
  const host = bridge.runtime.services.host;
  const activeCode = settings.getActiveIsolationCode();
  const chatId = String(host.getChatId() ?? '');
  const entries = readSheetEntries(checkpoint.catalog, 'catalog');

  const previousCatalog = table.getCatalog() ? cloneCatalog(table.getCatalog() as TableCatalog) : null;
  const previousOverride = readChatOverridePresetName(chatId);
  const overrideToRestore = checkpoint.templateSnapshot.chatOverridePresetName ?? previousOverride;

  let templateRestored = false;
  let guideRestored = false;
  try {
    await replaceCatalogViaFacade(table, entries, options?.messageIndex);

    if (chatId && overrideToRestore) {
      const writeResult = await settings.withWrite(draft => {
        const profile = draft.profiles[activeCode];
        if (!profile) return;
        const current = profile.sections['chatTemplateOverrides'];
        const map = isRecordValue(current) ? { ...current } : {};
        map[chatId] = overrideToRestore;
        profile.sections['chatTemplateOverrides'] = map;
        if (options?.restoredUpToAiFloor !== undefined) {
          const dm = isRecordValue(profile.sections['dataManagement'])
            ? { ...(profile.sections['dataManagement'] as Record<string, unknown>) }
            : {};
          dm['restoredUpToAiFloor'] = Math.floor(options.restoredUpToAiFloor);
          profile.sections['dataManagement'] = dm;
        }
      });
      if (!writeResult.ok) {
        throw new Error(`恢复聊天模板作用域失败：${writeResult.error ?? '设置保存失败。'}`);
      }
      templateRestored = true;
    } else if (options?.restoredUpToAiFloor !== undefined) {
      const writeResult = await settings.withWrite(draft => {
        const profile = draft.profiles[activeCode];
        if (!profile) return;
        const dm = isRecordValue(profile.sections['dataManagement'])
          ? { ...(profile.sections['dataManagement'] as Record<string, unknown>) }
          : {};
        dm['restoredUpToAiFloor'] = Math.floor(options.restoredUpToAiFloor as number);
        profile.sections['dataManagement'] = dm;
      });
      if (!writeResult.ok) {
        throw new Error(`记录恢复楼层失败：${writeResult.error ?? '设置保存失败。'}`);
      }
    }

    const guide = checkpoint.guideSnapshot.guide;
    if (guide && chatId) {
      const metaStore = new UdbChatMetaStore();
      const chatRecord = host.getChat() as ChatMessageRecord[];
      const wroteGuide = metaStore.setSheetGuide(chatRecord, activeCode, guide);
      if (!wroteGuide) {
        throw new Error('恢复指导表失败：无法写入聊天元数据。');
      }
      const saved = await host.saveChat();
      if (!saved) {
        throw new Error('恢复指导表失败：保存聊天失败。');
      }
      guideRestored = true;
    }
  } catch (error) {
    // Roll back catalog + chat override to the pre-restore snapshot.
    getUiLogger().warn('[ui-bridge] Checkpoint 恢复失败，正在回滚:', error);
    try {
      const rollbackEntries = previousCatalog ? readSheetEntries(previousCatalog, 'catalog') : [];
      await replaceCatalogViaFacade(table, rollbackEntries, options?.messageIndex);
    } catch (rollbackError) {
      getUiLogger().warn('[ui-bridge] Checkpoint 恢复回滚也失败:', rollbackError);
    }
    if (chatId) {
      try {
        const rollbackWrite = await settings.withWrite(draft => {
          const profile = draft.profiles[activeCode];
          if (!profile) return;
          const current = profile.sections['chatTemplateOverrides'];
          const map = isRecordValue(current) ? { ...current } : {};
          if (previousOverride) {
            map[chatId] = previousOverride;
          } else {
            delete map[chatId];
          }
          profile.sections['chatTemplateOverrides'] = map;
        });
        if (!rollbackWrite.ok) {
          getUiLogger().warn('[ui-bridge] Checkpoint 回滚模板作用域失败:', rollbackWrite.error ?? 'unknown');
        }
      } catch (rollbackError) {
        getUiLogger().warn('[ui-bridge] Checkpoint 回滚模板作用域异常:', rollbackError);
      }
    }
    throw error instanceof Error ? error : new Error('恢复 Checkpoint 失败。');
  }

  return {
    restoredSheets: entries.length,
    templateRestored,
    guideRestored,
    ...(options?.restoredUpToAiFloor !== undefined
      ? { restoredUpToAiFloor: Math.floor(options.restoredUpToAiFloor) }
      : {}),
  };
}
