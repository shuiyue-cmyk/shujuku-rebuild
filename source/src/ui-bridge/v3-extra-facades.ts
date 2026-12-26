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
  CHRONICLE_LOCKED_BLOCKED_REASON,
  findChronicleCompressionColumnIndex,
  getWorldbookCompressionBlock as getWorldbookCompressionBlockFromDomain,
  isChronicleCompressionSheet,
  normalizeTokenSavingsSettings,
  pickSummarySheetKeyByPriority,
  previewTokenSavingsItem as previewTokenSavingsItemFromDomain,
  resolveChronicleCompressionLocks,
} from '../domain/optimization/token-savings';
import { getLockScopeKey, normalizeLockBucket } from '../domain/table/table-lock-manager';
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

interface ChronicleFacadeLockState {
  readonly columnLocked: boolean;
  readonly lockedRowIds: ReadonlySet<string>;
}

/**
 * Reads the persisted table locks for one sheet from the active settings
 * profile (scope `chatId::isolationKey`, the same key table-domain uses),
 * normalizing v2 identity buckets and legacy positional buckets against the
 * live sheet content. Also honours a `sections.tableUpdateLocks` mirror.
 */
function readChronicleFacadeLockState(
  sheetKey: string,
  sheet: TableSheet,
  column: string,
): ChronicleFacadeLockState {
  const lockedRowIds = new Set<string>();
  let columnLocked = false;
  const bridge = getUiBridge();
  if (!bridge) return { columnLocked, lockedRowIds };
  try {
    const settings = bridge.runtime.services.settings;
    const profile = settings.getActiveProfile();
    const chatKey = String(bridge.runtime.services.host.getChatId() ?? '');
    const isolationKey = settings.getActiveIsolationCode();
    const scopeKey = getLockScopeKey(chatKey || null, isolationKey);
    const rawBuckets: unknown[] = [];
    const scoped = profile.tableUpdateLocks?.[scopeKey]?.[sheetKey];
    if (scoped !== undefined) rawBuckets.push(scoped);
    const sectionLocks = profile.sections?.['tableUpdateLocks'];
    if (sectionLocks && typeof sectionLocks === 'object' && !Array.isArray(sectionLocks)) {
      const sectionScoped = (sectionLocks as Record<string, unknown>)[scopeKey];
      if (sectionScoped && typeof sectionScoped === 'object' && !Array.isArray(sectionScoped)) {
        const sectionBucket = (sectionScoped as Record<string, unknown>)[sheetKey];
        if (sectionBucket !== undefined) rawBuckets.push(sectionBucket);
      }
    }
    for (const rawBucket of rawBuckets) {
      const normalized = normalizeLockBucket(rawBucket, sheet);
      const state = resolveChronicleCompressionLocks(normalized, column, sheet);
      if (state.columnLocked) columnLocked = true;
      for (const rowId of state.lockedRowIds) lockedRowIds.add(rowId);
      // normalizeLockBucket without content keeps a preserved legacy bucket;
      // resolve it against the sheet too so positional locks still bite.
      const legacyState = resolveChronicleCompressionLocks(rawBucket, column, sheet);
      if (legacyState.columnLocked) columnLocked = true;
      for (const rowId of legacyState.lockedRowIds) lockedRowIds.add(rowId);
    }
  } catch (error) {
    getUiLogger().warn('[ui-bridge] 读取纪要表锁失败:', error);
  }
  return { columnLocked, lockedRowIds };
}

/**
 * Lists compressible chronicle rows from the active chat's table catalog.
 * Sheet selection follows master priority `纪要表 > 总结表 > 总体大纲`
 * (TB-03; a lone `总体大纲` yields no listing), column selection delegates
 * to the domain strict-alias helper, and rows covered by sheet row locks,
 * the chronicle column lock, or `[rowId, column]` cell locks are marked
 * `blocked: '纪要已锁定'` (P0-12) so the UI disables them and both manual
 * and automatic compression refuse them.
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

  const sheetKeys = Object.keys(catalog).filter(key => isSheetKey(key));
  const priorityKey = pickSummarySheetKeyByPriority(sheetKeys, key => {
    const entry = catalog[key];
    return entry && typeof entry === 'object' && 'name' in entry ? (entry as TableSheet).name : '';
  });
  let summaryKey = '';
  let summarySheet: TableSheet | null = null;
  if (priorityKey) {
    const sheet = catalog[priorityKey] as TableSheet;
    // Master returns null when the priority winner is the outline sheet.
    if (String(sheet?.name ?? '').trim() === '总体大纲') return null;
    summaryKey = priorityKey;
    summarySheet = sheet;
  } else {
    for (const key of sheetKeys) {
      const sheet = catalog[key] as TableSheet;
      if (sheet && isChronicleCompressionSheet(String(sheet.name ?? ''), key)) {
        summaryKey = key;
        summarySheet = sheet;
        break;
      }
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
  const lockState = readChronicleFacadeLockState(summaryKey, summarySheet, column);
  const items: TokenSavingsItem[] = [];
  for (let i = 1; i < summarySheet.content.length; i += 1) {
    const row = summarySheet.content[i];
    if (!Array.isArray(row)) continue;
    const id = String(row[0] ?? '');
    const original = row[columnIndex];
    if (!id.trim() || typeof original !== 'string' || !original.trim()) continue;
    const label = String(row[codeIndex] ?? '').trim() || `第 ${i} 条纪要`;
    const locked = lockState.columnLocked || lockState.lockedRowIds.has(id.trim());
    items.push(locked
      ? { id, label, original, blocked: CHRONICLE_LOCKED_BLOCKED_REASON }
      : { id, label, original });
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

  // P0-12 write-back recheck (master re-lists locked items inside the
  // replace transaction): a row locked after preview must never be written.
  const writeLockState = readChronicleFacadeLockState(scope.sheetKey, sheet, scope.column);
  if (writeLockState.columnLocked
    || replacements.some(change => writeLockState.lockedRowIds.has(change.id.trim()))) {
    throw new Error('纪要已锁定，已取消替换。');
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
    const hostForTokens = bridge.runtime.services.host;
    domainResult = await previewTokenSavingsItemFromDomain({
      item: { id: item.id, label: item.label, original: item.original, blocked: item.blocked },
      source,
      aiGateway: bridge.runtime.services.ai,
      logger: getUiLogger(),
      signal,
      // Always use the real host tokenizer when available (manual preview
      // path) — the domain then compares REAL token counts, not chars.
      ...(hostForTokens && typeof hostForTokens.getTokenCountAsync === 'function'
        ? { host: hostForTokens }
        : {}),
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
  // Universal protection recheck (all sources, including chronicle).
  if (getWorldbookCompressionBlockFromDomain('', candidateText) !== undefined) {
    return { item, skipped: '没有通过复核的压缩结果' };
  }
  const [beforeRes, afterRes] = await Promise.all([
    resolveTokenCount(item.original),
    resolveTokenCount(candidateText),
  ]);
  // Master (`measureTextTokens_ACU`): reject unless the candidate uses
  // STRICTLY fewer tokens. The old `after >= before && charLonger` check
  // was dead code (the domain pipeline already guarantees char-shorter
  // when no counter was injected), letting token-heavier candidates pass.
  if (afterRes.count >= beforeRes.count || afterRes.count <= 0) {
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
    try {
      const preset = bridge.runtime.services.settings.resolveApiPreset('supportAssistant', name);
      return preset ? { name: preset.name, model: preset.model, endpoint: preset.endpoint } : null;
    } catch {
      return null;
    }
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

export interface TableCheckpointIntegrity {
  readonly algorithm: 'fnv1a';
  readonly payloadHash: string;
}

export interface TableCheckpointTemplateSnapshot {
  /** Active global template preset name at export time. */
  readonly presetName: string;
  /** Per-chat override preset name (`chatTemplateOverrides[chatId]`), if any. */
  readonly chatOverridePresetName: string | null;
  /**
   * Resolved active template JSON at export time: the current chat's actual
   * live catalog template structure (header-only sheets), falling back to
   * the chat-scoped override preset, then the global active template.
   */
  readonly templateJson: string;
  /** Parsed template catalog (legacy files and parsed v3 templateJson). */
  readonly data?: TableCatalog;
}

export interface TableCheckpointGuideSnapshot {
  /**
   * Per-isolation sheet guide stored in chat meta, when present. Legacy
   * catalog-shaped guides (`guideSnapshot.data`) are converted into this
   * v3 meta guide at parse time and also retained verbatim as `data`.
   */
  readonly guide: UdbV3ChatSheetGuide | null;
  /** Raw legacy catalog-shaped guide, when the source file carried one. */
  readonly data?: TableCatalog;
}

/** Legacy (`d681465c` `acu-table-checkpoint`) file shape accepted on import. */
export interface LegacyTableCheckpointFile {
  readonly format: typeof LEGACY_TABLE_CHECKPOINT_FORMAT;
  readonly version: 1;
  readonly createdAt: number;
  readonly source: { readonly storageMode: 'native' | 'sqlite' };
  readonly tableSnapshot: TableCatalog;
  readonly templateSnapshot: { readonly data: TableCatalog; readonly presetName: string };
  readonly guideSnapshot: { readonly data: TableCatalog };
  readonly integrity: TableCheckpointIntegrity;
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
  /**
   * FNV-1a integrity over the canonical payload (master `payloadHash_ACU`).
   * Optional in the type so internally reconstructed checkpoints (which are
   * re-validated structurally at restore time) remain representable; files
   * parsed from disk always carry a verified hash.
   */
  readonly integrity?: TableCheckpointIntegrity;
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

// ─── Checkpoint integrity (master `payloadHash_ACU` / `hashUserInput_ACU`) ───

function canonicalizeCheckpointValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeCheckpointValue);
  if (!isRecordValue(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    out[key] = canonicalizeCheckpointValue(value[key]);
  }
  return out;
}

/**
 * Verbatim port of master's production `hashUserInput_ACU`
 * (`d681465c` shared/utils.ts): trim + CRLF normalization, then the
 * shift-add FNV-1a multiply, rendered base-36.
 */
export function hashCheckpointUserInput(text: string): string {
  if (!text) return '';
  const normalized = String(text).trim().replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  return hash.toString(36);
}

/** Standard unsigned FNV-1a (imul) hex rendering used by some signers. */
function fnv1aImulHex(text: string): string {
  const normalized = String(text).trim().replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash = Math.imul(hash ^ normalized.charCodeAt(i), 16777619);
  }
  return (hash >>> 0).toString(16);
}

function checkpointPayloadHashVariants(payload: unknown): ReadonlySet<string> {
  const canonical = JSON.stringify(canonicalizeCheckpointValue(payload));
  return new Set([hashCheckpointUserInput(canonical), fnv1aImulHex(canonical)]);
}

/** Computes the master-style integrity hash for a checkpoint payload. */
export function computeCheckpointPayloadHash(payload: unknown): string {
  return hashCheckpointUserInput(JSON.stringify(canonicalizeCheckpointValue(payload)));
}

/** Alias for {@link computeCheckpointPayloadHash}. */
export const computeTableCheckpointIntegrityHash = computeCheckpointPayloadHash;
/** Alias for {@link computeCheckpointPayloadHash}. */
export const hashTableCheckpointPayload = computeCheckpointPayloadHash;

function toV3CheckpointPayload(checkpoint: Omit<TableCheckpointFile, 'integrity'>): Record<string, unknown> {
  return {
    format: checkpoint.format,
    version: checkpoint.version,
    exportedAt: checkpoint.exportedAt,
    isolationKey: checkpoint.isolationKey,
    chatId: checkpoint.chatId,
    source: { storageMode: checkpoint.source.storageMode },
    catalog: sheetsOnlyCatalog(checkpoint.catalog),
    templateSnapshot: {
      presetName: checkpoint.templateSnapshot.presetName,
      chatOverridePresetName: checkpoint.templateSnapshot.chatOverridePresetName,
      templateJson: checkpoint.templateSnapshot.templateJson,
      ...(checkpoint.templateSnapshot.data !== undefined
        ? { data: checkpoint.templateSnapshot.data }
        : {}),
    },
    guideSnapshot: {
      guide: checkpoint.guideSnapshot.guide,
      ...(checkpoint.guideSnapshot.data !== undefined ? { data: checkpoint.guideSnapshot.data } : {}),
    },
  };
}

/** Signs a v3 checkpoint payload with the master FNV-1a integrity hash. */
export function signTableCheckpointFile(
  checkpoint: Omit<TableCheckpointFile, 'integrity'>,
): TableCheckpointFile {
  const payload = toV3CheckpointPayload(checkpoint);
  return {
    ...checkpoint,
    integrity: { algorithm: 'fnv1a', payloadHash: computeCheckpointPayloadHash(payload) },
  };
}

/** Alias for {@link signTableCheckpointFile}. */
export const computeTableCheckpointIntegrity = signTableCheckpointFile;

function readCheckpointIntegrity(raw: Record<string, unknown>): TableCheckpointIntegrity {
  const integrity = raw['integrity'];
  if (!isRecordValue(integrity)) {
    throw new Error('Checkpoint 缺少完整性信息。');
  }
  if (integrity['algorithm'] !== 'fnv1a') {
    throw new Error('不支持的完整性算法。');
  }
  const payloadHash = typeof integrity['payloadHash'] === 'string' ? integrity['payloadHash'] : '';
  if (!payloadHash) {
    throw new Error('Checkpoint 缺少完整性哈希。');
  }
  return { algorithm: 'fnv1a', payloadHash };
}

function verifyCheckpointIntegrity(
  payloadHash: string,
  payloadCandidates: readonly unknown[],
): boolean {
  for (const payload of payloadCandidates) {
    if (checkpointPayloadHashVariants(payload).has(payloadHash)) return true;
  }
  return false;
}

function rawPayloadWithoutIntegrity(raw: Record<string, unknown>): Record<string, unknown> {
  const { integrity: _integrity, ...payload } = raw;
  return payload;
}

/**
 * Canonical row validation mirroring master's
 * `validateCanonicalCheckpointData_ACU`: header must start with `row_id`,
 * every data row must match header width and carry a non-empty unique row_id.
 */
function assertCanonicalCheckpointCatalog(catalog: unknown, label: string): void {
  if (!isRecordValue(catalog)) {
    throw new Error(`${label} 必须是对象。`);
  }
  const entries = Object.entries(catalog).filter(([key]) => key.startsWith('sheet_'));
  if (entries.length === 0) {
    throw new Error(`${label} 至少需要一张 sheet_ 表。`);
  }
  for (const [sheetKey, sheet] of entries) {
    if (!isRecordValue(sheet) || typeof sheet['name'] !== 'string' || !Array.isArray(sheet['content'])) {
      throw new Error(`${label}.${sheetKey} 不是有效表格。`);
    }
    const content = sheet['content'] as unknown[];
    const header = content[0];
    if (!Array.isArray(header) || header.length === 0 || header[0] !== 'row_id') {
      throw new Error(`${label}.${sheetKey} 表头不合法：首列必须是 row_id。`);
    }
    const rowIds = new Set<string>();
    for (let rowIndex = 1; rowIndex < content.length; rowIndex += 1) {
      const row = content[rowIndex];
      if (!Array.isArray(row)) {
        throw new Error(`${label}.${sheetKey} 第 ${rowIndex} 行不是有效行。`);
      }
      const rawRowId = row[0];
      const rowId = rawRowId === null || rawRowId === undefined ? '' : String(rawRowId).trim();
      if (!rowId) {
        throw new Error(`${label}.${sheetKey} 第 ${rowIndex} 行 row_id 为空。`);
      }
      if (row.length !== header.length) {
        throw new Error(`${label}.${sheetKey} 第 ${rowIndex} 行宽度与表头不一致（row_width_mismatch）。`);
      }
      if (rowIds.has(rowId)) {
        throw new Error(`${label}.${sheetKey} 第 ${rowIndex} 行 row_id 重复：${rowId}。`);
      }
      rowIds.add(rowId);
    }
  }
}

function checkpointSheetKeys(catalog: Record<string, unknown>): string[] {
  return Object.keys(catalog).filter(key => key.startsWith('sheet_')).sort();
}

function assertMatchingCheckpointSheetSchema(
  left: unknown,
  right: unknown,
  sheetKey: string,
  leftLabel: string,
  rightLabel: string,
): void {
  const leftRecord = isRecordValue(left) ? left : {};
  const rightRecord = isRecordValue(right) ? right : {};
  const leftUid = String(leftRecord['uid'] || sheetKey);
  const rightUid = String(rightRecord['uid'] || sheetKey);
  if (leftUid !== rightUid) {
    throw new Error(`${leftLabel}.${sheetKey} 与 ${rightLabel}.${sheetKey} 的 uid 不一致。`);
  }
  if (leftRecord['name'] !== rightRecord['name']) {
    throw new Error(`${leftLabel}.${sheetKey} 与 ${rightLabel}.${sheetKey} 的名称不一致。`);
  }
  const leftHeader = Array.isArray(leftRecord['content']) ? (leftRecord['content'] as unknown[])[0] : undefined;
  const rightHeader = Array.isArray(rightRecord['content']) ? (rightRecord['content'] as unknown[])[0] : undefined;
  if (!Array.isArray(leftHeader) || !Array.isArray(rightHeader) || leftHeader.length !== rightHeader.length) {
    throw new Error(`${leftLabel}.${sheetKey} 与 ${rightLabel}.${sheetKey} 的表头宽度不一致。`);
  }
  for (let i = 0; i < leftHeader.length; i += 1) {
    if (leftHeader[i] !== rightHeader[i]) {
      throw new Error(`${leftLabel}.${sheetKey} 与 ${rightLabel}.${sheetKey} 的第 ${i} 列表头不一致。`);
    }
  }
}

/**
 * Schema consistency between catalog snapshots, mirroring master's
 * `assertCheckpointSchemaConsistency_ACU`: template and guide must cover the
 * same sheet set, every table sheet must exist in the template, and shared
 * sheets must agree on uid/name/headers.
 */
function assertCheckpointSchemaConsistency(
  tableCatalog: Record<string, unknown>,
  templateCatalog: Record<string, unknown>,
  guideCatalog: Record<string, unknown> | null,
  labels: { readonly table: string; readonly template: string; readonly guide: string },
): void {
  if (guideCatalog) {
    const templateKeys = checkpointSheetKeys(templateCatalog);
    const guideKeys = checkpointSheetKeys(guideCatalog);
    if (templateKeys.length !== guideKeys.length || templateKeys.some((key, i) => key !== guideKeys[i])) {
      throw new Error(`${labels.template} 与 ${labels.guide} 的 sheet_ 集合不一致。`);
    }
    for (const key of templateKeys) {
      assertMatchingCheckpointSheetSchema(templateCatalog[key], guideCatalog[key], key, labels.template, labels.guide);
    }
  }
  const templateKeys = new Set(checkpointSheetKeys(templateCatalog));
  for (const key of checkpointSheetKeys(tableCatalog)) {
    if (!templateKeys.has(key)) {
      throw new Error(`${labels.table}.${key} 在 ${labels.template} 中不存在。`);
    }
    assertMatchingCheckpointSheetSchema(tableCatalog[key], templateCatalog[key], key, labels.table, labels.template);
  }
}

/**
 * Repairs the historic `auto_merged` over-wide tail rows (master
 * `repairLegacyAutoMergedRowTails_ACU`) in place on cloned catalogs. Returns
 * true when any row was truncated. Callers verify integrity BEFORE this.
 */
function repairCheckpointAutoMergedTails(catalogs: readonly Record<string, unknown>[]): boolean {
  let repaired = false;
  for (const catalog of catalogs) {
    for (const key of checkpointSheetKeys(catalog)) {
      const sheet = catalog[key];
      if (!isRecordValue(sheet) || !Array.isArray(sheet['content']) || !Array.isArray((sheet['content'] as unknown[])[0])) continue;
      const content = sheet['content'] as unknown[][];
      const width = (content[0] as unknown[]).length;
      for (let i = 1; i < content.length; i += 1) {
        const row = content[i];
        if (Array.isArray(row) && row.length > width && row[row.length - 1] === 'auto_merged') {
          content[i] = row.slice(0, width);
          repaired = true;
        }
      }
    }
  }
  return repaired;
}

function normalizeCheckpointCatalogClone(value: unknown, label: string): Record<string, unknown> {
  if (!isRecordValue(value)) {
    throw new Error(`${label} 必须是对象。`);
  }
  const cloned = cloneCheckpointJson(value) as Record<string, unknown>;
  const sheetKeys = checkpointSheetKeys(cloned);
  if (sheetKeys.length === 0) {
    throw new Error(`${label} 至少需要一张 sheet_ 表。`);
  }
  for (const key of sheetKeys) {
    const sheet = cloned[key];
    if (!isRecordValue(sheet) || typeof sheet['name'] !== 'string' || !Array.isArray(sheet['content']) || !Array.isArray((sheet['content'] as unknown[])[0])) {
      throw new Error(`${label}.${key} 不是有效表格。`);
    }
  }
  return cloned;
}

function sheetsOnlyCatalog(catalog: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of checkpointSheetKeys(catalog)) {
    out[key] = catalog[key];
  }
  return out;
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

/** Header-only live template catalog derived from the current chat catalog. */
function buildLiveTemplateCatalog(catalog: TableCatalog): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const mate = (catalog as unknown as Record<string, unknown>)['mate'];
  if (isRecordValue(mate)) {
    out['mate'] = cloneCheckpointJson(mate);
  }
  for (const { sheetKey, sheet } of getSortedSheets(catalog)) {
    if (!isSheetKey(sheetKey)) continue;
    const cloned = cloneCheckpointJson(sheet) as unknown as Record<string, unknown>;
    const content = Array.isArray(sheet.content) ? sheet.content : [];
    cloned['content'] = content.length > 0 && Array.isArray(content[0]) ? [[...content[0]]] : [['row_id']];
    out[sheetKey] = cloned;
  }
  return out;
}

/**
 * Builds a FULL checkpoint of the current chat / isolation scope: catalog,
 * template snapshot, and the per-isolation sheet guide from chat metadata.
 * The template snapshot is the current chat's ACTUAL active template —
 * live catalog header-only structure (which already reflects a chat-scoped
 * override applied to this chat), falling back to the chat override preset
 * JSON, then the global active template — never only the global preset
 * (PR-22). The file carries a master-style FNV-1a `integrity` hash over the
 * canonical payload. Returns `null` when unbound or no catalog is loaded.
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
  const exportedAtMs = Date.now();
  const exportedAt = new Date(exportedAtMs).toISOString();
  let guide: UdbV3ChatSheetGuide | null = null;
  try {
    guide = new UdbChatMetaStore().getSheetGuide(host.getChat(), isolationKey);
  } catch (error) {
    getUiLogger().warn('[ui-bridge] 读取指导表快照失败:', error);
  }
  const clonedCatalog = cloneCatalog(catalog);
  if (!guide) {
    try {
      const liveSheets = getSortedSheets(clonedCatalog).filter(({ sheetKey }) => isSheetKey(sheetKey));
      if (liveSheets.length > 0) {
        guide = buildMetaGuideFromLegacyGuideCatalog(clonedCatalog, exportedAtMs);
      }
    } catch (error) {
      getUiLogger().warn('[ui-bridge] 构建指导表快照失败:', error);
    }
  }
  const liveTemplate = buildLiveTemplateCatalog(clonedCatalog);
  const liveSheetCount = Object.keys(liveTemplate).filter(key => key.startsWith('sheet_')).length;
  let templateJson = '';
  if (liveSheetCount > 0) {
    templateJson = JSON.stringify(liveTemplate);
  } else if (chatOverridePresetName) {
    const overridePreset = settings.listTemplatePresets().find(preset => preset.name === chatOverridePresetName);
    if (overridePreset?.templateJson) templateJson = overridePreset.templateJson;
  }
  if (!templateJson) {
    templateJson = settings.getActiveTemplateJson();
  }
  return signTableCheckpointFile({
    format: TABLE_CHECKPOINT_FORMAT,
    version: 1,
    exportedAt,
    isolationKey,
    chatId,
    source: { storageMode: 'sqlite' },
    catalog: clonedCatalog,
    templateSnapshot: {
      presetName: settings.getActiveProfile().activeTemplatePresetName ?? '',
      chatOverridePresetName,
      templateJson,
    },
    guideSnapshot: { guide },
  });
}

function parseLegacyTableCheckpointFile(raw: Record<string, unknown>): TableCheckpointFile {
  if (raw['version'] !== 1) {
    throw new Error(`不支持的 Checkpoint 版本：${String(raw['version'])}。`);
  }
  const createdAt = raw['createdAt'];
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt) || createdAt <= 0) {
    throw new Error('Checkpoint createdAt 无效。');
  }
  const source = raw['source'];
  if (!isRecordValue(source) || (source['storageMode'] !== 'native' && source['storageMode'] !== 'sqlite')) {
    throw new Error('Checkpoint 来源存储模式无效。');
  }
  const templateSnapshot = raw['templateSnapshot'];
  const guideSnapshot = raw['guideSnapshot'];
  if (!isRecordValue(templateSnapshot) || !isRecordValue(guideSnapshot)) {
    throw new Error('Checkpoint 缺少模板、指导表或完整性信息。');
  }
  const integrity = readCheckpointIntegrity(raw);

  const tableSnapshot = normalizeCheckpointCatalogClone(raw['tableSnapshot'], 'tableSnapshot');
  const templateData = normalizeCheckpointCatalogClone(templateSnapshot['data'], 'templateSnapshot.data');
  const guideDataRaw = guideSnapshot['data'];
  if (!isRecordValue(guideDataRaw) || !Object.keys(guideDataRaw).some(key => key.startsWith('sheet_'))) {
    throw new Error('guideSnapshot.data 不包含有效指导表。');
  }
  const guideData = normalizeCheckpointCatalogClone(guideDataRaw, 'guideSnapshot.data');

  const presetName = typeof templateSnapshot['presetName'] === 'string' ? templateSnapshot['presetName'] : '';
  const reconstructedPayload = {
    format: LEGACY_TABLE_CHECKPOINT_FORMAT,
    version: 1,
    createdAt,
    source: { storageMode: source['storageMode'] },
    tableSnapshot,
    templateSnapshot: { data: templateData, presetName },
    guideSnapshot: { data: guideData },
  };
  // Verify the file's own hash BEFORE repairing historic auto_merged tails,
  // exactly like master; a tampered file must never be "repaired" into trust.
  if (!verifyCheckpointIntegrity(integrity.payloadHash, [reconstructedPayload, rawPayloadWithoutIntegrity(raw)])) {
    throw new Error('Checkpoint 完整性校验失败，文件可能已损坏或被篡改。');
  }

  repairCheckpointAutoMergedTails([tableSnapshot, templateData, guideData]);
  assertCanonicalCheckpointCatalog(tableSnapshot, 'tableSnapshot');
  assertCanonicalCheckpointCatalog(templateData, 'templateSnapshot.data');
  assertCanonicalCheckpointCatalog(guideData, 'guideSnapshot.data');
  assertCheckpointSchemaConsistency(tableSnapshot, templateData, guideData, {
    table: 'tableSnapshot',
    template: 'templateSnapshot.data',
    guide: 'guideSnapshot.data',
  });

  const guide = buildMetaGuideFromLegacyGuideCatalog(guideData as TableCatalog, createdAt);
  return signTableCheckpointFile({
    format: TABLE_CHECKPOINT_FORMAT,
    version: 1,
    exportedAt: new Date(createdAt).toISOString(),
    isolationKey: typeof raw['isolationKey'] === 'string' ? raw['isolationKey'] : '',
    chatId: typeof raw['chatId'] === 'string' ? raw['chatId'] : '',
    source: { storageMode: 'sqlite' },
    catalog: sheetsOnlyCatalog(tableSnapshot) as TableCatalog,
    templateSnapshot: {
      presetName,
      chatOverridePresetName: null,
      templateJson: '',
      data: cloneCheckpointJson(templateData) as TableCatalog,
    },
    guideSnapshot: { guide, data: cloneCheckpointJson(guideData) as TableCatalog },
  });
}

function parseV3TableCheckpointFile(raw: Record<string, unknown>): TableCheckpointFile {
  if (raw['version'] !== 1) {
    throw new Error(`不支持的 Checkpoint 版本：${String(raw['version'])}。`);
  }
  const integrity = readCheckpointIntegrity(raw);

  const catalog = normalizeCheckpointCatalogClone(raw['catalog'], 'catalog');

  const templateSnapshot = raw['templateSnapshot'];
  if (!isRecordValue(templateSnapshot)) {
    throw new Error('Checkpoint 缺少模板信息。');
  }
  const templateJson = typeof templateSnapshot['templateJson'] === 'string' ? templateSnapshot['templateJson'] : '';
  if (!templateJson.trim()) {
    throw new Error('Checkpoint templateSnapshot.templateJson 无效。');
  }
  let parsedTemplate: unknown;
  try {
    parsedTemplate = JSON.parse(templateJson) as unknown;
  } catch {
    throw new Error('Checkpoint templateSnapshot.templateJson 不是有效 JSON。');
  }
  const templateData = normalizeCheckpointCatalogClone(parsedTemplate, 'templateSnapshot.data');

  const guideSnapshot = raw['guideSnapshot'];
  if (!isRecordValue(guideSnapshot)) {
    throw new Error('Checkpoint 缺少指导表信息。');
  }
  let guide: UdbV3ChatSheetGuide | null = null;
  let guideData: TableCatalog | undefined;
  const rawGuide = guideSnapshot['guide'];
  if (rawGuide !== null && rawGuide !== undefined) {
    if (!isRecordValue(rawGuide) || !Array.isArray(rawGuide['sheets'])) {
      throw new Error('Checkpoint guideSnapshot.guide 无效。');
    }
    guide = cloneCheckpointJson(rawGuide) as unknown as UdbV3ChatSheetGuide;
  }
  if (guideSnapshot['data'] !== undefined) {
    const normalizedGuideData = normalizeCheckpointCatalogClone(guideSnapshot['data'], 'guideSnapshot.data');
    guideData = normalizedGuideData as TableCatalog;
    if (!guide) {
      const exportedAtForGuide = typeof raw['exportedAt'] === 'number' && Number.isFinite(raw['exportedAt'] as number)
        ? (raw['exportedAt'] as number)
        : Date.now();
      guide = readMetaGuideCandidate(normalizedGuideData, 'guideSnapshot.data', exportedAtForGuide);
    }
  }

  const exportedAtRaw = raw['exportedAt'];
  let exportedAt = '';
  if (typeof exportedAtRaw === 'string' && Number.isFinite(Date.parse(exportedAtRaw))) {
    exportedAt = exportedAtRaw;
  } else if (typeof exportedAtRaw === 'number' && Number.isFinite(exportedAtRaw) && exportedAtRaw > 0) {
    exportedAt = new Date(exportedAtRaw).toISOString();
  } else {
    throw new Error('Checkpoint exportedAt 无效。');
  }

  const source = raw['source'];
  if (source !== undefined
    && (!isRecordValue(source) || (source['storageMode'] !== 'native' && source['storageMode'] !== 'sqlite'))) {
    throw new Error('Checkpoint 来源存储模式无效。');
  }

  assertCanonicalCheckpointCatalog(catalog, 'catalog');
  assertCanonicalCheckpointCatalog(templateData, 'templateSnapshot.data');
  assertCheckpointSchemaConsistency(
    sheetsOnlyCatalog(catalog),
    templateData,
    null,
    { table: 'catalog', template: 'templateSnapshot.data', guide: 'guideSnapshot.data' },
  );

  const presetName = typeof templateSnapshot['presetName'] === 'string' ? templateSnapshot['presetName'] : '';
  const overrideRaw = templateSnapshot['chatOverridePresetName'];
  const chatOverridePresetName = typeof overrideRaw === 'string' && overrideRaw.trim() ? overrideRaw : null;

  const unsigned: Omit<TableCheckpointFile, 'integrity'> = {
    format: TABLE_CHECKPOINT_FORMAT,
    version: 1,
    exportedAt,
    isolationKey: typeof raw['isolationKey'] === 'string' ? raw['isolationKey'] : '',
    chatId: typeof raw['chatId'] === 'string' ? raw['chatId'] : '',
    source: { storageMode: 'sqlite' },
    catalog: sheetsOnlyCatalog(catalog) as TableCatalog,
    templateSnapshot: {
      presetName,
      chatOverridePresetName,
      templateJson,
      data: cloneCheckpointJson(templateData) as TableCatalog,
    },
    guideSnapshot: {
      guide,
      ...(guideData !== undefined ? { data: guideData } : {}),
    },
  };
  const unsignedWithoutTemplateData: Omit<TableCheckpointFile, 'integrity'> = {
    ...unsigned,
    templateSnapshot: {
      presetName,
      chatOverridePresetName,
      templateJson,
    },
  };
  if (!verifyCheckpointIntegrity(integrity.payloadHash, [
    rawPayloadWithoutIntegrity(raw),
    toV3CheckpointPayload(unsigned),
    toV3CheckpointPayload(unsignedWithoutTemplateData),
  ])) {
    throw new Error('Checkpoint 完整性校验失败，文件可能已损坏或被篡改。');
  }
  // Re-sign the normalized payload so downstream restore verification is
  // over exactly the object handed out here (master re-signs after repair).
  return signTableCheckpointFile(unsigned);
}

/**
 * STRICT checkpoint import parser (P0-16). Accepts only:
 * - legacy `d681465c` checkpoints (`acu-table-checkpoint`, v1, native/sqlite)
 *   with a verified FNV-1a integrity hash, canonical rows, and
 *   template/guide/table schema consistency; and
 * - current v3 checkpoints (`udb_v3_checkpoint`, v1) with a verified
 *   integrity hash, canonical catalog rows, and a template snapshot that
 *   covers every catalog sheet.
 * Plain template JSONs, bare `{ sheet_*: … }` fragments, `{ catalog }`
 * wrappers, wrong format/version files, and corrupted or integrity-
 * mismatched files are all REJECTED here — before any restore/purge can
 * run. Throws a descriptive `Error`. Pure: needs no bridge.
 */
export function parseTableCheckpointFile(raw: unknown): TableCheckpointFile {
  assertSafeCheckpointValue(raw, '$');
  if (!isRecordValue(raw)) {
    throw new Error('Checkpoint 文件必须是 JSON 对象。');
  }
  const format = raw['format'];
  if (format === LEGACY_TABLE_CHECKPOINT_FORMAT) {
    return parseLegacyTableCheckpointFile(raw);
  }
  if (format === TABLE_CHECKPOINT_FORMAT) {
    return parseV3TableCheckpointFile(raw);
  }
  throw new Error('不支持的 Checkpoint 格式。');
}

/**
 * Strict validator alias for {@link parseTableCheckpointFile}: returns the
 * normalized, integrity-verified checkpoint or throws. Import flows must
 * run this (via the parser) before any purge/restore step.
 */
export function validateTableCheckpointFile(raw: unknown): TableCheckpointFile {
  return parseTableCheckpointFile(raw);
}

/** True when `raw` is a strictly valid checkpoint file (see parser). */
export function isValidTableCheckpointFile(raw: unknown): boolean {
  try {
    parseTableCheckpointFile(raw);
    return true;
  } catch {
    return false;
  }
}

/**
 * Restore-time guard, evaluated BEFORE `purgeChatData()` can run: the
 * checkpoint must carry a supported format/version and a canonical catalog,
 * its template (when present) must cover the catalog, and an integrity hash
 * — when present on an internally reconstructed checkpoint — must verify.
 * Legacy-format objects are normalized through the strict parser first.
 */
function assertRestorableTableCheckpoint(checkpoint: TableCheckpointFile): TableCheckpointFile {
  if (!isRecordValue(checkpoint)) {
    throw new Error('Checkpoint 文件必须是 JSON 对象。');
  }
  const format = (checkpoint as Record<string, unknown>)['format'];
  if (format === LEGACY_TABLE_CHECKPOINT_FORMAT) {
    return parseTableCheckpointFile(checkpoint);
  }
  if (format !== TABLE_CHECKPOINT_FORMAT) {
    throw new Error('不支持的 Checkpoint 格式。');
  }
  if (checkpoint.version !== 1) {
    throw new Error(`不支持的 Checkpoint 版本：${String(checkpoint.version)}。`);
  }
  assertCanonicalCheckpointCatalog(checkpoint.catalog as Record<string, unknown>, 'catalog');
  if (!isRecordValue(checkpoint.templateSnapshot)) {
    throw new Error('Checkpoint 缺少模板信息。');
  }
  if (!isRecordValue(checkpoint.guideSnapshot)) {
    throw new Error('Checkpoint 缺少指导表信息。');
  }

  const templateSnapshot = checkpoint.templateSnapshot;
  let templateCatalog: Record<string, unknown> | null = null;
  if (templateSnapshot?.data !== undefined) {
    templateCatalog = normalizeCheckpointCatalogClone(templateSnapshot.data, 'templateSnapshot.data');
  } else if (typeof templateSnapshot?.templateJson === 'string' && templateSnapshot.templateJson.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(templateSnapshot.templateJson) as unknown;
    } catch {
      throw new Error('Checkpoint templateSnapshot.templateJson 不是有效 JSON。');
    }
    templateCatalog = normalizeCheckpointCatalogClone(parsed, 'templateSnapshot.data');
  }
  if (templateCatalog) {
    assertCanonicalCheckpointCatalog(templateCatalog, 'templateSnapshot.data');
    assertCheckpointSchemaConsistency(
      sheetsOnlyCatalog(checkpoint.catalog as Record<string, unknown>),
      templateCatalog,
      null,
      { table: 'catalog', template: 'templateSnapshot.data', guide: 'guideSnapshot.data' },
    );
  }

  if (checkpoint.integrity !== undefined) {
    const integrity = readCheckpointIntegrity(checkpoint as unknown as Record<string, unknown>);
    const rawRecord = checkpoint as unknown as Record<string, unknown>;
    if (!verifyCheckpointIntegrity(integrity.payloadHash, [
      toV3CheckpointPayload(checkpoint),
      rawPayloadWithoutIntegrity(rawRecord),
    ])) {
      throw new Error('Checkpoint 完整性校验失败，文件可能已损坏或被篡改。');
    }
  }
  return checkpoint;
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
  }
  // P0-02/P0-15: `purgeChatData()` may re-materialize the active default
  // template sheets into memory/SQLite; drop any sheet not present in the
  // incoming checkpoint so restore produces the exact checkpoint sheet set.
  const targetKeys = new Set(entries.map(([key]) => key));
  const existing = table.getCatalog();
  if (existing) {
    for (const { sheetKey } of getSortedSheets(existing)) {
      if (isSheetKey(sheetKey) && !targetKeys.has(sheetKey)) {
        await table.dropSheet(sheetKey, messageIndex);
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
  // Strict restore-time validation BEFORE any purge can run (P0-16): format,
  // version, canonical rows, template coverage, and integrity (when present
  // on this checkpoint object) are all verified up front.
  const effectiveCheckpoint: TableCheckpointFile = assertRestorableTableCheckpoint(checkpoint);
  const entries = readSheetEntries(effectiveCheckpoint.catalog, 'catalog');

  const previousCatalog = table.getCatalog() ? cloneCatalog(table.getCatalog() as TableCatalog) : null;
  const previousOverride = readChatOverridePresetName(chatId);
  const overrideToRestore = effectiveCheckpoint.templateSnapshot.chatOverridePresetName ?? previousOverride;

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

    const guide = effectiveCheckpoint.guideSnapshot.guide;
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
