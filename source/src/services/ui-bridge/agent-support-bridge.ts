/**
 * UI bridge for Agent worldbook control / Skillify / favorite worldbooks and
 * the built-in AI support assistant. Adapts the legacy presentation-v2/v3 API
 * onto vNext core, data gateways and services without Vue/Pinia/DOM deps.
 */

import {
  AGENT_FINAL_GENERATION_GREENLIGHT_COMMENT,
  AGENT_TAKEOVER_META_END,
  AGENT_TAKEOVER_META_START,
  AGENT_WORLDBOOK_CONFIG_COMMENT,
  AGENT_WORLDBOOK_SNAPSHOT_COMMENT,
  SKILL_META_END,
  SKILL_META_START,
} from '../../core/constants';
import {
  isDecisionRecallStandaloneActive,
  isLocalRecallActive,
  normalizeDecisionRecallSettings,
} from '../../core/defaults/decision';
import {
  createDefaultAgentContextSettings,
  createDefaultAgentDecisionPromptSegments,
  createDefaultAgentSkillifyPromptSegments,
  createDefaultAgentWorldbookControl,
  createDefaultAgentWorldbookControlSnapshot,
} from '../../core/defaults/settings';
import { getSillyTavernContext, getTavernHelper } from '../../core/host';
import type {
  AiTokenUsage,
  ApiConnectionTestResult,
  ApiProviderType,
  ChatCompletionMessage,
  FetchModelsResult,
} from '../../core/types/ai';
import type { WorldbookSkillMeta, WorldbookSkillMetaUpdatedBy } from '../../core/types/assistant';
import type { HostWorldbookData, WorldbookEntry } from '../../core/types/host';
import type {
  AgentContextSettings,
  AgentPlotExecutionMode,
  AgentWorldbookControl,
  AgentWorldbookControlMode,
  AgentWorldbookControlSnapshot,
  AgentWorldbookControlSnapshotEntry,
  AgentWorldbookPromptTemplates,
  AgentWorldbookScope,
  SupportAssistantSettings,
  SupportCustomApiConfig,
} from '../../core/types/settings';
import { isAbortError } from '../../core/utils/abort';
import { runWithConcurrency } from '../../core/utils/concurrency';
import { deepClone, isPlainObject, stableStringify } from '../../core/utils/json';
import {
  getRecentLogs,
  logWarn,
  type LogEntry,
} from '../../core/utils/logger';
import { estimateTokens } from '../../core/utils/token-estimate';
import { getCharacterExtraWorldbooks, getCharacterPrimaryWorldbook } from '../../data/gateways/character-gateway';
import {
  deleteWorldbookEntries,
  getWorldbookEntries,
  isLorebookNotFoundError,
  listWorldbookNames,
  upsertWorldbookEntries,
} from '../../data/gateways/worldbook-gateway';
import { AiClient, isRetryableAiError } from '../ai/ai-client';
import {
  findPresetByName,
  normalizeApiConfig,
  normalizePresetList,
  resolvePresetConfig,
} from '../ai/api-presets';
import {
  buildWorldbookEntryLabel,
  stripAgentTakeoverMetaBlock,
  stripWorldbookSkillMetaBlock,
} from '../assistant/agent-worldbook';
import {
  askSupportAssistant as askSupportAssistantCore,
  assertSafeHttpEndpoint,
  buildSupportDiagnostics as buildSupportDiagnosticsCore,
  normalizeSupportAssistantSettings,
  scrubDiagnosticText,
  type AiCompletionPort,
  type SupportDiagnosticsContext,
  type SupportDiagnosticsPort,
  type SupportPresetResolver,
  type SupportPresetTarget,
} from '../assistant/support-assistant';
import { isDatabaseGeneratedEntry } from '../worldbook/cleaner';
import { fetchAvailableModels_ACU, testApiConnection_ACU } from './ai-bridge';
import { saveSettings_ACU, settings_ACU } from './runtime-settings-bridge';

// ─── Public compatibility types ─────────────────────────────────────────────

export type AgentWorldbookControlMode_ACU = AgentWorldbookControlMode;
export type AgentPlotExecutionMode_ACU = AgentPlotExecutionMode;
export type AgentContextSettings_ACU = AgentContextSettings;
export type AgentWorldbookScope_ACU = AgentWorldbookScope;
export type AgentWorldbookControl_ACU = AgentWorldbookControl;
export type AgentWorldbookControlSnapshotEntry_ACU = AgentWorldbookControlSnapshotEntry;
export type AgentWorldbookControlSnapshot_ACU = AgentWorldbookControlSnapshot;
export type WorldbookSkillMeta_ACU = WorldbookSkillMeta;
export type WorldbookSkillMetaUpdatedBy_ACU = WorldbookSkillMetaUpdatedBy;

export interface PromptSegment_ACU {
  role: string;
  content: string;
  deletable: boolean;
  mainSlot?: string;
  isMain?: boolean;
  isMain2?: boolean;
}

export type AgentWorldbookConfigSource_ACU = 'worldbook' | 'legacy_settings' | 'default';

export interface AgentWorldbookControlReadResult_ACU {
  control: AgentWorldbookControl_ACU;
  source: AgentWorldbookConfigSource_ACU;
  bookName: string;
  entryUid?: string | number;
  duplicateCount: number;
  writableBookName: string;
  reason?: string;
}

export interface AgentWorldbookControlWriteResult_ACU {
  updated: boolean;
  bookName: string;
  entryUid?: string | number;
  reason?: string;
  stateConfirmed?: boolean;
  control: AgentWorldbookControl_ACU;
}

export interface AgentSkillifyCursor_ACU {
  bookName: string;
  uid: string | number;
}

export interface AgentSkillifySelectedEntry_ACU {
  bookName: string;
  uid: string | number;
}

export type AgentSkillifyProgressPhase_ACU = 'collecting' | 'processing' | 'retry' | 'saving' | 'entry_done' | 'complete' | 'error';

export interface AgentSkillifyProgressEvent_ACU {
  phase: AgentSkillifyProgressPhase_ACU;
  current: number;
  total: number;
  updated: number;
  skipped: number;
  failed: number;
  bookName?: string;
  uid?: string | number;
  attempt?: number;
  maxAttempts?: number;
  message?: string;
}

export interface AgentSkillifyEntryResult_ACU {
  status: 'updated' | 'skipped' | 'failed';
  bookName: string;
  uid: string | number;
  reason?: string;
  meta?: Pick<WorldbookSkillMeta_ACU, 'description' | 'triggerWhen' | 'tk'>;
}

export interface AgentSkillifyRunResult_ACU {
  totalCandidates: number;
  totalMatched: number;
  selectedForRun: number;
  remaining: number;
  truncated: boolean;
  nextCursor?: AgentSkillifyCursor_ACU;
  updated: number;
  skipped: number;
  failed: number;
  results: AgentSkillifyEntryResult_ACU[];
}

export interface AgentSkillifyOptions_ACU {
  presetName?: string;
  overwriteManual?: boolean;
  maxEntries?: number;
  selectedEntries?: AgentSkillifySelectedEntry_ACU[];
  maxConcurrency?: number;
  maxAiRetries?: number;
  cursor?: AgentSkillifyCursor_ACU;
  signal?: AbortSignal | null;
  onProgress?: (event: AgentSkillifyProgressEvent_ACU) => void;
}

export interface AgentWorldbookTakeoverEntryUpdate_ACU {
  bookName: string;
  uid: string | number;
}

export interface AgentWorldbookTakeoverResult_ACU {
  updated: boolean;
  reason?: string;
  bookNames: string[];
  selectionSignature: string;
  totalCandidates: number;
  disabled: number;
  failed: number;
  snapshot: AgentWorldbookControlSnapshot_ACU;
  updates: AgentWorldbookTakeoverEntryUpdate_ACU[];
}

export interface AgentWorldbookRestoreResult_ACU {
  updated: boolean;
  reason?: string;
  bookNames: string[];
  selectionSignature: string;
  restored: number;
  skipped: number;
  failed: number;
  updates: AgentWorldbookTakeoverEntryUpdate_ACU[];
}

export interface WorldbookSkillMetaSaveResult_ACU {
  updated: boolean;
  reason?: string;
  entry?: Record<string, any>;
}

export interface WorldbookSkillMetaReadResult_ACU {
  bookName: string;
  uid: string | number;
  comment: string;
  label: string;
  skillMeta: WorldbookSkillMeta_ACU;
}

export interface ClearWorldbookSkillMetaBlocksResult_ACU {
  total: number;
  cleared: number;
  skipped: number;
  failed: number;
  errors: Array<{ bookName: string; uid: string | number; reason: string }>;
}

export interface AgentWorldbookFilterAvailability_ACU {
  configuredMode: AgentWorldbookControlMode_ACU;
  control: AgentWorldbookControl_ACU;
  configSource: AgentWorldbookConfigSource_ACU;
  available: boolean;
  skillCount: number;
  bookNames: string[];
  configBookName: string;
  writableBookName: string;
  reason: 'available' | 'empty_scope' | 'no_card_agent_config' | 'not_agent_mode' | 'no_skill_data';
  skillMetas: WorldbookSkillMetaReadResult_ACU[];
}

export interface FavoriteWorldbookSkillStatus_ACU {
  bookName: string;
  exists: boolean;
  candidateCount: number;
  skilledCount: number;
}

export type FavoriteExistingCopyDecision_ACU = 'keep' | 'overwrite' | 'skip';
export type AuxWorldbookBindResult_ACU = 'bound' | 'already' | 'unavailable';

export interface FavoriteMountItemResult_ACU {
  sourceName: string;
  targetName: string;
  copy: 'created' | 'overwritten' | 'kept' | 'skipped' | 'failed';
  binding: AuxWorldbookBindResult_ACU | 'failed' | 'not_attempted';
  reason?: string;
}

export type FavoriteMountResult_ACU =
  | { ok: true; characterName: string; results: FavoriteMountItemResult_ACU[] }
  | { ok: false; reason: 'no_character' };

export interface FavoriteWorldbookWriteResult_ACU {
  names: string[];
  saved: boolean;
  error?: string;
}

export type SupportCustomApiFormat_ACU = ApiProviderType;
export type SupportAssistantSettings_ACU = SupportAssistantSettings;
export type SupportCustomApiConfig_ACU = SupportCustomApiConfig;

export interface SupportChatTurn_ACU {
  role: 'user' | 'assistant';
  content: string;
}

export interface SupportErrorHintSummary_ACU {
  id: string;
  summary: string;
  steps: string[];
}

export interface SupportOfflineErrorItem_ACU {
  timestamp: string;
  tag: string;
  message: string;
  hint: SupportErrorHintSummary_ACU | null;
}

export interface SupportDiagnosticsOptions_ACU {
  uiModeLabel?: string;
  resolveErrorHint?: (entry: any) => SupportErrorHintSummary_ACU | null;
  maxLogs?: number;
}

export interface SupportDiagnosticsSnapshot_ACU {
  text: string;
  errorCount: number;
  warnCount: number;
  recentErrors: SupportOfflineErrorItem_ACU[];
}

export interface SupportAgentProgress_ACU {
  phase: 'analyzing' | 'reading_kb' | 'answering';
  message: string;
  topicTitles?: string[];
}

export interface AskSupportAssistantOptions_ACU {
  question: string;
  history: readonly SupportChatTurn_ACU[];
  settings: SupportAssistantSettings_ACU;
  uiModeLabel?: string;
  diagnosticsOptions?: SupportDiagnosticsOptions_ACU;
  signal?: AbortSignal | null;
  onProgress?: (progress: SupportAgentProgress_ACU) => void;
}

export interface AskSupportAssistantResult_ACU {
  reply: string;
  matchedTopics: Array<{ id: string; title: string }>;
  lookupRounds: number;
  usedDiagnostics: boolean;
  apiLabel: string;
  model: string;
  usage?: AiTokenUsage;
}

export interface SupportApiResolution_ACU {
  ok: boolean;
  label: string;
  model: string;
  error?: string;
}

export interface SupportCustomApiFormatOption_ACU {
  value: SupportCustomApiFormat_ACU;
  label: string;
}

export const SUPPORT_CUSTOM_API_FORMAT_OPTIONS_ACU: readonly SupportCustomApiFormatOption_ACU[] = [
  { value: 'openai_compat', label: '兼容 OpenAI' },
  { value: 'openai_responses', label: '兼容 OpenAI Responses' },
  { value: 'claude_messages', label: '兼容 Claude Messages' },
  { value: 'gemini_interactions', label: '兼容 Gemini Interactions' },
  { value: 'gemini_generate_content', label: '兼容 Gemini generateContent' },
];

// ─── Small helpers ──────────────────────────────────────────────────────────

function toText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && typeof (error as any).message === 'string') return (error as any).message;
  return String(error ?? '');
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function hasOwn(obj: unknown, key: string): boolean {
  return !!obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
}

function normalizeBookNameList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    const name = String(item ?? '').trim();
    if (name && !result.includes(name)) result.push(name);
  }
  return result;
}

function normalizeBookNamesForTakeover(value: unknown): string[] {
  return normalizeBookNameList(value).sort((left, right) => left.localeCompare(right));
}

/** Legacy FNV-1a string hash (signed base36) kept identical for comment fingerprints. */
function hashUserInput_ACU(text: string): string {
  if (!text) return '';
  const normalized = String(text).trim().replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  return hash.toString(36);
}

function normalizePositiveInt(value: unknown, fallback: number, min: number): number {
  const raw = Number(value);
  const base = Number.isFinite(raw) ? Math.trunc(raw) : fallback;
  return Math.max(min, Math.min(Number.MAX_SAFE_INTEGER, base));
}

function normalizeStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item ?? '').trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean);
  return [];
}

function getEntryKeywords(entry: any): string[] {
  return [...new Set([...normalizeStringArray(entry?.keys), ...normalizeStringArray(entry?.key)])];
}

function validUid(uid: unknown): uid is string | number {
  return uid !== null && uid !== undefined && String(uid).trim() !== '';
}

function sameUid(left: unknown, right: unknown): boolean {
  return validUid(left) && validUid(right) && String(left) === String(right);
}

function asWorldbookEntries(entries: Array<Record<string, any>>): WorldbookEntry[] {
  // upsertWorldbookEntries patches only present fields at runtime; partial entries are intentional.
  return entries as unknown as WorldbookEntry[];
}

// ─── Agent prompt / context settings ────────────────────────────────────────

const AGENT_CONTEXT_SETTINGS_LIMITS: Record<keyof AgentContextSettings_ACU, { min: number }> = {
  decisionRecentContextCharLimit: { min: 1 },
  decisionPreviousPlotCharLimit: { min: 1 },
  decisionWorldbookContentPreviewLimit: { min: 200 },
  decisionWorldbookCandidateLimit: { min: 1 },
  skillifyContentPreviewLimit: { min: 200 },
  skillifyMaxEntries: { min: 1 },
  plotWorldbookScanMessageLimit: { min: 1 },
  agentAiMaxRetries: { min: 1 },
  greenlightMinTkBudget: { min: 0 },
  greenlightMaxTkBudget: { min: 1 },
};

export function clonePromptSegments_ACU(value: PromptSegment_ACU[]): PromptSegment_ACU[] {
  return cloneJson(Array.isArray(value) ? value : []);
}

export function normalizeAgentContextSettings_ACU(value: unknown): AgentContextSettings_ACU {
  const source = isPlainObject(value) ? value : {};
  const defaults = createDefaultAgentContextSettings() as unknown as Record<string, number>;
  const result: Record<string, number> = {};
  for (const key of Object.keys(defaults) as Array<keyof AgentContextSettings_ACU>) {
    const raw = Number(source[key]);
    const base = Number.isFinite(raw) ? Math.trunc(raw) : defaults[key];
    result[key] = Math.max(AGENT_CONTEXT_SETTINGS_LIMITS[key].min, Math.min(Number.MAX_SAFE_INTEGER, base));
  }
  return result as unknown as AgentContextSettings_ACU;
}

function normalizeRole_ACU(value: unknown): string {
  const role = String(value || '').trim().toLowerCase();
  return role || 'user';
}

export function normalizeEditablePromptSegments_ACU(value: unknown, fallback: PromptSegment_ACU[]): PromptSegment_ACU[] {
  if (!Array.isArray(value)) return clonePromptSegments_ACU(fallback);
  return value
    .map((item) => (item && typeof item === 'object' ? item as Record<string, unknown> : null))
    .filter(Boolean)
    .map((item) => ({
      role: normalizeRole_ACU(item?.role),
      content: typeof item?.content === 'string' ? item.content : '',
      deletable: item?.deletable !== false,
      ...(typeof item?.mainSlot === 'string' && item.mainSlot ? { mainSlot: item.mainSlot } : {}),
      ...(item?.isMain === true ? { isMain: true } : {}),
      ...(item?.isMain2 === true ? { isMain2: true } : {}),
    }));
}

function normalizePromptSegments_ACU(value: unknown, fallback: PromptSegment_ACU[]): PromptSegment_ACU[] {
  const normalized = normalizeEditablePromptSegments_ACU(value, []).filter((item) => item.content.trim());
  return normalized.length > 0 ? normalized : clonePromptSegments_ACU(fallback);
}

export function getDefaultAgentDecisionPromptSegments_ACU(): PromptSegment_ACU[] {
  return cloneJson(createDefaultAgentDecisionPromptSegments() as unknown as PromptSegment_ACU[]);
}

export function getDefaultAgentSkillifyPromptSegments_ACU(): PromptSegment_ACU[] {
  return cloneJson(createDefaultAgentSkillifyPromptSegments() as unknown as PromptSegment_ACU[]);
}

function readPlotSettings(): Record<string, any> {
  const plot = (settings_ACU as any)?.plotSettings;
  return plot && typeof plot === 'object' && !Array.isArray(plot) ? plot as Record<string, any> : {};
}

function normalizePromptTemplates(value: unknown): AgentWorldbookPromptTemplates {
  const defaults = {
    agentDecisionPromptSegments: getDefaultAgentDecisionPromptSegments_ACU(),
    agentSkillifyPromptSegments: getDefaultAgentSkillifyPromptSegments_ACU(),
  };
  const source = isPlainObject(value) ? value : {};
  return {
    agentDecisionPromptSegments: normalizeEditablePromptSegments_ACU(
      source.agentDecisionPromptSegments,
      defaults.agentDecisionPromptSegments,
    ) as unknown as AgentWorldbookPromptTemplates['agentDecisionPromptSegments'],
    agentSkillifyPromptSegments: normalizeEditablePromptSegments_ACU(
      source.agentSkillifyPromptSegments,
      defaults.agentSkillifyPromptSegments,
    ) as unknown as AgentWorldbookPromptTemplates['agentSkillifyPromptSegments'],
  };
}

export function getAgentPromptTemplateDefaults_ACU(): AgentWorldbookPromptTemplates {
  return cloneJson(normalizePromptTemplates(readPlotSettings().agentPromptTemplates));
}

export function setAgentPromptTemplateDefaults_ACU(value: unknown): boolean {
  const plotSettings = (settings_ACU as any)?.plotSettings;
  if (!plotSettings || typeof plotSettings !== 'object' || Array.isArray(plotSettings)) return false;
  const hadPrevious = hasOwn(plotSettings, 'agentPromptTemplates');
  const previous = plotSettings.agentPromptTemplates;
  plotSettings.agentPromptTemplates = normalizePromptTemplates(value);
  try {
    if (saveSettings_ACU().saved) return true;
  } catch {
    // fall through to rollback
  }
  if (hadPrevious) plotSettings.agentPromptTemplates = previous;
  else delete plotSettings.agentPromptTemplates;
  return false;
}

// ─── Skill metadata codec / CRUD ────────────────────────────────────────────

const SKILL_META_PATTERN_SOURCE = /\n?<!--\s*ACU_SKILL_META_START\s*\n([\s\S]*?)\nACU_SKILL_META_END\s*-->\n?/.source;
const TAKEOVER_META_PATTERN_SOURCE = /\n?<!--\s*ACU_AGENT_WORLDBOOK_TAKEOVER_META_START\s*\n([\s\S]*?)\nACU_AGENT_WORLDBOOK_TAKEOVER_META_END\s*-->\n?/.source;

function stripSkillMetaBlock(comment: unknown): string {
  return stripWorldbookSkillMetaBlock(comment);
}

function isValidUpdatedBy(value: unknown): value is WorldbookSkillMetaUpdatedBy_ACU {
  return value === 'manual' || value === 'agent-skillify';
}

function normalizeSkillMetaTk(value: unknown): number {
  const raw = Number(value);
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.trunc(raw));
}

export function parseWorldbookSkillMetaFromComment_ACU(comment: unknown): WorldbookSkillMeta_ACU | null {
  const text = toText(comment);
  const match = new RegExp(SKILL_META_PATTERN_SOURCE).exec(text);
  if (!match) return null;
  try {
    const raw = JSON.parse(match[1].trim()) as Record<string, unknown>;
    if (raw.version !== 1) return null;
    return {
      version: 1,
      description: typeof raw.description === 'string' ? raw.description.trim() : '',
      triggerWhen: typeof raw.triggerWhen === 'string' ? raw.triggerWhen.trim() : '',
      tk: normalizeSkillMetaTk(raw.tk),
      updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
      updatedBy: isValidUpdatedBy(raw.updatedBy) ? raw.updatedBy : 'manual',
    };
  } catch {
    return null;
  }
}

function hasUsableSkillMeta(comment: unknown): boolean {
  const meta = parseWorldbookSkillMetaFromComment_ACU(comment);
  if (!meta) return false;
  return !!meta.description || !!meta.triggerWhen || (meta.tk ?? 0) > 0;
}

function normalizeSkillMetaDraft(
  draft: Partial<WorldbookSkillMeta_ACU>,
  updatedBy: WorldbookSkillMetaUpdatedBy_ACU = 'manual',
  now = Date.now(),
): WorldbookSkillMeta_ACU {
  const rawUpdatedAt = Number(draft.updatedAt);
  return {
    version: 1,
    description: typeof draft.description === 'string' ? draft.description.trim() : '',
    triggerWhen: typeof draft.triggerWhen === 'string' ? draft.triggerWhen.trim() : '',
    tk: normalizeSkillMetaTk(draft.tk),
    updatedAt: Number.isFinite(rawUpdatedAt) && rawUpdatedAt > 0 ? rawUpdatedAt : now,
    updatedBy: isValidUpdatedBy(draft.updatedBy) ? draft.updatedBy : updatedBy,
  };
}

function buildSkillMetaComment(comment: unknown, metaInput: Partial<WorldbookSkillMeta_ACU>, updatedBy: WorldbookSkillMetaUpdatedBy_ACU = 'manual'): string {
  const meta = normalizeSkillMetaDraft(metaInput, updatedBy);
  const baseComment = stripSkillMetaBlock(comment);
  if (!meta.description && !meta.triggerWhen) return baseComment;
  const metaBlock = `<!-- ${SKILL_META_START}\n${JSON.stringify(meta)}\n${SKILL_META_END} -->`;
  return [baseComment, metaBlock].filter(Boolean).join('\n\n');
}

function findEntryByUid(entries: readonly any[], uid: string | number): any | null {
  return entries.find((entry) => sameUid(entry?.uid, uid)) || null;
}

function validateSkillMetaTarget(bookName: string, uid: string | number | null | undefined): string | null {
  if (!bookName || !bookName.trim()) return '世界书名称为空';
  if (uid === null || uid === undefined || uid === '') return '世界书条目 uid 为空';
  return null;
}

export function isWorldbookEntrySkillifyCandidate_ACU(entry: Record<string, any>): boolean {
  if (!entry || entry.enabled === false) return false;
  if (String(entry.type || '').trim().toLowerCase() === 'constant') return false;
  if (isDatabaseGeneratedEntry(entry)) return false;
  return true;
}

export async function saveWorldbookEntrySkillMeta_ACU(
  bookName: string,
  uid: string | number,
  metaDraft: Partial<WorldbookSkillMeta_ACU>,
  updatedBy: WorldbookSkillMetaUpdatedBy_ACU = 'manual',
): Promise<WorldbookSkillMetaSaveResult_ACU> {
  const targetError = validateSkillMetaTarget(bookName, uid);
  if (targetError) return { updated: false, reason: targetError };
  const entries = await getWorldbookEntries(bookName);
  const entry = findEntryByUid(entries, uid);
  if (!entry) return { updated: false, reason: '未找到世界书条目' };
  const nextComment = buildSkillMetaComment(entry.comment, metaDraft, updatedBy);
  if (nextComment === toText(entry.comment)) {
    return { updated: false, reason: '世界书 Skill 元数据未变化', entry };
  }
  await upsertWorldbookEntries(bookName, asWorldbookEntries([{ uid: entry.uid, comment: nextComment }]));
  return { updated: true, entry: { ...entry, comment: nextComment } };
}

export async function deleteWorldbookEntrySkillMeta_ACU(
  bookName: string,
  uid: string | number,
): Promise<WorldbookSkillMetaSaveResult_ACU> {
  const targetError = validateSkillMetaTarget(bookName, uid);
  if (targetError) return { updated: false, reason: targetError };
  const entries = await getWorldbookEntries(bookName);
  const entry = findEntryByUid(entries, uid);
  if (!entry) return { updated: false, reason: '未找到世界书条目' };
  const currentComment = toText(entry.comment);
  const nextComment = stripSkillMetaBlock(currentComment);
  if (nextComment === currentComment) {
    return { updated: false, reason: '世界书条目没有 Skill 元数据', entry };
  }
  await upsertWorldbookEntries(bookName, asWorldbookEntries([{ uid: entry.uid, comment: nextComment }]));
  return { updated: true, entry: { ...entry, comment: nextComment } };
}

function buildSkillMetaReadResult(bookName: string, entry: any): WorldbookSkillMetaReadResult_ACU | null {
  const uid = entry?.uid;
  if (!validUid(uid)) return null;
  const comment = toText(entry?.comment || entry?.name);
  const skillMeta = parseWorldbookSkillMetaFromComment_ACU(comment);
  if (!skillMeta) return null;
  return { bookName, uid, comment, label: buildWorldbookEntryLabel(comment, uid), skillMeta };
}

async function listWorldbookSkillMetas(bookNames: string[] = []): Promise<WorldbookSkillMetaReadResult_ACU[]> {
  const results: WorldbookSkillMetaReadResult_ACU[] = [];
  for (const bookName of normalizeBookNameList(bookNames)) {
    let entries: WorldbookEntry[];
    try {
      entries = await getWorldbookEntries(bookName);
    } catch (error) {
      if (isLorebookNotFoundError(error)) continue;
      throw error;
    }
    for (const entry of entries || []) {
      const item = buildSkillMetaReadResult(bookName, entry);
      if (item) results.push(item);
    }
  }
  return results;
}

export async function clearWorldbookSkillMetaBlocks_ACU(
  bookNames: string[] = [],
): Promise<ClearWorldbookSkillMetaBlocksResult_ACU> {
  const targets = await listWorldbookSkillMetas(bookNames);
  const result: ClearWorldbookSkillMetaBlocksResult_ACU = {
    total: targets.length,
    cleared: 0,
    skipped: 0,
    failed: 0,
    errors: [],
  };
  for (const target of targets) {
    try {
      const deleteResult = await deleteWorldbookEntrySkillMeta_ACU(target.bookName, target.uid);
      if (deleteResult.updated) result.cleared += 1;
      else result.skipped += 1;
    } catch (error) {
      result.failed += 1;
      result.errors.push({ bookName: target.bookName, uid: target.uid, reason: errorText(error) || '清除 Skill 元数据失败' });
    }
  }
  return result;
}

// ─── Agent worldbook control / state entry ──────────────────────────────────

function getLegacyAgentWorldbookScope(): AgentWorldbookScope_ACU {
  const cfg = readPlotSettings().plotWorldbookConfig;
  if (cfg && typeof cfg === 'object' && cfg.source === 'manual') {
    return { source: 'manual', manualSelection: normalizeBookNameList(cfg.manualSelection) };
  }
  return { source: 'character', manualSelection: [] };
}

function getManualPlotWorldbookNames(): string[] {
  const cfg = readPlotSettings().plotWorldbookConfig;
  return cfg && typeof cfg === 'object' ? normalizeBookNameList(cfg.manualSelection) : [];
}

function getCharacterWorldbookOrderedNames(): string[] {
  try {
    const primary = getCharacterPrimaryWorldbook();
    const extras = getCharacterExtraWorldbooks();
    return normalizeBookNameList([primary || '', ...(Array.isArray(extras) ? extras : [])]);
  } catch (error) {
    logWarn('[AgentWorldbook] 角色世界书绑定 API 不可用，作用域按无绑定降级为空集。', error);
    return [];
  }
}

async function resolveScopeBookNamesFromScope(scope: AgentWorldbookScope_ACU): Promise<string[]> {
  if (scope?.source === 'manual') return normalizeBookNameList(scope.manualSelection);
  return getCharacterWorldbookOrderedNames();
}

async function resolveHostBookForScope(scope: AgentWorldbookScope_ACU): Promise<string> {
  try {
    const primary = getCharacterPrimaryWorldbook();
    if (primary) return primary;
    if (scope?.source === 'character') {
      const ordered = getCharacterWorldbookOrderedNames();
      if (ordered[0]) return ordered[0];
    }
  } catch (error) {
    logWarn('[AgentWorldbook] 角色世界书绑定 API 不可用，hostBook 按无绑定降级。', error);
  }
  if (scope?.source === 'manual') return normalizeBookNameList(scope.manualSelection)[0] || '';
  return '';
}

function normalizeScope(value: unknown, fallback: AgentWorldbookScope_ACU): AgentWorldbookScope_ACU {
  const source = isPlainObject(value) ? value : {};
  if (!hasOwn(source, 'source')) {
    return { source: fallback.source, manualSelection: [...fallback.manualSelection] };
  }
  if (source.source !== 'manual') return { source: 'character', manualSelection: [] };
  return { source: 'manual', manualSelection: normalizeBookNameList(source.manualSelection) };
}

function sameScope(left: AgentWorldbookScope_ACU, right: AgentWorldbookScope_ACU): boolean {
  return left.source === right.source
    && left.manualSelection.length === right.manualSelection.length
    && left.manualSelection.every((name, index) => name === right.manualSelection[index]);
}

function normalizeAgentWorldbookControl(value: unknown, promptTemplates?: AgentWorldbookPromptTemplates): AgentWorldbookControl_ACU {
  const defaults = createDefaultAgentWorldbookControl();
  const templates = promptTemplates ?? getAgentPromptTemplateDefaults_ACU();
  const source = isPlainObject(value) ? value : {};
  const mode: AgentWorldbookControlMode_ACU = source.mode === 'passive' || source.mode === 'agent' ? source.mode : 'disabled';
  const executionMode: AgentPlotExecutionMode_ACU = source.agentPlotExecutionMode === 'sequential' ? 'sequential' : 'concurrent';
  const maxEntries = isPlainObject(source.maxEntriesPerChannel) ? source.maxEntriesPerChannel : {};
  return {
    ...defaults,
    enabled: mode !== 'disabled',
    mode,
    agentPlotExecutionMode: executionMode,
    scopeMode: 'follow_worldbook_page_selection',
    worldbookScope: normalizeScope(source.worldbookScope, getLegacyAgentWorldbookScope()),
    agentApiPreset: typeof source.agentApiPreset === 'string' ? source.agentApiPreset.trim() : defaults.agentApiPreset,
    agentSkillApiPreset: typeof source.agentSkillApiPreset === 'string' ? source.agentSkillApiPreset.trim() : defaults.agentSkillApiPreset,
    skillMetadataPolicy: 'comment_block',
    managedEntryPrefix: typeof source.managedEntryPrefix === 'string' && source.managedEntryPrefix.trim()
      ? source.managedEntryPrefix.trim()
      : defaults.managedEntryPrefix,
    finalInjectionMode: 'prompt_template',
    restoreOnDisable: source.restoreOnDisable !== false,
    agentDecisionConcurrency: normalizePositiveInt(source.agentDecisionConcurrency, defaults.agentDecisionConcurrency, 1),
    maxSkillifyConcurrency: normalizePositiveInt(source.maxSkillifyConcurrency, defaults.maxSkillifyConcurrency, 1),
    contextSettings: normalizeAgentContextSettings_ACU(source.contextSettings),
    contextSettingsConfigured: source.contextSettingsConfigured === true,
    agentDecisionPromptSegments: normalizeEditablePromptSegments_ACU(
      source.agentDecisionPromptSegments,
      templates.agentDecisionPromptSegments as unknown as PromptSegment_ACU[],
    ) as unknown as AgentWorldbookPromptTemplates['agentDecisionPromptSegments'],
    agentSkillifyPromptSegments: normalizeEditablePromptSegments_ACU(
      source.agentSkillifyPromptSegments,
      templates.agentSkillifyPromptSegments as unknown as PromptSegment_ACU[],
    ) as unknown as AgentWorldbookPromptTemplates['agentSkillifyPromptSegments'],
    maxEntriesPerChannel: {
      plot: normalizePositiveInt(maxEntries.plot, defaults.maxEntriesPerChannel.plot, 1),
      tableFill: normalizePositiveInt(maxEntries.tableFill, defaults.maxEntriesPerChannel.tableFill, 1),
      finalGeneration: normalizePositiveInt(maxEntries.finalGeneration, defaults.maxEntriesPerChannel.finalGeneration, 1),
    },
  };
}

function normalizeSnapshotEntry(value: unknown): AgentWorldbookControlSnapshotEntry_ACU | null {
  if (!isPlainObject(value)) return null;
  if (!validUid(value.uid)) return null;
  const previousKeys = Array.isArray(value.previousKeys) ? normalizeStringArray(value.previousKeys) : [];
  const previousType = value.previousType === undefined || value.previousType === null ? undefined : String(value.previousType);
  const commentHash = typeof value.commentHash === 'string' && value.commentHash.trim() ? value.commentHash.trim() : undefined;
  return {
    uid: value.uid as string | number,
    ...(value.takeoverStatus === 'pending' || value.takeoverStatus === 'applied' ? { takeoverStatus: value.takeoverStatus } : {}),
    previousEnabled: value.previousEnabled !== false,
    previousKeys,
    ...(previousType !== undefined ? { previousType } : {}),
    ...(commentHash !== undefined ? { commentHash } : {}),
  };
}

function normalizeSnapshotForCardState(value: unknown): AgentWorldbookControlSnapshot_ACU {
  const defaults = createDefaultAgentWorldbookControlSnapshot();
  if (!isPlainObject(value)) return defaults;
  const booksSource = isPlainObject(value.books) ? value.books : {};
  const books: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]> = {};
  for (const [rawBookName, rawEntries] of Object.entries(booksSource)) {
    const bookName = String(rawBookName || '').trim();
    if (!bookName || !Array.isArray(rawEntries)) continue;
    const entries = rawEntries.map((entry) => normalizeSnapshotEntry(entry)).filter(Boolean) as AgentWorldbookControlSnapshotEntry_ACU[];
    if (entries.length > 0) books[bookName] = entries;
  }
  const createdAt = Number(value.createdAt);
  return {
    active: value.active === true,
    selectionSignature: typeof value.selectionSignature === 'string' ? value.selectionSignature.trim() : defaults.selectionSignature,
    createdAt: Number.isFinite(createdAt) ? createdAt : defaults.createdAt,
    books,
  };
}

interface ParsedStateMeta_ACU {
  control: Partial<AgentWorldbookControl_ACU>;
  snapshot: AgentWorldbookControlSnapshot_ACU;
  identity?: { marker: string; stateEntryUid?: string | number; hostBookName?: string };
  updatedAt: number;
  legacy: boolean;
}

function normalizeStateIdentity(value: unknown): ParsedStateMeta_ACU['identity'] {
  if (!isPlainObject(value)) return undefined;
  const marker = typeof value.marker === 'string' ? value.marker.trim() : '';
  if (marker !== AGENT_WORLDBOOK_CONFIG_COMMENT) return undefined;
  const stateEntryUid = validUid(value.stateEntryUid) ? value.stateEntryUid : undefined;
  const hostBookName = typeof value.hostBookName === 'string' && value.hostBookName.trim() ? value.hostBookName.trim() : undefined;
  return {
    marker,
    ...(stateEntryUid !== undefined ? { stateEntryUid } : {}),
    ...(hostBookName ? { hostBookName } : {}),
  };
}

function parseStateMeta(content: unknown): ParsedStateMeta_ACU | null {
  const text = typeof content === 'string' ? content.trim() : '';
  if (!text.startsWith('{') || (!/"agent_worldbook_(?:state|config)"/.test(text) && !text.includes('\\u'))) return null;
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    if (raw.version === 2 && raw.kind === 'agent_worldbook_state') {
      return {
        updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
        identity: normalizeStateIdentity(raw.identity),
        control: (isPlainObject(raw.control) ? raw.control : {}) as Partial<AgentWorldbookControl_ACU>,
        snapshot: normalizeSnapshotForCardState(raw.snapshot),
        legacy: false,
      };
    }
    if (raw.version === 1 && raw.kind === 'agent_worldbook_config') {
      return {
        updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
        control: (isPlainObject(raw.control) ? raw.control : {}) as Partial<AgentWorldbookControl_ACU>,
        snapshot: createDefaultAgentWorldbookControlSnapshot(),
        legacy: true,
      };
    }
    return null;
  } catch {
    return null;
  }
}

interface StateEntryCandidate_ACU {
  entry: any;
  meta: ParsedStateMeta_ACU;
  score: number;
  legacyCommentMatch: boolean;
}

function buildStateEntryCandidates(entries: any[], hostBookName: string): StateEntryCandidate_ACU[] {
  const result: StateEntryCandidate_ACU[] = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const meta = parseStateMeta(entry?.content);
    if (!meta) continue;
    const legacyCommentMatch = String(entry?.comment || '').trim() === AGENT_WORLDBOOK_CONFIG_COMMENT;
    let score = 10;
    if (!meta.legacy) score += 20;
    if (legacyCommentMatch) score += 5;
    if (meta.identity?.hostBookName && meta.identity.hostBookName === hostBookName) score += 30;
    if (sameUid(meta.identity?.stateEntryUid, entry?.uid)) score += 50;
    if (meta.identity && !sameUid(meta.identity.stateEntryUid, entry?.uid) && validUid(meta.identity.stateEntryUid)) score -= 40;
    result.push({ entry, meta, score, legacyCommentMatch });
  }
  return result.sort((left, right) => right.score - left.score || Number(right.meta.updatedAt || 0) - Number(left.meta.updatedAt || 0));
}

function findStateEntry(entries: any[], hostBookName: string): { entry: any | null; meta: ParsedStateMeta_ACU | null; duplicateCount: number } {
  const candidates = buildStateEntryCandidates(entries, hostBookName);
  const selected = candidates[0];
  return {
    entry: selected?.entry || null,
    meta: selected?.meta || null,
    duplicateCount: Math.max(0, candidates.length - (selected ? 1 : 0)),
  };
}

function findCreatedStateEntry(entries: any[], hostBookName: string, createdAfter: number): any | null {
  const candidates = buildStateEntryCandidates(entries, hostBookName).filter((candidate) => validUid(candidate.entry?.uid));
  return candidates.find((candidate) => Number(candidate.meta.updatedAt || 0) >= createdAfter)?.entry || candidates[0]?.entry || null;
}

function buildStateIdentity(hostBookName: string, stateEntryUid?: string | number): ParsedStateMeta_ACU['identity'] {
  return {
    marker: AGENT_WORLDBOOK_CONFIG_COMMENT,
    ...(validUid(stateEntryUid) ? { stateEntryUid } : {}),
    ...(hostBookName.trim() ? { hostBookName: hostBookName.trim() } : {}),
  };
}

function buildStateEntryPayload(
  control: Partial<AgentWorldbookControl_ACU>,
  snapshot: AgentWorldbookControlSnapshot_ACU,
  hostBookName: string,
  existing?: Record<string, any>,
  stateEntryUid?: string | number,
): Record<string, any> {
  const resolvedUid = validUid(stateEntryUid) ? stateEntryUid : existing?.uid;
  const identity = buildStateIdentity(hostBookName, resolvedUid);
  return {
    ...(existing || {}),
    comment: typeof existing?.comment === 'string' && existing.comment.trim() ? existing.comment : AGENT_WORLDBOOK_CONFIG_COMMENT,
    content: JSON.stringify({
      version: 2,
      kind: 'agent_worldbook_state',
      updatedAt: Date.now(),
      ...(identity ? { identity } : {}),
      control,
      snapshot,
    }, null, 2),
    keys: Array.isArray(existing?.keys) ? existing.keys : [],
    enabled: false,
    type: 'selective',
    order: Number.isFinite(Number(existing?.order)) ? Number(existing.order) : 10000,
    prevent_recursion: true,
  };
}

function getLegacyAgentWorldbookControl(): AgentWorldbookControl_ACU | null {
  const plotSettings = readPlotSettings();
  if (!hasOwn(plotSettings, 'agentWorldbookControl')) return null;
  const legacy = plotSettings.agentWorldbookControl;
  if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) return null;
  return normalizeAgentWorldbookControl(legacy);
}

interface StateReadResult_ACU extends AgentWorldbookControlReadResult_ACU {
  snapshot: AgentWorldbookControlSnapshot_ACU;
}

async function readAgentWorldbookStateInternal(): Promise<StateReadResult_ACU> {
  const defaultScope = getLegacyAgentWorldbookScope();
  const scanBookNames = normalizeBookNameList([
    ...getCharacterWorldbookOrderedNames(),
    ...getManualPlotWorldbookNames(),
  ]);
  const writableBookName = await resolveHostBookForScope(defaultScope);
  const legacy = getLegacyAgentWorldbookControl();

  for (const bookName of scanBookNames) {
    let entries: WorldbookEntry[];
    try {
      entries = await getWorldbookEntries(bookName);
    } catch (error) {
      if (isLorebookNotFoundError(error)) continue;
      throw error;
    }
    const found = findStateEntry(entries, bookName);
    if (!found.entry || !found.meta) continue;
    return {
      control: normalizeAgentWorldbookControl(found.meta.control),
      snapshot: found.meta.snapshot,
      source: 'worldbook',
      bookName,
      entryUid: found.entry.uid,
      duplicateCount: found.duplicateCount,
      writableBookName,
    };
  }

  if (legacy) {
    return {
      control: legacy,
      snapshot: createDefaultAgentWorldbookControlSnapshot(),
      source: 'legacy_settings',
      bookName: '',
      duplicateCount: 0,
      writableBookName,
      reason: 'legacy_settings_fallback',
    };
  }

  return {
    control: normalizeAgentWorldbookControl({}),
    snapshot: createDefaultAgentWorldbookControlSnapshot(),
    source: 'default',
    bookName: '',
    duplicateCount: 0,
    writableBookName,
    reason: writableBookName ? 'worldbook_config_not_found' : 'no_config_host_book',
  };
}

let operationQueue: Promise<unknown> = Promise.resolve();

function runExclusiveAgentWorldbookOperation<T>(task: () => Promise<T>): Promise<T> {
  const previous = operationQueue;
  let release!: () => void;
  operationQueue = new Promise<void>((resolve) => { release = resolve; });
  return previous.then(task, task).finally(() => release());
}

interface StateWriteResult_ACU extends AgentWorldbookControlWriteResult_ACU {
  snapshot: AgentWorldbookControlSnapshot_ACU;
}

interface RestorePatch_ACU {
  uid: string | number;
  comment: string;
  enabled: boolean;
  keys: unknown[];
  type?: string;
}

interface RestoreCoreResult_ACU {
  restored: number;
  skipped: number;
  failed: number;
  report: { applied: AgentWorldbookTakeoverEntryUpdate_ACU[]; failed: AgentWorldbookTakeoverEntryUpdate_ACU[] };
  missing: AgentWorldbookTakeoverEntryUpdate_ACU[];
}

interface SnapshotRestoreResult_ACU extends RestoreCoreResult_ACU {
  signatureMatched: boolean;
  rollbackPatchesByBook: Record<string, Array<Record<string, any>>>;
  restoredPatchesByBook: Record<string, Array<Record<string, any>>>;
}

function emptyRestoreResult(): RestoreCoreResult_ACU {
  return { restored: 0, skipped: 0, failed: 0, report: { applied: [], failed: [] }, missing: [] };
}

interface RestoreDecision_ACU {
  kind: 'invalid_uid' | 'missing' | 'skip' | 'restore';
  uid?: string | number;
  reason?: 'unsupported_meta' | 'missing_comment_hash' | 'comment_changed';
  patch?: RestorePatch_ACU;
  preImage?: Record<string, any>;
}

function hasTakeoverMetaBlock(comment: unknown): boolean {
  return new RegExp(TAKEOVER_META_PATTERN_SOURCE).test(toText(comment));
}

function hasUnsupportedTakeoverMetaBlock(comment: unknown): boolean {
  const text = toText(comment);
  const pattern = new RegExp(TAKEOVER_META_PATTERN_SOURCE, 'g');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    try {
      const meta = JSON.parse(match[1].trim()) as Record<string, unknown>;
      if (meta.version !== 1 || meta.kind !== 'agent_worldbook_takeover') return true;
    } catch {
      return true;
    }
  }
  return false;
}

function stripTakeoverMetaBlock(comment: unknown, mode: 'strict' | 'loose'): string {
  if (mode === 'strict') return stripAgentTakeoverMetaBlock(comment);
  return toText(comment).replace(new RegExp(TAKEOVER_META_PATTERN_SOURCE, 'g'), '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function doesCommentHashMatch(snapshotCommentHash: string | undefined, currentComment: unknown, mode: 'strict' | 'loose' = 'strict'): boolean {
  if (!snapshotCommentHash) return true;
  const stripped = stripTakeoverMetaBlock(currentComment, mode);
  const comparable = stripSkillMetaBlock(stripped);
  return hashUserInput_ACU(comparable) === snapshotCommentHash || hashUserInput_ACU(stripped) === snapshotCommentHash;
}

function decideEntryRestore(
  snapshotEntry: AgentWorldbookControlSnapshotEntry_ACU,
  currentEntry: any,
  policy: { missingCommentHash: 'skip' | 'restore'; metaStripMode: 'strict' | 'loose' },
): RestoreDecision_ACU {
  if (!validUid(snapshotEntry?.uid)) return { kind: 'invalid_uid' };
  const uid = snapshotEntry.uid;
  if (!currentEntry) return { kind: 'missing', uid };
  const currentComment = toText(currentEntry.comment);
  if (policy.metaStripMode === 'strict' && hasUnsupportedTakeoverMetaBlock(currentComment)) {
    return { kind: 'skip', uid, reason: 'unsupported_meta' };
  }
  if (!snapshotEntry.commentHash && policy.missingCommentHash === 'skip') {
    return { kind: 'skip', uid, reason: 'missing_comment_hash' };
  }
  if (!doesCommentHashMatch(snapshotEntry.commentHash, currentComment, policy.metaStripMode)) {
    return { kind: 'skip', uid, reason: 'comment_changed' };
  }
  const patch: RestorePatch_ACU = {
    uid,
    comment: stripTakeoverMetaBlock(currentComment, policy.metaStripMode),
    enabled: snapshotEntry.previousEnabled !== false,
    keys: Array.isArray(snapshotEntry.previousKeys) ? snapshotEntry.previousKeys : [],
  };
  if (typeof snapshotEntry.previousType === 'string' && snapshotEntry.previousType.trim() !== '') {
    patch.type = snapshotEntry.previousType;
  }
  return {
    kind: 'restore',
    uid,
    patch,
    preImage: {
      uid,
      comment: currentEntry.comment,
      enabled: currentEntry.enabled,
      keys: currentEntry.keys,
      type: currentEntry.type,
    },
  };
}

function isEntryRestored(entry: any, patch: RestorePatch_ACU): boolean {
  if (!entry || String(entry.uid) !== String(patch.uid)) return false;
  if (entry.enabled !== patch.enabled) return false;
  if ('type' in patch && patch.type !== undefined && entry.type !== patch.type) return false;
  if (hasTakeoverMetaBlock(entry.comment)) return false;
  const patchKeys = Array.isArray(patch.keys) ? patch.keys.map((key) => String(key)) : [];
  const currentKeys = Array.isArray(entry.keys) ? (entry.keys as unknown[]).map((key) => String(key)) : [];
  const keysMatch = currentKeys.length === patchKeys.length && patchKeys.every((key) => currentKeys.includes(key));
  return keysMatch;
}

async function restoreSnapshotEntriesForTakeover(
  snapshot: AgentWorldbookControlSnapshot_ACU,
): Promise<RestoreCoreResult_ACU> {
  const result = emptyRestoreResult();
  const skipMessages: Record<string, string> = {
    unsupported_meta: '包含不受支持的接管元数据版本',
    missing_comment_hash: '缺少 comment 指纹，避免覆盖用户修改',
    comment_changed: 'comment 已变化，避免覆盖用户修改',
  };
  for (const [bookName, snapshotEntries] of Object.entries(snapshot.books || {})) {
    const normalizedBookName = String(bookName || '').trim();
    const entriesToRestore = (Array.isArray(snapshotEntries) ? snapshotEntries : [])
      .filter((entry) => entry?.takeoverStatus !== 'pending' && validUid(entry?.uid));
    if (!normalizedBookName || entriesToRestore.length === 0) continue;
    try {
      const currentEntries = await getWorldbookEntries(normalizedBookName);
      const currentByUid = new Map((currentEntries || []).map((entry) => [String(entry?.uid), entry]));
      const patches: RestorePatch_ACU[] = [];
      for (const snapshotEntry of entriesToRestore) {
        const decision = decideEntryRestore(snapshotEntry, currentByUid.get(String(snapshotEntry?.uid)), {
          missingCommentHash: 'skip',
          metaStripMode: 'strict',
        });
        if (decision.kind === 'invalid_uid') {
          result.skipped += 1;
        } else if (decision.kind === 'missing') {
          result.missing.push({ bookName: normalizedBookName, uid: snapshotEntry.uid });
        } else if (decision.kind === 'skip') {
          result.skipped += 1;
          logWarn(`[Agent世界书] 跳过恢复世界书条目：${normalizedBookName}#${String(decision.uid)} ${skipMessages[decision.reason || ''] || ''}。`);
        } else if (decision.patch) {
          patches.push(decision.patch);
        }
      }
      if (patches.length === 0) continue;
      let writeFailed = false;
      try {
        await upsertWorldbookEntries(normalizedBookName, asWorldbookEntries(patches as unknown as Array<Record<string, any>>));
      } catch (error) {
        writeFailed = true;
        logWarn(`[Agent世界书] 恢复世界书条目失败：${normalizedBookName}`, error);
      }
      let afterByUid: Map<string, any> | null = null;
      try {
        const afterEntries = await getWorldbookEntries(normalizedBookName);
        afterByUid = new Map((afterEntries || []).map((entry) => [String(entry?.uid), entry]));
      } catch (error) {
        logWarn(`[Agent世界书] 恢复世界书条目后确认失败：${normalizedBookName}`, error);
      }
      for (const patch of patches) {
        const update = { bookName: normalizedBookName, uid: patch.uid };
        if (!writeFailed && afterByUid && isEntryRestored(afterByUid.get(String(patch.uid)), patch)) {
          result.restored += 1;
          result.report.applied.push(update);
        } else {
          result.failed += 1;
          result.report.failed.push(update);
        }
      }
    } catch (error) {
      logWarn(`[Agent世界书] 恢复世界书条目失败：${normalizedBookName}`, error);
      const failedUpdates = entriesToRestore.map((entry) => ({ bookName: normalizedBookName, uid: entry.uid }));
      result.failed += failedUpdates.length;
      result.report.failed.push(...failedUpdates);
    }
  }
  return result;
}

async function rollbackRestoredPatches(
  rollbackPatchesByBook: Record<string, Array<Record<string, any>>>,
  restoredPatchesByBook: Record<string, Array<Record<string, any>>>,
): Promise<boolean> {
  let succeeded = true;
  for (const [rawBookName, patches] of Object.entries(rollbackPatchesByBook || {})) {
    const bookName = String(rawBookName || '').trim();
    if (!bookName || !Array.isArray(patches) || patches.length === 0) continue;
    try {
      const restoredPatches = restoredPatchesByBook?.[bookName];
      if (!Array.isArray(restoredPatches) || restoredPatches.length === 0) {
        succeeded = false;
        continue;
      }
      const restoredByUid = new Map(restoredPatches.map((patch) => [String(patch.uid), patch]));
      const entries = await getWorldbookEntries(bookName);
      const entriesByUid = new Map((entries || []).map((entry) => [String(entry?.uid), entry]));
      const safePatches = patches.filter((patch) => {
        const restoredPatch = restoredByUid.get(String(patch.uid));
        if (!restoredPatch) return false;
        const current = entriesByUid.get(String(patch.uid));
        if (!current) return false;
        return Object.entries(restoredPatch)
          .filter(([key]) => key !== 'uid')
          .every(([key, value]) => JSON.stringify((current as Record<string, any>)[key]) === JSON.stringify(value));
      });
      if (safePatches.length !== patches.length) succeeded = false;
      if (safePatches.length === 0) continue;
      await upsertWorldbookEntries(bookName, asWorldbookEntries(safePatches));
    } catch (error) {
      succeeded = false;
      logWarn(`[Agent世界书] 回滚世界书条目恢复失败：${bookName}`, error);
    }
  }
  return succeeded;
}

async function restoreSnapshotForScopeChange(
  snapshot: AgentWorldbookControlSnapshot_ACU,
  expectedBookNames: string[],
  options: { allowSignatureMismatch?: boolean } = {},
): Promise<SnapshotRestoreResult_ACU> {
  const empty: SnapshotRestoreResult_ACU = {
    restored: 0,
    skipped: 0,
    failed: 0,
    report: { applied: [], failed: [] },
    missing: [],
    signatureMatched: false,
    rollbackPatchesByBook: {},
    restoredPatchesByBook: {},
  };
  const expectedSignature = buildSelectionSignature(expectedBookNames);
  if (snapshot.active !== true || (snapshot.selectionSignature !== expectedSignature && options.allowSignatureMismatch !== true)) {
    return empty;
  }
  const result: SnapshotRestoreResult_ACU = { ...empty, signatureMatched: true, rollbackPatchesByBook: {}, restoredPatchesByBook: {} };
  for (const [rawBookName, rawSnapshotEntries] of Object.entries(snapshot.books || {})) {
    const bookName = String(rawBookName || '').trim();
    const snapshotEntries = (Array.isArray(rawSnapshotEntries) ? rawSnapshotEntries : [])
      .filter((entry) => entry?.takeoverStatus !== 'pending');
    if (!bookName || snapshotEntries.length === 0) continue;
    try {
      const entries = await getWorldbookEntries(bookName);
      const currentByUid = new Map((entries || []).map((entry) => [String(entry?.uid), entry]));
      const patches: RestorePatch_ACU[] = [];
      const rollbackPatches: Array<Record<string, any>> = [];
      for (const snapshotEntry of snapshotEntries) {
        const decision = decideEntryRestore(snapshotEntry, currentByUid.get(String(snapshotEntry?.uid)), {
          missingCommentHash: 'restore',
          metaStripMode: 'loose',
        });
        if (decision.kind === 'missing' || decision.kind === 'invalid_uid') continue;
        if (decision.kind !== 'restore' || !decision.patch || !decision.preImage) {
          result.skipped += 1;
          continue;
        }
        patches.push(decision.patch);
        rollbackPatches.push(decision.preImage);
      }
      if (patches.length === 0) continue;
      result.rollbackPatchesByBook[bookName] = rollbackPatches;
      result.restoredPatchesByBook[bookName] = patches as unknown as Array<Record<string, any>>;
      let writeFailed = false;
      try {
        await upsertWorldbookEntries(bookName, asWorldbookEntries(patches as unknown as Array<Record<string, any>>));
      } catch (error) {
        writeFailed = true;
        logWarn(`[Agent世界书] 恢复世界书条目写入失败：${bookName}`, error);
      }
      try {
        const afterEntries = await getWorldbookEntries(bookName);
        const afterByUid = new Map((afterEntries || []).map((entry) => [String(entry?.uid), entry]));
        const confirmedUidSet = new Set(patches
          .filter((patch) => isEntryRestored(afterByUid.get(String(patch.uid)), patch))
          .map((patch) => String(patch.uid)));
        const confirmedRollback = rollbackPatches.filter((patch) => confirmedUidSet.has(String(patch.uid)));
        const confirmedRestored = patches.filter((patch) => confirmedUidSet.has(String(patch.uid)));
        if (confirmedRollback.length === 0) delete result.rollbackPatchesByBook[bookName];
        else result.rollbackPatchesByBook[bookName] = confirmedRollback;
        if (confirmedRestored.length === 0) delete result.restoredPatchesByBook[bookName];
        else result.restoredPatchesByBook[bookName] = confirmedRestored as unknown as Array<Record<string, any>>;
        if (writeFailed || confirmedUidSet.size !== patches.length) {
          result.failed += Math.max(1, snapshotEntries.length - confirmedUidSet.size);
        } else {
          result.restored += patches.length;
        }
      } catch (error) {
        result.failed += snapshotEntries.length;
        logWarn(`[Agent世界书] 恢复世界书条目后确认失败：${bookName}`, error);
      }
    } catch (error) {
      logWarn(`[Agent世界书] 恢复世界书条目失败：${bookName}`, error);
      result.failed += snapshotEntries.length;
    }
  }
  return result;
}

function buildSelectionSignature(bookNames: unknown): string {
  return hashUserInput_ACU(JSON.stringify({
    scope: 'agent-worldbook-takeover',
    books: normalizeBookNamesForTakeover(bookNames),
  }));
}

function buildInactiveSnapshot(selectionSignature = ''): AgentWorldbookControlSnapshot_ACU {
  return { active: false, selectionSignature, createdAt: 0, books: {} };
}

function buildActiveSnapshot(selectionSignature: string, books: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]>, createdAt = Date.now()): AgentWorldbookControlSnapshot_ACU {
  return { active: true, selectionSignature, createdAt, books };
}

function mergeSnapshotEntry(
  existingEntry: AgentWorldbookControlSnapshotEntry_ACU,
  incomingEntry: AgentWorldbookControlSnapshotEntry_ACU,
): AgentWorldbookControlSnapshotEntry_ACU {
  return {
    uid: existingEntry.uid,
    takeoverStatus: existingEntry.takeoverStatus !== 'pending' || incomingEntry.takeoverStatus !== 'pending' ? 'applied' : 'pending',
    previousEnabled: typeof existingEntry.previousEnabled === 'boolean' ? existingEntry.previousEnabled : incomingEntry.previousEnabled,
    previousKeys: Array.isArray(existingEntry.previousKeys) ? existingEntry.previousKeys : incomingEntry.previousKeys,
    ...(existingEntry.previousType !== undefined && existingEntry.previousType !== null
      ? { previousType: existingEntry.previousType }
      : (incomingEntry.previousType !== undefined ? { previousType: incomingEntry.previousType } : {})),
    commentHash: String(existingEntry.commentHash || '').trim() || incomingEntry.commentHash,
  };
}

function mergeSnapshotBooks(
  existingBooks: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]>,
  candidateBooks: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]>,
): Record<string, AgentWorldbookControlSnapshotEntry_ACU[]> {
  const mergedBooks: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]> = {};
  for (const books of [existingBooks, candidateBooks]) {
    for (const [bookName, entries] of Object.entries(books || {})) {
      const normalizedBookName = String(bookName || '').trim();
      if (!normalizedBookName || !Array.isArray(entries)) continue;
      if (!mergedBooks[normalizedBookName]) mergedBooks[normalizedBookName] = [];
      const mergedEntries = mergedBooks[normalizedBookName];
      const entryIndexByUid = new Map(mergedEntries.map((entry, index) => [String(entry?.uid), index]));
      for (const entry of entries) {
        if (!validUid(entry?.uid)) continue;
        const existingIndex = entryIndexByUid.get(String(entry.uid));
        if (existingIndex === undefined) {
          mergedEntries.push(entry);
          entryIndexByUid.set(String(entry.uid), mergedEntries.length - 1);
          continue;
        }
        mergedEntries[existingIndex] = mergeSnapshotEntry(mergedEntries[existingIndex], entry);
      }
    }
  }
  return Object.fromEntries(Object.entries(mergedBooks).filter(([, entries]) => entries.length > 0));
}

function setSnapshotEntryStatusByUpdates(
  books: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]>,
  updates: AgentWorldbookTakeoverEntryUpdate_ACU[],
  takeoverStatus: 'pending' | 'applied',
): Record<string, AgentWorldbookControlSnapshotEntry_ACU[]> {
  const uidsByBook = new Map<string, Set<string>>();
  for (const update of updates || []) {
    const bookName = String(update?.bookName || '').trim();
    if (!bookName || !validUid(update?.uid)) continue;
    if (!uidsByBook.has(bookName)) uidsByBook.set(bookName, new Set());
    uidsByBook.get(bookName)!.add(String(update.uid));
  }
  const next: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]> = {};
  for (const [bookName, entries] of Object.entries(books || {})) {
    next[bookName] = (entries || []).map((entry) => (uidsByBook.get(bookName)?.has(String(entry.uid)) ? { ...entry, takeoverStatus } : entry));
  }
  return next;
}

function markSnapshotBooksPending(
  books: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]>,
): Record<string, AgentWorldbookControlSnapshotEntry_ACU[]> {
  const next: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]> = {};
  for (const [bookName, entries] of Object.entries(books || {})) {
    next[bookName] = (entries || []).map((entry) => ({ ...entry, takeoverStatus: 'pending' }));
  }
  return next;
}

function excludeSnapshotEntriesByUpdates(
  books: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]>,
  updates: AgentWorldbookTakeoverEntryUpdate_ACU[],
): Record<string, AgentWorldbookControlSnapshotEntry_ACU[]> {
  const excludedByBook = new Map<string, Set<string>>();
  for (const update of updates || []) {
    const bookName = String(update?.bookName || '').trim();
    if (!bookName || !validUid(update?.uid)) continue;
    if (!excludedByBook.has(bookName)) excludedByBook.set(bookName, new Set());
    excludedByBook.get(bookName)!.add(String(update.uid));
  }
  const next: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]> = {};
  for (const [bookName, entries] of Object.entries(books || {})) {
    const excluded = excludedByBook.get(bookName);
    const filtered = (entries || []).filter((entry) => !excluded?.has(String(entry.uid)));
    if (filtered.length > 0) next[bookName] = filtered;
  }
  return next;
}

interface ParsedTakeoverMeta_ACU {
  version: 1;
  kind: 'agent_worldbook_takeover';
  selectionSignature: string;
  createdAt: number;
  previousEnabled: boolean;
  previousKeys: string[];
  previousType?: string;
  commentHash?: string;
}

function parseTakeoverMetaFromComment(comment: unknown, options: { requireSignature?: boolean } = {}): ParsedTakeoverMeta_ACU | null {
  const text = toText(comment);
  const pattern = new RegExp(TAKEOVER_META_PATTERN_SOURCE);
  const match = pattern.exec(text);
  if (!match) return null;
  try {
    const raw = JSON.parse(match[1].trim()) as Record<string, unknown>;
    if (raw.version !== 1 || raw.kind !== 'agent_worldbook_takeover') return null;
    const selectionSignature = String(raw.selectionSignature || '').trim();
    if (options.requireSignature !== false && !selectionSignature) return null;
    const previousKeys = Array.isArray(raw.previousKeys) ? raw.previousKeys.map((key) => String(key || '').trim()).filter(Boolean) : [];
    const previousType = raw.previousType === undefined || raw.previousType === null ? undefined : String(raw.previousType);
    const commentHash = String(raw.commentHash || '').trim();
    return {
      version: 1,
      kind: 'agent_worldbook_takeover',
      selectionSignature,
      createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : 0,
      previousEnabled: raw.previousEnabled !== false,
      previousKeys,
      previousType,
      commentHash: commentHash || undefined,
    };
  } catch {
    return null;
  }
}

function buildTakeoverMetaComment(
  comment: unknown,
  selectionSignature: string,
  createdAt: number,
  snapshotEntry: AgentWorldbookControlSnapshotEntry_ACU,
): string {
  const baseComment = stripTakeoverMetaBlock(comment, 'strict');
  const meta = {
    version: 1,
    kind: 'agent_worldbook_takeover',
    selectionSignature,
    createdAt,
    previousEnabled: snapshotEntry.previousEnabled !== false,
    previousKeys: Array.isArray(snapshotEntry.previousKeys) ? snapshotEntry.previousKeys : [],
    previousType: snapshotEntry.previousType,
    commentHash: snapshotEntry.commentHash,
  };
  const metaBlock = `<!-- ${AGENT_TAKEOVER_META_START}\n${JSON.stringify(meta)}\n${AGENT_TAKEOVER_META_END} -->`;
  return [baseComment, metaBlock].filter(Boolean).join('\n\n');
}

function buildSnapshotEntryFromEntry(entry: Record<string, any>): AgentWorldbookControlSnapshotEntry_ACU | null {
  if (!validUid(entry?.uid)) return null;
  const previousType = entry?.type === undefined || entry?.type === null ? undefined : String(entry.type);
  const comment = stripSkillMetaBlock(stripTakeoverMetaBlock(entry?.comment, 'strict'));
  return {
    uid: entry.uid,
    previousEnabled: entry.enabled !== false,
    previousKeys: getEntryKeywords(entry),
    ...(previousType !== undefined ? { previousType } : {}),
    commentHash: hashUserInput_ACU(comment),
  };
}

async function collectTakeoverCandidates(bookNames: string[]): Promise<{
  snapshotBooks: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]>;
  updates: AgentWorldbookTakeoverEntryUpdate_ACU[];
}> {
  const snapshotBooks: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]> = {};
  const updates: AgentWorldbookTakeoverEntryUpdate_ACU[] = [];
  for (const bookName of bookNames) {
    const entries = await getWorldbookEntries(bookName);
    const bookSnapshot: AgentWorldbookControlSnapshotEntry_ACU[] = [];
    for (const entry of entries || []) {
      if (!isWorldbookEntrySkillifyCandidate_ACU(entry as any)) continue;
      if (!hasUsableSkillMeta((entry as any)?.comment)) continue;
      const snapshotEntry = buildSnapshotEntryFromEntry(entry as any);
      if (!snapshotEntry) continue;
      bookSnapshot.push(snapshotEntry);
      updates.push({ bookName, uid: snapshotEntry.uid });
    }
    if (bookSnapshot.length > 0) snapshotBooks[bookName] = bookSnapshot;
  }
  return { snapshotBooks, updates };
}

async function reconcileExistingTakeoverSnapshot(
  existingSnapshot: AgentWorldbookControlSnapshot_ACU,
  selectionSignature: string,
): Promise<{
  snapshot: AgentWorldbookControlSnapshot_ACU;
  pruned: number;
  staleSnapshot: AgentWorldbookControlSnapshot_ACU;
}> {
  const keptBooks: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]> = {};
  const staleBooks: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]> = {};
  let pruned = 0;
  for (const [bookName, snapshotEntries] of Object.entries(existingSnapshot.books || {})) {
    const normalizedBookName = String(bookName || '').trim();
    const entriesToCheck = Array.isArray(snapshotEntries) ? snapshotEntries : [];
    if (!normalizedBookName || entriesToCheck.length === 0) continue;
    let currentEntries: WorldbookEntry[] = [];
    try {
      currentEntries = await getWorldbookEntries(normalizedBookName);
    } catch (error) {
      if (!isLorebookNotFoundError(error)) throw error;
    }
    const currentByUid = new Map((currentEntries || []).map((entry) => [String(entry?.uid), entry]));
    for (const snapshotEntry of entriesToCheck) {
      if (!validUid(snapshotEntry?.uid)) continue;
      if (snapshotEntry.takeoverStatus === 'pending') {
        if (!keptBooks[normalizedBookName]) keptBooks[normalizedBookName] = [];
        keptBooks[normalizedBookName].push(snapshotEntry);
        continue;
      }
      const currentEntry = currentByUid.get(String(snapshotEntry.uid));
      const stillHasSkillMeta = currentEntry ? hasUsableSkillMeta((currentEntry as any)?.comment) : false;
      if (stillHasSkillMeta) {
        if (!keptBooks[normalizedBookName]) keptBooks[normalizedBookName] = [];
        keptBooks[normalizedBookName].push(snapshotEntry);
        continue;
      }
      if (!staleBooks[normalizedBookName]) staleBooks[normalizedBookName] = [];
      staleBooks[normalizedBookName].push(snapshotEntry);
      pruned += 1;
    }
  }
  const hasKeptEntries = Object.values(keptBooks).some((entries) => entries.length > 0);
  return {
    snapshot: hasKeptEntries ? buildActiveSnapshot(selectionSignature, keptBooks) : buildInactiveSnapshot(selectionSignature),
    pruned,
    staleSnapshot: pruned > 0 ? buildActiveSnapshot(selectionSignature, staleBooks) : buildInactiveSnapshot(selectionSignature),
  };
}

async function disableTakeoverCandidates(
  snapshot: AgentWorldbookControlSnapshot_ACU,
  candidateBooks: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]>,
): Promise<{ disabled: number; failed: number; report: { applied: AgentWorldbookTakeoverEntryUpdate_ACU[]; failed: AgentWorldbookTakeoverEntryUpdate_ACU[] } }> {
  const updatesByBook = new Map<string, Set<string>>();
  for (const [bookName, snapshotEntries] of Object.entries(candidateBooks || {})) {
    if (!bookName) continue;
    const uidSet = new Set<string>();
    for (const snapshotEntry of Array.isArray(snapshotEntries) ? snapshotEntries : []) {
      if (validUid(snapshotEntry?.uid)) uidSet.add(String(snapshotEntry.uid));
    }
    if (uidSet.size > 0) updatesByBook.set(bookName, uidSet);
  }
  let disabled = 0;
  let failed = 0;
  const report: { applied: AgentWorldbookTakeoverEntryUpdate_ACU[]; failed: AgentWorldbookTakeoverEntryUpdate_ACU[] } = { applied: [], failed: [] };
  for (const [bookName, uidSet] of updatesByBook.entries()) {
    try {
      const entries = await getWorldbookEntries(bookName);
      const snapshotEntriesByUid = new Map(
        (snapshot.books[bookName] || [])
          .filter((snapshotEntry) => validUid(snapshotEntry?.uid))
          .map((snapshotEntry) => [String(snapshotEntry.uid), snapshotEntry]),
      );
      const patchEntries = (entries || [])
        .map((entry) => ({ entry, snapshotEntry: snapshotEntriesByUid.get(String((entry as any)?.uid)) }))
        .filter(({ entry, snapshotEntry }) => uidSet.has(String((entry as any)?.uid)) && !!snapshotEntry)
        .map(({ entry, snapshotEntry }) => ({
          uid: (entry as any).uid,
          enabled: false,
          comment: buildTakeoverMetaComment((entry as any)?.comment, snapshot.selectionSignature, snapshot.createdAt, snapshotEntry!),
        }));
      if (patchEntries.length === 0) continue;
      await upsertWorldbookEntries(bookName, asWorldbookEntries(patchEntries));
      const patchedEntriesByUid = new Map(((await getWorldbookEntries(bookName)) || []).map((entry) => [String((entry as any)?.uid), entry as any]));
      for (const patch of patchEntries) {
        const currentEntry = patchedEntriesByUid.get(String(patch.uid));
        const meta = parseTakeoverMetaFromComment(currentEntry?.comment);
        const update = { bookName, uid: patch.uid };
        if (currentEntry?.enabled === false && meta?.selectionSignature === snapshot.selectionSignature) {
          disabled += 1;
          report.applied.push(update);
        } else {
          failed += 1;
          report.failed.push(update);
        }
      }
    } catch (error) {
      logWarn(`[Agent世界书] 禁用世界书接管候选失败：${bookName}`, error);
      const failedUpdates = [...uidSet].map((uid) => ({ bookName, uid }));
      failed += failedUpdates.length;
      report.failed.push(...failedUpdates);
    }
  }
  return { disabled, failed, report };
}

async function confirmStateWrite(
  hostBookName: string,
  entryUid: string | number,
  expectedControl: Partial<AgentWorldbookControl_ACU>,
  expectedSnapshot: AgentWorldbookControlSnapshot_ACU,
): Promise<boolean> {
  try {
    const entries = await getWorldbookEntries(hostBookName);
    const entry = entries.find((candidate) => sameUid((candidate as any)?.uid, entryUid));
    if (!entry) return false;
    const meta = parseStateMeta((entry as any).content);
    if (!meta) return false;
    return stableStringify(meta.control) === stableStringify(expectedControl)
      && stableStringify(meta.snapshot) === stableStringify(expectedSnapshot);
  } catch {
    return false;
  }
}

async function writeAgentWorldbookStateInternal(
  patch: { control?: Partial<AgentWorldbookControl_ACU>; snapshot?: AgentWorldbookControlSnapshot_ACU },
): Promise<StateWriteResult_ACU> {
  const current = await readAgentWorldbookStateInternal();
  const requestedControlPatch = isPlainObject(patch?.control) ? patch.control : {};
  let nextControl = normalizeAgentWorldbookControl({ ...current.control, ...requestedControlPatch });
  let nextSnapshot = patch?.snapshot === undefined
    ? normalizeSnapshotForCardState(current.snapshot)
    : normalizeSnapshotForCardState(patch.snapshot);
  const changesScope = patch?.control !== undefined
    && hasOwn(requestedControlPatch, 'worldbookScope')
    && !sameScope(current.control.worldbookScope, nextControl.worldbookScope);
  const hostBookName = current.bookName || await resolveHostBookForScope(nextControl.worldbookScope);
  if (!hostBookName) {
    return {
      updated: false,
      bookName: '',
      reason: 'no_config_host_book',
      control: current.control,
      snapshot: current.snapshot,
    };
  }
  const entries = await getWorldbookEntries(hostBookName);
  const currentEntryUid = current.bookName === hostBookName ? current.entryUid : undefined;
  const existingByUid = validUid(currentEntryUid)
    ? entries.find((entry) => sameUid((entry as any)?.uid, currentEntryUid)) as Record<string, any> | undefined
    : undefined;
  const existing = existingByUid || (findStateEntry(entries, hostBookName).entry as Record<string, any> | null) || undefined;

  let restoreRollbackPatches: Record<string, Array<Record<string, any>>> | null = null;
  let restoreRestoredPatches: Record<string, Array<Record<string, any>>> | null = null;
  if (changesScope && current.snapshot.active === true) {
    if (current.source !== 'worldbook' || !existing || !validUid(existing.uid)) {
      return {
        updated: false,
        bookName: current.bookName,
        entryUid: current.entryUid,
        reason: 'scope_state_entry_missing',
        control: current.control,
        snapshot: current.snapshot,
      };
    }
    const oldBookNames = await resolveScopeBookNamesFromScope(current.control.worldbookScope);
    const restore = await restoreSnapshotForScopeChange(current.snapshot, oldBookNames);
    if (!restore.signatureMatched || restore.skipped > 0 || restore.failed > 0) {
      const rollbackSucceeded = await rollbackRestoredPatches(restore.rollbackPatchesByBook, restore.restoredPatchesByBook);
      return {
        updated: false,
        bookName: current.bookName,
        entryUid: current.entryUid,
        reason: !rollbackSucceeded
          ? 'scope_restore_rollback_failed'
          : (!restore.signatureMatched ? 'scope_restore_signature_mismatch' : 'scope_restore_incomplete'),
        control: current.control,
        snapshot: current.snapshot,
      };
    }
    restoreRollbackPatches = restore.rollbackPatchesByBook;
    restoreRestoredPatches = restore.restoredPatchesByBook;
    nextSnapshot = normalizeSnapshotForCardState(createDefaultAgentWorldbookControlSnapshot());
  }

  const existingMeta = existing ? parseStateMeta(existing.content) : null;
  const existingControlPatch = isPlainObject(existingMeta?.control) ? existingMeta!.control : {};
  if (existingMeta) {
    nextControl = normalizeAgentWorldbookControl({ ...existingControlPatch, ...requestedControlPatch });
  }
  const persistedControl: Record<string, any> = { ...nextControl };
  for (const key of ['agentDecisionPromptSegments', 'agentSkillifyPromptSegments']) {
    if (!hasOwn(existingControlPatch, key) && !hasOwn(requestedControlPatch, key)) {
      delete persistedControl[key];
    }
  }
  try {
    if (existing && validUid(existing.uid)) {
      const nextEntry = buildStateEntryPayload(persistedControl, nextSnapshot, hostBookName, existing, existing.uid);
      if (!restoreRollbackPatches) {
        await upsertWorldbookEntries(hostBookName, asWorldbookEntries([{ ...nextEntry, uid: existing.uid }]));
        return { updated: true, bookName: hostBookName, entryUid: existing.uid, control: nextControl, snapshot: nextSnapshot };
      }
      let confirmed = false;
      let writeSucceeded = false;
      for (let attempt = 0; attempt < 2 && !confirmed; attempt += 1) {
        try {
          await upsertWorldbookEntries(hostBookName, asWorldbookEntries([{ ...nextEntry, uid: existing.uid }]));
          writeSucceeded = true;
        } catch (error) {
          if (attempt === 1 && !confirmed) throw error;
        }
        confirmed = await confirmStateWrite(hostBookName, existing.uid, persistedControl, nextSnapshot);
      }
      if (confirmed) {
        return { updated: true, bookName: hostBookName, entryUid: existing.uid, control: nextControl, snapshot: nextSnapshot };
      }
      const rollbackSucceeded = await rollbackRestoredPatches(restoreRollbackPatches, restoreRestoredPatches || {});
      return {
        updated: false,
        bookName: current.bookName,
        entryUid: current.entryUid,
        reason: !rollbackSucceeded
          ? 'scope_state_write_rollback_failed'
          : (writeSucceeded ? 'scope_state_write_unconfirmed' : 'scope_state_write_failed'),
        stateConfirmed: false,
        control: current.control,
        snapshot: current.snapshot,
      };
    }

    const createdAfter = Date.now();
    const nextEntry = buildStateEntryPayload(persistedControl, nextSnapshot, hostBookName, undefined, undefined);
    await upsertWorldbookEntries(hostBookName, asWorldbookEntries([nextEntry]));
    const refreshedEntries = await getWorldbookEntries(hostBookName);
    const created = findCreatedStateEntry(refreshedEntries, hostBookName, createdAfter);
    if (created && validUid(created.uid)) {
      const backfilled = buildStateEntryPayload(persistedControl, nextSnapshot, hostBookName, created, created.uid);
      await upsertWorldbookEntries(hostBookName, asWorldbookEntries([{ ...backfilled, uid: created.uid }]));
      return { updated: true, bookName: hostBookName, entryUid: created.uid, control: nextControl, snapshot: nextSnapshot };
    }
    return { updated: true, bookName: hostBookName, reason: 'state_entry_uid_unresolved', control: nextControl, snapshot: nextSnapshot };
  } catch (error) {
    if (!restoreRollbackPatches) throw error;
    const rollbackSucceeded = await rollbackRestoredPatches(restoreRollbackPatches, restoreRestoredPatches || {});
    return {
      updated: false,
      bookName: current.bookName,
      entryUid: current.entryUid,
      reason: rollbackSucceeded ? 'scope_state_write_failed' : 'scope_state_write_rollback_failed',
      control: current.control,
      snapshot: current.snapshot,
    };
  }
}

export async function readAgentWorldbookControlFromWorldbooks_ACU(
  _readContext?: unknown,
): Promise<AgentWorldbookControlReadResult_ACU> {
  const state = await readAgentWorldbookStateInternal();
  return {
    control: state.control,
    source: state.source,
    bookName: state.bookName,
    entryUid: state.entryUid,
    duplicateCount: state.duplicateCount,
    writableBookName: state.writableBookName,
    reason: state.reason,
  };
}

export function writeAgentWorldbookControlToWorldbook_ACU(
  controlPatch: Partial<AgentWorldbookControl_ACU>,
): Promise<AgentWorldbookControlWriteResult_ACU> {
  return runExclusiveAgentWorldbookOperation(async () => {
    const result = await writeAgentWorldbookStateInternal({ control: controlPatch });
    return {
      updated: result.updated,
      bookName: result.bookName,
      entryUid: result.entryUid,
      reason: result.reason,
      stateConfirmed: result.stateConfirmed,
      control: result.control,
    };
  });
}

export async function resolveAgentWorldbookScopeBookNames_ACU(scope?: AgentWorldbookScope_ACU): Promise<string[]> {
  const resolvedScope = scope || (await readAgentWorldbookStateInternal()).control.worldbookScope;
  return resolveScopeBookNamesFromScope(resolvedScope);
}

// ─── Snapshot hydration / takeover / restore ────────────────────────────────

let cachedSnapshot: AgentWorldbookControlSnapshot_ACU = buildInactiveSnapshot();

export function getPlotAgentWorldbookSnapshot_ACU(): AgentWorldbookControlSnapshot_ACU {
  return cloneJson(cachedSnapshot);
}

async function readSnapshotInternal(options: {
  assumeLock?: boolean;
  state?: StateReadResult_ACU;
  bookNames?: string[];
} = {}): Promise<AgentWorldbookControlSnapshot_ACU> {
  const state = options.state ?? await readAgentWorldbookStateInternal();
  const bookNames = normalizeBookNamesForTakeover(
    options.bookNames ?? await resolveScopeBookNamesFromScope(state.control.worldbookScope),
  );
  const selectionSignature = buildSelectionSignature(bookNames);
  const rawActive = state.snapshot.active === true && state.snapshot.selectionSignature === selectionSignature
    ? normalizeSnapshotForCardState(state.snapshot)
    : null;

  const staleBookNames: string[] = [];
  const snapshotBooks: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]> = {};
  let createdAt = 0;
  for (const bookName of bookNames) {
    let entries: WorldbookEntry[];
    try {
      entries = await getWorldbookEntries(bookName);
    } catch (error) {
      if (isLorebookNotFoundError(error)) {
        staleBookNames.push(bookName);
        continue;
      }
      throw error;
    }
    const bookSnapshot: AgentWorldbookControlSnapshotEntry_ACU[] = [];
    for (const entry of entries || []) {
      if (!validUid((entry as any)?.uid)) continue;
      const meta = parseTakeoverMetaFromComment((entry as any)?.comment);
      if (!meta || meta.selectionSignature !== selectionSignature) continue;
      bookSnapshot.push({
        uid: (entry as any).uid,
        takeoverStatus: 'applied',
        previousEnabled: meta.previousEnabled !== false,
        previousKeys: Array.isArray(meta.previousKeys) ? meta.previousKeys : [],
        ...(meta.previousType !== undefined ? { previousType: meta.previousType } : {}),
        ...(meta.commentHash ? { commentHash: meta.commentHash } : {}),
      });
      createdAt = Math.max(createdAt, meta.createdAt || 0);
    }
    if (bookSnapshot.length > 0) snapshotBooks[bookName] = bookSnapshot;
  }

  let activeStateSnapshot = rawActive;
  if (staleBookNames.length > 0 && activeStateSnapshot) {
    const staleSet = new Set(staleBookNames);
    if (Object.keys(activeStateSnapshot.books || {}).some((bookName) => staleSet.has(bookName))) {
      const prunedBooks: Record<string, AgentWorldbookControlSnapshotEntry_ACU[]> = {};
      for (const [bookName, entries] of Object.entries(activeStateSnapshot.books || {})) {
        if (!staleSet.has(bookName)) prunedBooks[bookName] = entries;
      }
      activeStateSnapshot = { ...activeStateSnapshot, books: prunedBooks };
    }
  }

  if (Object.keys(snapshotBooks).length > 0) {
    const mergedBooks = mergeSnapshotBooks(activeStateSnapshot?.books || {}, snapshotBooks);
    const mergedSnapshot: AgentWorldbookControlSnapshot_ACU = {
      active: true,
      selectionSignature,
      createdAt: Math.max(activeStateSnapshot?.createdAt || 0, createdAt || 0) || Date.now(),
      books: mergedBooks,
    };
    if (!activeStateSnapshot || stableStringify(mergedSnapshot) !== stableStringify(state.snapshot)) {
      try {
        const writeTask = () => writeAgentWorldbookStateInternal({ snapshot: mergedSnapshot });
        const writeResult = options.assumeLock
          ? await writeTask()
          : await runExclusiveAgentWorldbookOperation(writeTask);
        if (!writeResult.updated) {
          logWarn('[Agent世界书] 迁移接管快照到独立状态条目未落盘，将继续保留条目 meta 作为恢复依据。');
          return activeStateSnapshot || buildInactiveSnapshot(selectionSignature);
        }
      } catch (error) {
        logWarn('[Agent世界书] 迁移旧接管快照到独立状态条目失败。', error);
        return activeStateSnapshot || buildInactiveSnapshot(selectionSignature);
      }
    }
    return mergedSnapshot;
  }

  if (activeStateSnapshot) return activeStateSnapshot;

  const legacySnapshot = normalizeSnapshotForCardState(readPlotSettings().agentWorldbookControlSnapshot);
  if (legacySnapshot.active === true && legacySnapshot.selectionSignature === selectionSignature) {
    return legacySnapshot;
  }
  return buildInactiveSnapshot(selectionSignature);
}

export async function refreshPlotAgentWorldbookSnapshotFromWorldbooks_ACU(
  _readContext?: unknown,
): Promise<AgentWorldbookControlSnapshot_ACU> {
  const snapshot = await readSnapshotInternal();
  cachedSnapshot = cloneJson(snapshot);
  return cloneJson(cachedSnapshot);
}

async function restoreTakeoverAfterScopeGrew(resolvedBookNames: string[], selectionSignature: string): Promise<void> {
  let previous: AgentWorldbookControlSnapshot_ACU;
  try {
    previous = (await readAgentWorldbookStateInternal()).snapshot;
  } catch (error) {
    logWarn('[Agent世界书] 读取接管账本失败，跳过作用域变化后的恢复。', error);
    return;
  }
  if (!previous?.active || !previous.selectionSignature || previous.selectionSignature === selectionSignature) return;
  const ledgerBookNames = Object.keys(previous.books || {}).map((name) => String(name || '').trim()).filter(Boolean);
  const scope = new Set(resolvedBookNames);
  if (ledgerBookNames.length === 0 || !ledgerBookNames.every((name) => scope.has(name))) return;
  const restore = await restoreSnapshotForScopeChange(previous, resolvedBookNames, { allowSignatureMismatch: true });
  if (restore.failed > 0 || restore.skipped > 0) {
    logWarn(`[Agent世界书] 作用域多了书之后按旧账本恢复不完整（恢复 ${restore.restored}、跳过 ${restore.skipped}、失败 ${restore.failed}），保留旧账本下次再试。`);
    return;
  }
  try {
    await writeAgentWorldbookStateInternal({ snapshot: buildInactiveSnapshot(selectionSignature) });
  } catch (error) {
    logWarn('[Agent世界书] 作用域多了书之后已恢复条目，但清空旧账本失败。', error);
  }
}

export function takeoverWorldbookGreenlights_ACU(): Promise<AgentWorldbookTakeoverResult_ACU> {
  return runExclusiveAgentWorldbookOperation(() => takeoverWorldbookGreenlightsExclusive());
}

async function takeoverWorldbookGreenlightsExclusive(): Promise<AgentWorldbookTakeoverResult_ACU> {
  const availability = await resolveAgentWorldbookFilterAvailability_ACU();
  const resolvedBookNames = normalizeBookNamesForTakeover(availability.bookNames);
  const selectionSignature = buildSelectionSignature(resolvedBookNames);

  if (!availability.available) {
    const snapshot = buildInactiveSnapshot(selectionSignature);
    cachedSnapshot = cloneJson(snapshot);
    return {
      updated: false,
      reason: availability.reason,
      bookNames: resolvedBookNames,
      selectionSignature,
      totalCandidates: 0,
      disabled: 0,
      failed: 0,
      snapshot,
      updates: [],
    };
  }

  await restoreTakeoverAfterScopeGrew(resolvedBookNames, selectionSignature);
  const existingSnapshot = await readSnapshotInternal({ assumeLock: true, bookNames: resolvedBookNames });
  const { snapshotBooks, updates } = await collectTakeoverCandidates(resolvedBookNames);
  const totalCandidates = updates.length;
  const shouldReconcileExistingActiveSnapshot = existingSnapshot.active === true && existingSnapshot.selectionSignature === selectionSignature;
  const reconciledExistingSnapshot = shouldReconcileExistingActiveSnapshot
    ? await reconcileExistingTakeoverSnapshot(existingSnapshot, selectionSignature)
    : { snapshot: buildInactiveSnapshot(selectionSignature), pruned: 0, staleSnapshot: buildInactiveSnapshot(selectionSignature) };
  const pendingCandidateBooks = markSnapshotBooksPending(snapshotBooks);
  const workingSnapshotBooks = mergeSnapshotBooks(existingSnapshot.books, pendingCandidateBooks);
  const workingSnapshot = Object.keys(workingSnapshotBooks).length > 0
    ? buildActiveSnapshot(selectionSignature, workingSnapshotBooks)
    : buildInactiveSnapshot(selectionSignature);

  let stateWriteFailed = 0;
  let persistentSnapshot = existingSnapshot;
  let stateWriteSucceeded = false;
  if (workingSnapshot.active === true) {
    try {
      const stateWriteResult = await writeAgentWorldbookStateInternal({ snapshot: workingSnapshot });
      stateWriteSucceeded = stateWriteResult.updated;
      if (!stateWriteSucceeded) stateWriteFailed = totalCandidates > 0 ? totalCandidates : reconciledExistingSnapshot.pruned;
      if (stateWriteSucceeded) persistentSnapshot = workingSnapshot;
    } catch (error) {
      logWarn('[Agent世界书] 写入独立接管快照失败，已阻止本次物理禁用以避免无法恢复。', error);
      stateWriteFailed = totalCandidates > 0 ? totalCandidates : reconciledExistingSnapshot.pruned;
    }
  }

  const disableResult = totalCandidates > 0 && stateWriteSucceeded
    ? await disableTakeoverCandidates(workingSnapshot, pendingCandidateBooks)
    : { disabled: 0, failed: 0, report: { applied: [], failed: [] } };
  const candidateOutcomeBooks = setSnapshotEntryStatusByUpdates(pendingCandidateBooks, disableResult.report.applied, 'applied');
  let restoreResult = emptyRestoreResult();
  const staleUpdates = Object.entries(reconciledExistingSnapshot.staleSnapshot.books || {})
    .flatMap(([bookName, entries]) => (entries || []).map((entry) => ({ bookName, uid: entry.uid })));

  if (reconciledExistingSnapshot.pruned > 0 && stateWriteSucceeded) {
    const restorePendingBooks = setSnapshotEntryStatusByUpdates(workingSnapshot.books, staleUpdates, 'pending');
    const restorePendingSnapshot = buildActiveSnapshot(selectionSignature, restorePendingBooks);
    try {
      const stateWriteResult = await writeAgentWorldbookStateInternal({ snapshot: restorePendingSnapshot });
      if (!stateWriteResult.updated) {
        stateWriteFailed += reconciledExistingSnapshot.pruned;
      } else {
        persistentSnapshot = restorePendingSnapshot;
        restoreResult = await restoreSnapshotEntriesForTakeover(reconciledExistingSnapshot.staleSnapshot);
      }
    } catch (error) {
      logWarn('[Agent世界书] 标记接管恢复待处理状态失败，未恢复旧条目以保留可重试状态。', error);
      stateWriteFailed += reconciledExistingSnapshot.pruned;
    }
  }

  if (stateWriteSucceeded && stateWriteFailed === 0 && (totalCandidates > 0 || reconciledExistingSnapshot.pruned > 0)) {
    const unresolvedStaleBooks = setSnapshotEntryStatusByUpdates(
      excludeSnapshotEntriesByUpdates(reconciledExistingSnapshot.staleSnapshot.books, [
        ...restoreResult.report.applied,
        ...restoreResult.missing,
      ]),
      staleUpdates,
      'applied',
    );
    const finalizedBooks = mergeSnapshotBooks(
      reconciledExistingSnapshot.snapshot.books,
      mergeSnapshotBooks(candidateOutcomeBooks, unresolvedStaleBooks),
    );
    const finalizedSnapshot = Object.keys(finalizedBooks).length > 0
      ? buildActiveSnapshot(selectionSignature, finalizedBooks)
      : buildInactiveSnapshot(selectionSignature);
    try {
      const stateWriteResult = await writeAgentWorldbookStateInternal({ snapshot: finalizedSnapshot });
      if (stateWriteResult.updated) persistentSnapshot = finalizedSnapshot;
      else stateWriteFailed += Math.max(disableResult.failed, restoreResult.failed, totalCandidates, reconciledExistingSnapshot.pruned);
    } catch (error) {
      logWarn('[Agent世界书] 接管结果收敛写入失败，已保留 pending 状态供后续刷新处理。', error);
      stateWriteFailed += Math.max(disableResult.failed, restoreResult.failed, totalCandidates, reconciledExistingSnapshot.pruned);
    }
  }

  cachedSnapshot = cloneJson(persistentSnapshot);
  const totalFailed = disableResult.failed + stateWriteFailed + restoreResult.failed;
  const reconciledChanged = restoreResult.restored > 0 || restoreResult.skipped > 0 || restoreResult.failed > 0 || reconciledExistingSnapshot.pruned > 0;
  return {
    updated: disableResult.disabled > 0 || totalFailed > 0 || reconciledChanged,
    reason: stateWriteFailed > 0
      ? 'snapshot_state_write_failed'
      : (totalCandidates > 0
        ? 'native_worldbook_trigger_disabled'
        : (reconciledExistingSnapshot.pruned > 0
          ? 'native_worldbook_trigger_snapshot_reconciled'
          : (shouldReconcileExistingActiveSnapshot
            ? 'native_worldbook_trigger_already_disabled'
            : 'empty_candidates'))),
    bookNames: resolvedBookNames,
    selectionSignature,
    totalCandidates,
    disabled: disableResult.disabled,
    failed: totalFailed,
    snapshot: cloneJson(persistentSnapshot),
    updates,
  };
}

async function collectRecoveredPendingSnapshotUpdates(
  snapshot: AgentWorldbookControlSnapshot_ACU,
): Promise<{ recovered: AgentWorldbookTakeoverEntryUpdate_ACU[]; stillTakenOver: AgentWorldbookTakeoverEntryUpdate_ACU[] }> {
  const recovered: AgentWorldbookTakeoverEntryUpdate_ACU[] = [];
  const stillTakenOver: AgentWorldbookTakeoverEntryUpdate_ACU[] = [];
  for (const [bookName, snapshotEntries] of Object.entries(snapshot.books || {})) {
    const pendingEntries = (snapshotEntries || []).filter((entry) => entry.takeoverStatus === 'pending' && validUid(entry?.uid));
    if (pendingEntries.length === 0) continue;
    let entriesList: any[] = [];
    try {
      entriesList = await getWorldbookEntries(bookName);
    } catch (error) {
      if (!isLorebookNotFoundError(error)) throw error;
    }
    const entriesByUid = new Map((entriesList || []).map((entry) => [String((entry as any)?.uid), entry as any]));
    for (const snapshotEntry of pendingEntries) {
      const entry = entriesByUid.get(String(snapshotEntry.uid));
      if (!entry) {
        recovered.push({ bookName, uid: snapshotEntry.uid });
        continue;
      }
      if (hasTakeoverMetaBlock(entry.comment)) {
        const decision = decideEntryRestore(snapshotEntry, entry, { missingCommentHash: 'skip', metaStripMode: 'strict' });
        if (decision.kind === 'restore') stillTakenOver.push({ bookName, uid: snapshotEntry.uid });
        continue;
      }
      if (!snapshotEntry.commentHash || !doesCommentHashMatch(snapshotEntry.commentHash, String(entry.comment || ''))) continue;
      const previousKeys = Array.isArray(snapshotEntry.previousKeys) ? snapshotEntry.previousKeys : [];
      const keys = Array.isArray(entry.keys) ? entry.keys : [];
      if (entry.enabled !== (snapshotEntry.previousEnabled !== false)
        || entry.type !== snapshotEntry.previousType
        || JSON.stringify(keys) !== JSON.stringify(previousKeys)) continue;
      recovered.push({ bookName, uid: snapshotEntry.uid });
    }
  }
  return { recovered, stillTakenOver };
}

async function deleteInternalEntriesByComment(bookNames: string[], comment: string): Promise<number> {
  let deleted = 0;
  for (const bookName of normalizeBookNamesForTakeover(bookNames)) {
    let entries: WorldbookEntry[];
    try {
      entries = await getWorldbookEntries(bookName);
    } catch (error) {
      if (isLorebookNotFoundError(error)) continue;
      throw error;
    }
    const matchedUids = (entries || [])
      .filter((entry) => String((entry as any)?.comment || '').trim() === comment && validUid((entry as any)?.uid))
      .map((entry) => String((entry as any).uid));
    if (matchedUids.length === 0) continue;
    const uidSet = new Set(matchedUids);
    await deleteWorldbookEntries(bookName, (entry) => uidSet.has(String((entry as any)?.uid)));
    deleted += matchedUids.length;
  }
  return deleted;
}

async function deleteAgentWorldbookStateEntryInternal(): Promise<number> {
  const names = normalizeBookNameList([
    await resolveHostBookForScope((await readAgentWorldbookStateInternal()).control.worldbookScope).catch(() => ''),
    ...getManualPlotWorldbookNames(),
    ...getCharacterWorldbookOrderedNames(),
  ]);
  let deleted = 0;
  for (const targetBookName of names) {
    let entries: WorldbookEntry[];
    try {
      entries = await getWorldbookEntries(targetBookName);
    } catch (error) {
      if (isLorebookNotFoundError(error)) continue;
      logWarn(`[Agent世界书] 读取世界书失败，跳过状态条目清理：${targetBookName}`, error);
      continue;
    }
    const matchedByUid = new Map<string, any>();
    for (const entry of entries || []) {
      const anyEntry = entry as any;
      if (!validUid(anyEntry?.uid)) continue;
      const isStateEntry = !!parseStateMeta(anyEntry?.content) || String(anyEntry?.comment || '').trim() === AGENT_WORLDBOOK_CONFIG_COMMENT;
      if (isStateEntry) matchedByUid.set(String(anyEntry.uid), anyEntry);
    }
    const matched = Array.from(matchedByUid.values());
    if (matched.length === 0) continue;
    const uidSet = new Set(matched.map((entry) => String(entry.uid)));
    await deleteWorldbookEntries(targetBookName, (entry) => uidSet.has(String((entry as any)?.uid)));
    deleted += matched.length;
  }
  return deleted;
}

function clearLegacyPlotAgentWorldbookSnapshot(): boolean {
  const plotSettings = (settings_ACU as any)?.plotSettings;
  if (!plotSettings || typeof plotSettings !== 'object' || !hasOwn(plotSettings, 'agentWorldbookControlSnapshot')) return false;
  delete plotSettings.agentWorldbookControlSnapshot;
  try {
    saveSettings_ACU();
  } catch {
    // best-effort settings persistence
  }
  return true;
}

export function restoreWorldbookGreenlights_ACU(options: {
  cleanupMode?: 'full' | 'restore_only';
} = {}): Promise<AgentWorldbookRestoreResult_ACU> {
  return runExclusiveAgentWorldbookOperation(() => restoreWorldbookGreenlightsExclusive(options));
}

async function restoreWorldbookGreenlightsExclusive(options: {
  cleanupMode?: 'full' | 'restore_only';
} = {}): Promise<AgentWorldbookRestoreResult_ACU> {
  const cleanupMode = options.cleanupMode || 'full';
  const initialState = await readAgentWorldbookStateInternal();
  const resolvedBookNames = normalizeBookNamesForTakeover(
    await resolveScopeBookNamesFromScope(initialState.control.worldbookScope),
  );
  const selectionSignature = buildSelectionSignature(resolvedBookNames);
  if (cleanupMode === 'full') await restoreTakeoverAfterScopeGrew(resolvedBookNames, selectionSignature);

  const worldbookSnapshot = await readSnapshotInternal({ assumeLock: true, bookNames: resolvedBookNames });
  const legacySnapshot = normalizeSnapshotForCardState(readPlotSettings().agentWorldbookControlSnapshot);
  const stateAfter = await readAgentWorldbookStateInternal();
  const stateSnapshotOnly = stateAfter.snapshot.active === true && stateAfter.snapshot.selectionSignature === selectionSignature
    ? stateAfter.snapshot
    : buildInactiveSnapshot(selectionSignature);
  const shouldUseLegacySnapshot = stateSnapshotOnly.active !== true
    && legacySnapshot.active === true
    && legacySnapshot.selectionSignature === selectionSignature;
  let snapshot = worldbookSnapshot;
  const shouldRestoreSnapshot = snapshot.active === true && snapshot.selectionSignature === selectionSignature;
  let recoveredPendingUpdates: AgentWorldbookTakeoverEntryUpdate_ACU[] = [];
  let pendingRecoveryReadFailed = false;
  if (cleanupMode === 'full' && shouldRestoreSnapshot) {
    try {
      const pending = await collectRecoveredPendingSnapshotUpdates(snapshot);
      recoveredPendingUpdates = pending.recovered;
      snapshot = { ...snapshot, books: setSnapshotEntryStatusByUpdates(snapshot.books, pending.stillTakenOver, 'applied') };
    } catch (error) {
      pendingRecoveryReadFailed = true;
      logWarn('[Agent世界书] 检查待处理恢复结果失败，已保留 pending 状态供后续诊断。', error);
    }
  }

  const restoreUpdates = cleanupMode === 'full' && shouldRestoreSnapshot
    ? Object.entries(snapshot.books || {}).flatMap(([bookName, entries]) => (entries || [])
      .filter((entry) => entry.takeoverStatus !== 'pending' && validUid(entry?.uid))
      .map((entry) => ({ bookName, uid: entry.uid })))
    : [];
  const restorePendingSnapshot = shouldRestoreSnapshot && restoreUpdates.length > 0
    ? buildActiveSnapshot(
      selectionSignature,
      setSnapshotEntryStatusByUpdates(snapshot.books, restoreUpdates, 'pending'),
    )
    : snapshot;
  let stateWriteFailed = 0;
  let pendingSnapshotPersisted = false;
  if (restoreUpdates.length > 0) {
    try {
      const stateWriteResult = await writeAgentWorldbookStateInternal({ snapshot: restorePendingSnapshot });
      pendingSnapshotPersisted = stateWriteResult.updated;
      if (!pendingSnapshotPersisted) stateWriteFailed = restoreUpdates.length;
    } catch (error) {
      stateWriteFailed = restoreUpdates.length;
      logWarn('[Agent世界书] 标记接管恢复待处理状态失败，未恢复条目以保留可重试状态。', error);
    }
  }

  const restoreResult = shouldRestoreSnapshot && (cleanupMode !== 'full' || restoreUpdates.length === 0 || pendingSnapshotPersisted)
    ? await restoreSnapshotEntriesForTakeover(snapshot)
    : emptyRestoreResult();
  const completedRestoreUpdates = [
    ...recoveredPendingUpdates,
    ...restoreResult.report.applied,
    ...restoreResult.missing,
  ];
  const remainingBooks = shouldRestoreSnapshot
    ? setSnapshotEntryStatusByUpdates(
      excludeSnapshotEntriesByUpdates(restorePendingSnapshot.books, completedRestoreUpdates),
      restoreResult.report.failed,
      'applied',
    )
    : {};
  const finalizedSnapshot = Object.keys(remainingBooks).length > 0
    ? buildActiveSnapshot(selectionSignature, remainingBooks)
    : buildInactiveSnapshot(selectionSignature);
  let persistentSnapshot = pendingSnapshotPersisted ? restorePendingSnapshot : snapshot;
  const canFinalizeSnapshot = cleanupMode === 'full'
    && shouldRestoreSnapshot
    && !pendingRecoveryReadFailed
    && (restoreUpdates.length === 0 || pendingSnapshotPersisted);
  if (canFinalizeSnapshot && shouldRestoreSnapshot) {
    try {
      const stateWriteResult = await writeAgentWorldbookStateInternal({ snapshot: finalizedSnapshot });
      if (stateWriteResult.updated) persistentSnapshot = finalizedSnapshot;
      else stateWriteFailed += Math.max(1, completedRestoreUpdates.length);
    } catch (error) {
      stateWriteFailed += Math.max(1, completedRestoreUpdates.length);
      logWarn('[Agent世界书] 接管恢复结果收敛写入失败，已保留 pending 状态供后续诊断。', error);
    }
  } else if (cleanupMode !== 'full' && shouldRestoreSnapshot) {
    // restore_only: converge the persisted snapshot (inactive when fully restored) but keep state/config entry.
    try {
      const stateWriteResult = await writeAgentWorldbookStateInternal({ snapshot: finalizedSnapshot });
      if (stateWriteResult.updated) persistentSnapshot = finalizedSnapshot;
    } catch (error) {
      logWarn('[Agent世界书] restore_only 收敛接管快照失败。', error);
    }
  }

  const canCleanupPersistentSnapshot = cleanupMode === 'full'
    && !pendingRecoveryReadFailed
    && stateWriteFailed === 0
    && finalizedSnapshot.active !== true
    && (!shouldRestoreSnapshot || canFinalizeSnapshot);
  let deletedFinalGreenlights = 0;
  try {
    deletedFinalGreenlights = await deleteInternalEntriesByComment(resolvedBookNames, AGENT_FINAL_GENERATION_GREENLIGHT_COMMENT);
  } catch (error) {
    restoreResult.failed += 1;
    logWarn('[Agent世界书] 清理最终生成绿灯内部条目失败；继续执行快照收敛。', error);
  }
  let deletedSnapshots = 0;
  if (cleanupMode === 'full') {
    try {
      deletedSnapshots = await deleteInternalEntriesByComment(resolvedBookNames, AGENT_WORLDBOOK_SNAPSHOT_COMMENT);
    } catch (error) {
      restoreResult.failed += 1;
      logWarn('[Agent世界书] 清理接管快照内部条目失败；继续执行快照收敛。', error);
    }
  }
  const canClearLegacySnapshot = cleanupMode === 'full' && shouldUseLegacySnapshot && restoreResult.skipped === 0 && restoreResult.failed === 0;
  const deletedStateEntries = canCleanupPersistentSnapshot ? await deleteAgentWorldbookStateEntryInternal() : 0;
  const legacySnapshotCleared = canClearLegacySnapshot && clearLegacyPlotAgentWorldbookSnapshot() ? 1 : 0;
  const cleaned = deletedFinalGreenlights + deletedSnapshots + deletedStateEntries + legacySnapshotCleared;
  const changed = restoreResult.restored + restoreResult.failed + stateWriteFailed + cleaned;

  cachedSnapshot = cloneJson(canCleanupPersistentSnapshot ? buildInactiveSnapshot(selectionSignature) : persistentSnapshot);
  return {
    updated: changed > 0,
    reason: stateWriteFailed > 0
      ? 'snapshot_state_write_failed'
      : (restoreResult.restored > 0
        ? 'native_worldbook_trigger_restored'
        : (restoreResult.failed > 0
          ? 'native_worldbook_trigger_restore_failed'
          : (restoreResult.skipped > 0
            ? 'native_worldbook_trigger_restore_skipped'
            : (cleaned > 0 ? 'legacy_artifacts_cleaned' : 'no_active_snapshot')))),
    bookNames: resolvedBookNames,
    selectionSignature,
    restored: restoreResult.restored,
    skipped: restoreResult.skipped,
    failed: restoreResult.failed,
    updates: [],
  };
}

export async function resolveAgentWorldbookFilterAvailability_ACU(
  _readContext?: unknown,
): Promise<AgentWorldbookFilterAvailability_ACU> {
  const config = await readAgentWorldbookControlFromWorldbooks_ACU();
  const enabled = config.source === 'worldbook' && config.control.enabled === true && config.control.mode === 'agent';
  const bookNames = enabled ? await resolveAgentWorldbookScopeBookNames_ACU(config.control.worldbookScope) : [];
  const skillMetas = enabled && bookNames.length > 0 ? await listWorldbookSkillMetas(bookNames) : [];
  const base = {
    configuredMode: config.control.mode,
    control: config.control,
    configSource: config.source,
    skillCount: skillMetas.length,
    bookNames,
    configBookName: config.bookName || '',
    writableBookName: config.writableBookName || '',
    skillMetas,
  };
  if (config.source !== 'worldbook') return { ...base, available: false, reason: 'no_card_agent_config' };
  if (!enabled) return { ...base, available: false, reason: 'not_agent_mode' };
  if (bookNames.length === 0) return { ...base, available: false, reason: 'empty_scope' };
  return { ...base, available: true, reason: 'available' };
}

// ─── Skillify ───────────────────────────────────────────────────────────────

interface SkillifySummary_ACU {
  bookName: string;
  uid: string | number;
  comment: string;
  content: string;
  keys: string[];
  existingSkillMeta: WorldbookSkillMeta_ACU | null;
  tk: number;
}

function readLegacySkillifyControl(): AgentWorldbookControl_ACU {
  const legacy = readPlotSettings().agentWorldbookControl;
  return normalizeAgentWorldbookControl(isPlainObject(legacy) ? legacy : {});
}

async function resolveSkillifyControl(): Promise<AgentWorldbookControl_ACU> {
  try {
    return (await readAgentWorldbookControlFromWorldbooks_ACU()).control;
  } catch {
    return readLegacySkillifyControl();
  }
}

function buildSkillifySummary(bookName: string, entry: Record<string, any>): SkillifySummary_ACU {
  const rawComment = String(entry?.comment || entry?.name || '').trim();
  const strippedComment = stripSkillMetaBlock(rawComment);
  const comment = strippedComment || String(entry?.name || '').trim();
  const content = String(entry?.content || '').trim();
  return {
    bookName,
    uid: entry.uid,
    comment,
    content,
    keys: getEntryKeywords(entry),
    existingSkillMeta: parseWorldbookSkillMetaFromComment_ACU(rawComment),
    tk: 0,
  };
}

function shouldSkipSkillifyEntry(summary: SkillifySummary_ACU, options: AgentSkillifyOptions_ACU = {}): string | null {
  const existing = summary.existingSkillMeta;
  if (!existing) return null;
  const hasExistingText = !!(existing.description || existing.triggerWhen);
  if (hasExistingText && options.overwriteManual !== true) {
    return existing.updatedBy === 'manual' ? '已存在用户手动编辑的 Skill 元数据' : '已存在 Skill 元数据';
  }
  return null;
}

function stringifyPlaceholderValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || typeof value === 'undefined') return '';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function renderSkillifyPrompt(
  summary: SkillifySummary_ACU,
  control: AgentWorldbookControl_ACU,
): ChatCompletionMessage[] {
  const placeholders: Record<string, unknown> = {
    'agent.skillify.bookName': summary.bookName,
    'agent.skillify.uid': summary.uid,
    'agent.skillify.comment': summary.comment || '（空）',
    'agent.skillify.content': summary.content || '（空）',
    'agent.skillify.keysText': summary.keys.join('、') || '（空）',
    'agent.skillify.tk': summary.tk,
    'agent.skillify.contentPreview': summary.content || '（空）',
    'agent.skillify.existingSkillMetaJson': summary.existingSkillMeta || {},
    'agent.skillify.outputSchemaJson': { description: '...', triggerWhen: '...' },
  };
  const fallback = getDefaultAgentSkillifyPromptSegments_ACU();
  const segments = normalizePromptSegments_ACU(control.agentSkillifyPromptSegments, fallback);
  const rendered = segments.map((segment) => ({
    role: normalizeRole_ACU(segment.role) as ChatCompletionMessage['role'],
    content: segment.content.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (raw, key: string) => (
      Object.prototype.hasOwnProperty.call(placeholders, key) ? stringifyPlaceholderValue(placeholders[key]) : raw
    )),
  })).filter((message) => message.content.trim());
  if (rendered.length > 0) return rendered;
  return normalizePromptSegments_ACU(fallback, fallback).map((segment) => ({
    role: normalizeRole_ACU(segment.role) as ChatCompletionMessage['role'],
    content: segment.content.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (raw, key: string) => (
      Object.prototype.hasOwnProperty.call(placeholders, key) ? stringifyPlaceholderValue(placeholders[key]) : raw
    )),
  })).filter((message) => message.content.trim());
}

function extractJsonObjectText(text: string): string | null {
  const cleaned = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  return cleaned.slice(start, end + 1);
}

function parseAgentSkillifyResponse(responseText: string): Pick<WorldbookSkillMeta_ACU, 'description' | 'triggerWhen'> | null {
  const jsonText = extractJsonObjectText(responseText);
  if (!jsonText) return null;
  try {
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    const description = typeof parsed.description === 'string' ? parsed.description.trim() : '';
    const triggerWhen = typeof parsed.triggerWhen === 'string' ? parsed.triggerWhen.trim() : '';
    if (!description && !triggerWhen) return null;
    return { description, triggerWhen };
  } catch {
    return null;
  }
}

function resolveAgentAiMaxAttempts(options: AgentSkillifyOptions_ACU, control: AgentWorldbookControl_ACU): number {
  const contextSettings = normalizeAgentContextSettings_ACU(control.contextSettings);
  const raw = Number.isFinite(Number(options.maxAiRetries)) && Number(options.maxAiRetries) > 0
    ? Number(options.maxAiRetries)
    : contextSettings.agentAiMaxRetries;
  return Math.max(1, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(raw)));
}

let skillifyAiClient: AiClient | null = null;

function getSkillifyAiClient(): AiClient {
  if (!skillifyAiClient) skillifyAiClient = new AiClient({ getSettings: () => settings_ACU as any });
  return skillifyAiClient;
}

function compareSkillifyCandidates(
  left: { summary: SkillifySummary_ACU; index: number },
  right: { summary: SkillifySummary_ACU; index: number },
): number {
  const leftUid = left.summary.uid;
  const rightUid = right.summary.uid;
  if (typeof leftUid === 'number' && Number.isFinite(leftUid) && typeof rightUid === 'number' && Number.isFinite(rightUid)) {
    return leftUid - rightUid || left.index - right.index;
  }
  return String(leftUid).localeCompare(String(rightUid)) || left.index - right.index;
}

function getSkillifySelectionKey(bookName: string, uid: string | number): string {
  return `${String(bookName || '').trim()}\u0000${String(uid)}`;
}

interface SkillifyCandidateBatch_ACU {
  selectedCandidates: SkillifySummary_ACU[];
  totalMatched: number;
  selectedForRun: number;
  remaining: number;
  truncated: boolean;
  nextCursor?: AgentSkillifyCursor_ACU;
}

async function collectWorldbookSkillifyBatch(
  bookNames: string[],
  options: AgentSkillifyOptions_ACU,
  control: AgentWorldbookControl_ACU,
): Promise<SkillifyCandidateBatch_ACU> {
  const normalizedBookNames = normalizeBookNameList(bookNames);
  const selectedKeys = Array.isArray(options.selectedEntries)
    ? new Set(options.selectedEntries
      .filter((entry) => String(entry?.bookName || '').trim() && validUid(entry?.uid))
      .map((entry) => getSkillifySelectionKey(entry.bookName, entry.uid)))
    : null;
  const candidatesByBook = new Map<string, SkillifySummary_ACU[]>();
  for (const bookName of normalizedBookNames) {
    let entries: WorldbookEntry[] = [];
    try {
      entries = await getWorldbookEntries(bookName);
    } catch (error) {
      if (!isLorebookNotFoundError(error)) logWarn(`[AgentSkillify] 读取世界书失败：${bookName}`, error);
      entries = [];
    }
    const candidates = (entries || [])
      .map((entry, index) => ({ entry: entry as any, index }))
      .filter(({ entry }) => isWorldbookEntrySkillifyCandidate_ACU(entry))
      .filter(({ entry }) => !selectedKeys || selectedKeys.has(getSkillifySelectionKey(bookName, entry.uid)))
      .map(({ entry, index }) => ({ summary: buildSkillifySummary(bookName, entry), index }))
      .sort(compareSkillifyCandidates)
      .map(({ summary }) => summary);
    candidatesByBook.set(bookName, candidates);
  }

  const allCandidates: SkillifySummary_ACU[] = [];
  for (let round = 0; ; round += 1) {
    let added = false;
    for (const bookName of normalizedBookNames) {
      const candidate = candidatesByBook.get(bookName)?.[round];
      if (candidate) {
        allCandidates.push(candidate);
        added = true;
      }
    }
    if (!added) break;
  }

  let cursorStart = 0;
  if (options.cursor) {
    const cursorIndex = allCandidates.findIndex((candidate) => (
      candidate.bookName === options.cursor!.bookName && String(candidate.uid) === String(options.cursor!.uid)
    ));
    if (cursorIndex < 0) throw new Error('Agent Skillify 游标无效：所属世界书条目已删除或不在当前待处理范围内。');
    cursorStart = cursorIndex + 1;
  }

  const allPendingCandidates = allCandidates.slice(cursorStart).filter((candidate) => !shouldSkipSkillifyEntry(candidate, options));
  const configuredBatchSize = Number(options.maxEntries);
  const batchSize = Number.isFinite(configuredBatchSize) && configuredBatchSize > 0
    ? Math.max(1, Math.trunc(configuredBatchSize))
    : normalizeAgentContextSettings_ACU(control.contextSettings).skillifyMaxEntries;
  const selectedCandidates = allPendingCandidates.slice(0, batchSize);
  const remaining = allPendingCandidates.length - selectedCandidates.length;
  const lastSelected = selectedCandidates[selectedCandidates.length - 1];
  return {
    selectedCandidates,
    totalMatched: allPendingCandidates.length,
    selectedForRun: selectedCandidates.length,
    remaining,
    truncated: remaining > 0,
    nextCursor: lastSelected ? { bookName: lastSelected.bookName, uid: lastSelected.uid } : undefined,
  };
}

function summarizeRunResults(
  results: AgentSkillifyEntryResult_ACU[],
  batch: SkillifyCandidateBatch_ACU = {
    selectedCandidates: [],
    totalMatched: results.length,
    selectedForRun: results.length,
    remaining: 0,
    truncated: false,
  },
): AgentSkillifyRunResult_ACU {
  return {
    totalCandidates: results.length,
    totalMatched: batch.totalMatched,
    selectedForRun: batch.selectedForRun,
    remaining: batch.remaining,
    truncated: batch.truncated,
    nextCursor: batch.nextCursor,
    updated: results.filter((result) => result.status === 'updated').length,
    skipped: results.filter((result) => result.status === 'skipped').length,
    failed: results.filter((result) => result.status === 'failed').length,
    results,
  };
}

async function skillifySingleEntry(
  summary: SkillifySummary_ACU,
  options: AgentSkillifyOptions_ACU,
  control: AgentWorldbookControl_ACU,
  progressState: { current: number; total: number; updated: number; skipped: number; failed: number },
): Promise<AgentSkillifyEntryResult_ACU> {
  const skipReason = shouldSkipSkillifyEntry(summary, options);
  if (skipReason) {
    return { status: 'skipped', bookName: summary.bookName, uid: summary.uid, reason: skipReason };
  }
  const presetName = options.presetName ?? control.agentSkillApiPreset ?? '';
  const messages = renderSkillifyPrompt(summary, control);
  const maxAttempts = resolveAgentAiMaxAttempts(options, control);
  let lastReason = 'AI 未返回内容';
  let meta: Pick<WorldbookSkillMeta_ACU, 'description' | 'triggerWhen'> | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let retryable = true;
    try {
      const response = await getSkillifyAiClient().complete({
        messages,
        presetName,
        namespace: 'agent-skillify',
        source: 'Agent 技能化',
        signal: options.signal ?? null,
      }, { needsJsonFormat: true, maxRetries: 0 });
      const responseText = String(response?.text ?? '').trim();
      if (!responseText) {
        lastReason = 'AI 未返回内容';
      } else {
        meta = parseAgentSkillifyResponse(responseText);
        if (meta) break;
        lastReason = 'AI 返回不是有效 Skill JSON';
      }
    } catch (error) {
      if (options.signal?.aborted || isAbortError(error)) {
        throw new Error(`agent_skillify_entry_aborted:${summary.bookName}:${String(summary.uid)}`);
      }
      lastReason = `AI 调用异常：${errorText(error)}`;
      retryable = isRetryableAiError(error);
    }
    if (!retryable) break;
    if (attempt < maxAttempts) {
      options.onProgress?.({
        phase: 'retry',
        current: progressState.current,
        total: progressState.total,
        updated: progressState.updated,
        skipped: progressState.skipped,
        failed: progressState.failed,
        bookName: summary.bookName,
        uid: summary.uid,
        attempt,
        maxAttempts,
        message: lastReason,
      });
    }
  }
  if (!meta) return { status: 'failed', bookName: summary.bookName, uid: summary.uid, reason: lastReason };

  options.onProgress?.({
    phase: 'saving',
    current: progressState.current,
    total: progressState.total,
    updated: progressState.updated,
    skipped: progressState.skipped,
    failed: progressState.failed,
    bookName: summary.bookName,
    uid: summary.uid,
    maxAttempts,
  });
  const savedMeta = { ...meta, tk: summary.tk };
  const saveResult = await saveWorldbookEntrySkillMeta_ACU(summary.bookName, summary.uid, savedMeta, 'agent-skillify');
  if (!saveResult.updated && saveResult.reason && saveResult.reason !== '世界书 Skill 元数据未变化') {
    return { status: 'failed', bookName: summary.bookName, uid: summary.uid, reason: saveResult.reason, meta: savedMeta };
  }
  return {
    status: saveResult.updated ? 'updated' : 'skipped',
    bookName: summary.bookName,
    uid: summary.uid,
    reason: saveResult.reason,
    meta: savedMeta,
  };
}

export async function skillifyWorldbookEntries_ACU(
  bookNames: string[],
  options: AgentSkillifyOptions_ACU = {},
): Promise<AgentSkillifyRunResult_ACU> {
  options.onProgress?.({ phase: 'collecting', current: 0, total: 0, updated: 0, skipped: 0, failed: 0 });
  const control = await resolveSkillifyControl();
  const batch = await collectWorldbookSkillifyBatch(bookNames, options, control);
  const candidates: SkillifySummary_ACU[] = await Promise.all(batch.selectedCandidates.map(async (candidate) => ({
    ...candidate,
    tk: estimateTokens(candidate.content || candidate.comment),
  })));
  if (candidates.length === 0) {
    const empty = summarizeRunResults([], batch);
    options.onProgress?.({ phase: 'complete', current: 0, total: 0, updated: 0, skipped: 0, failed: 0 });
    return empty;
  }
  const configuredConcurrency = Number.isFinite(Number(options.maxConcurrency)) && Number(options.maxConcurrency) > 0
    ? Number(options.maxConcurrency)
    : (Number(control.maxSkillifyConcurrency) || createDefaultAgentWorldbookControl().maxSkillifyConcurrency);
  const concurrency = Math.max(1, Math.min(configuredConcurrency, candidates.length, Number.MAX_SAFE_INTEGER));
  const progressState = { current: 0, total: candidates.length, updated: 0, skipped: 0, failed: 0 };
  options.onProgress?.({ phase: 'processing', ...progressState });
  const results = await runWithConcurrency(candidates, concurrency, async (summary, index) => {
    const result = await skillifySingleEntry(summary, options, control, progressState);
    progressState.current += 1;
    if (result.status === 'updated') progressState.updated += 1;
    else if (result.status === 'skipped') progressState.skipped += 1;
    else if (result.status === 'failed') progressState.failed += 1;
    options.onProgress?.({
      phase: 'entry_done',
      ...progressState,
      bookName: summary.bookName,
      uid: summary.uid,
      message: result.reason || `条目 ${index + 1} 已处理`,
    });
    return result;
  }, options.signal ?? undefined);
  const summary = summarizeRunResults(results, batch);
  options.onProgress?.({
    phase: 'complete',
    current: summary.totalCandidates,
    total: summary.totalCandidates,
    updated: summary.updated,
    skipped: summary.skipped,
    failed: summary.failed,
  });
  return summary;
}

export async function skillifyCurrentPlotWorldbookSelection_ACU(
  options: AgentSkillifyOptions_ACU = {},
): Promise<AgentSkillifyRunResult_ACU> {
  const bookNames = await resolveAgentWorldbookScopeBookNames_ACU();
  if (bookNames.length === 0) return summarizeRunResults([]);
  return skillifyWorldbookEntries_ACU(bookNames, options);
}

// ─── Favorite worldbooks ────────────────────────────────────────────────────

const FAVORITE_WORLDBOOKS_KEY = 'agentFavoriteWorldbooks';

function normalizeFavoriteWorldbookNames(raw: unknown): string[] {
  return normalizeBookNameList(raw);
}

export function readFavoriteWorldbookNames_ACU(): string[] {
  return normalizeFavoriteWorldbookNames((settings_ACU as any)?.[FAVORITE_WORLDBOOKS_KEY]);
}

export function writeFavoriteWorldbookNames_ACU(names: unknown): FavoriteWorldbookWriteResult_ACU {
  const normalized = normalizeFavoriteWorldbookNames(names);
  const previous = readFavoriteWorldbookNames_ACU();
  (settings_ACU as any)[FAVORITE_WORLDBOOKS_KEY] = normalized;
  const rollback = (): void => { (settings_ACU as any)[FAVORITE_WORLDBOOKS_KEY] = previous; };
  let saveResult: { saved: boolean; error?: string; warning?: string };
  try {
    saveResult = saveSettings_ACU();
  } catch (error) {
    rollback();
    return { names: previous, saved: false, error: errorText(error) };
  }
  if (!saveResult.saved) {
    rollback();
    return { names: previous, saved: false, error: saveResult.error || saveResult.warning || '保存设置失败。' };
  }
  return { names: normalized, saved: true };
}

function sanitizeWorldbookNamePart(text: string): string {
  return String(text || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .trim()
    .replace(/[.\s]+$/, '');
}

function buildMountedWorldbookName(characterName: string, bookName: string): string {
  return `${sanitizeWorldbookNamePart(bookName)}-${sanitizeWorldbookNamePart(characterName)}`;
}

interface CurrentSingleCharacter_ACU {
  name: string;
  avatar: string;
}

function getCurrentSingleCharacter(): CurrentSingleCharacter_ACU | null {
  const ctx = getSillyTavernContext();
  if (!ctx) return null;
  const groupId = (ctx as any).groupId;
  if (groupId !== undefined && groupId !== null && groupId !== '') return null;
  const characters = Array.isArray(ctx.characters) ? ctx.characters : [];
  const rawId = ctx.characterId ?? ctx.this_chid;
  const index = Number(rawId);
  const character = Number.isFinite(index) ? characters[index] : null;
  const name = typeof character?.name === 'string' ? character.name.trim() : '';
  const avatar = typeof character?.avatar === 'string' ? character.avatar : '';
  return name && avatar ? { name, avatar } : null;
}

async function listWorldbookNamesLive(): Promise<string[]> {
  try {
    const ctx = getSillyTavernContext();
    const getter = (ctx as any)?.getWorldInfoNames;
    if (typeof getter === 'function') {
      const live = await getter.call(ctx);
      if (Array.isArray(live)) return live.map((name) => String(name));
    }
  } catch {
    // fall through to gateway list
  }
  return listWorldbookNames();
}

async function loadWorldbookFile(name: string): Promise<Record<string, any> | null> {
  const ctx = getSillyTavernContext() as any;
  if (!ctx || typeof ctx.loadWorldInfo !== 'function') throw new Error('宿主不支持读取整本世界书。');
  const data = await ctx.loadWorldInfo(name);
  return data && typeof data === 'object' ? data as Record<string, any> : null;
}

async function saveWorldbookFile(name: string, data: Record<string, any>): Promise<void> {
  const ctx = getSillyTavernContext() as any;
  if (!ctx || typeof ctx.saveWorldInfo !== 'function') throw new Error('宿主不支持写入整本世界书。');
  await ctx.saveWorldInfo(name, data as HostWorldbookData, true);
  if (typeof ctx.updateWorldInfoList === 'function') {
    try {
      await ctx.updateWorldInfoList();
    } catch {
      // best-effort host list refresh
    }
  }
}

async function loadHostWorldInfoModule(): Promise<any | null> {
  try {
    const moduleUrl = ['/scripts', 'world-info.js'].join('/');
    const mod: any = await import(/* @vite-ignore */ moduleUrl);
    return mod && typeof mod === 'object' ? mod : null;
  } catch {
    return null;
  }
}

function readHostModuleExtraBooks(mod: any, avatarBase: string): string[] {
  if (!mod) return [];
  let charLore: any = Array.isArray(mod.world_info?.charLore) ? mod.world_info.charLore : null;
  if (!charLore && typeof mod.getWorldInfoSettings === 'function') {
    try {
      const settings = mod.getWorldInfoSettings();
      if (Array.isArray(settings?.world_info?.charLore)) charLore = settings.world_info.charLore;
    } catch {
      // ignore probe failure
    }
  }
  if (!Array.isArray(charLore)) return [];
  const entry = charLore.find((item: any) => item?.name === avatarBase);
  return Array.isArray(entry?.extraBooks) ? entry.extraBooks : [];
}

async function addAuxWorldbookToCurrentCharacter(
  character: CurrentSingleCharacter_ACU,
  bookName: string,
): Promise<AuxWorldbookBindResult_ACU> {
  const helper = getTavernHelper() as any;
  if (helper
    && typeof helper.rebindCharWorldbooks === 'function'
    && typeof helper.getCharWorldbookNames === 'function') {
    const isSameCharacter = (): boolean => {
      const current = getCurrentSingleCharacter();
      return !!current && current.avatar === character.avatar && current.name === character.name;
    };
    if (!isSameCharacter()) return 'unavailable';
    try {
      const current = await helper.getCharWorldbookNames('current');
      const additional: string[] = Array.isArray(current?.additional) ? current.additional : [];
      if (current?.primary === bookName || additional.includes(bookName)) return 'already';
      if (!isSameCharacter()) return 'unavailable';
      await helper.rebindCharWorldbooks('current', {
        primary: current?.primary ?? null,
        additional: [...additional, bookName],
      });
      return 'bound';
    } catch (error) {
      logWarn('[FavoriteWorldbooks] 通过 TavernHelper 挂载附加世界书失败。', error);
      return 'unavailable';
    }
  }
  try {
    const mod = await loadHostWorldInfoModule();
    if (!mod) return 'unavailable';
    const avatarBase = character.avatar.replace(/\.[^.]+$/, '');
    if (readHostModuleExtraBooks(mod, avatarBase).includes(bookName)) return 'already';
    if (typeof mod.charUpdateAddAuxWorld !== 'function') return 'unavailable';
    await mod.charUpdateAddAuxWorld(character.avatar, bookName);
    return readHostModuleExtraBooks(mod, avatarBase).includes(bookName) ? 'bound' : 'unavailable';
  } catch (error) {
    logWarn('[FavoriteWorldbooks] 挂载附加世界书失败。', error);
    return 'unavailable';
  }
}

function isAgentRuntimeEntry(entry: Record<string, any>): boolean {
  const comment = String(entry?.comment ?? '').trim();
  return comment.startsWith('TavernDB-ACU-') || isDatabaseGeneratedEntry(entry);
}

function restoreTakeoverBaseline(entry: Record<string, any>): void {
  const comment = String(entry.comment ?? '');
  if (!hasTakeoverMetaBlock(comment)) return;
  const meta = parseTakeoverMetaFromComment(comment, { requireSignature: false });
  entry.comment = stripTakeoverMetaBlock(comment, 'loose');
  if (!meta) return;
  entry.disable = meta.previousEnabled === false;
  const previousType = typeof meta.previousType === 'string' ? meta.previousType.trim().toLowerCase() : '';
  if (entry.constant === true && previousType && previousType !== 'constant') {
    entry.constant = false;
    if (previousType === 'vectorized') entry.vectorized = true;
  }
}

function buildFavoriteWorldbookCopyData(data: Record<string, any>): Record<string, any> {
  const copy: Record<string, any> = deepClone(data || {});
  const entries = copy?.entries && typeof copy.entries === 'object' ? copy.entries : {};
  const filtered: Record<string, any> = {};
  for (const [uid, entry] of Object.entries(entries)) {
    if (!entry || typeof entry !== 'object') continue;
    if (isAgentRuntimeEntry(entry as Record<string, any>)) continue;
    restoreTakeoverBaseline(entry as Record<string, any>);
    filtered[uid] = entry;
  }
  copy.entries = filtered;
  return copy;
}

export async function readFavoriteWorldbookSkillStatus_ACU(bookName: string): Promise<FavoriteWorldbookSkillStatus_ACU> {
  const names = await listWorldbookNamesLive();
  if (!names.includes(bookName)) return { bookName, exists: false, candidateCount: 0, skilledCount: 0 };
  const entries = await getWorldbookEntries(bookName);
  const candidates = (entries || []).filter((entry) => isWorldbookEntrySkillifyCandidate_ACU(entry as any));
  return {
    bookName,
    exists: true,
    candidateCount: candidates.length,
    skilledCount: candidates.filter((entry) => hasUsableSkillMeta((entry as any)?.comment)).length,
  };
}

export async function mountFavoriteWorldbooksToCurrentCharacter_ACU(
  bookNames: string[],
  options: { resolveExisting: (targetName: string, sourceName: string) => Promise<FavoriteExistingCopyDecision_ACU> },
): Promise<FavoriteMountResult_ACU> {
  const character = getCurrentSingleCharacter();
  if (!character) return { ok: false, reason: 'no_character' };
  const results: FavoriteMountItemResult_ACU[] = [];
  for (const sourceName of normalizeFavoriteWorldbookNames(bookNames)) {
    const targetName = buildMountedWorldbookName(character.name, sourceName);
    const item: FavoriteMountItemResult_ACU = { sourceName, targetName, copy: 'failed', binding: 'not_attempted' };
    results.push(item);
    try {
      const existingNames = await listWorldbookNamesLive();
      let decision: FavoriteExistingCopyDecision_ACU | 'create' = 'create';
      if (existingNames.includes(targetName)) decision = await options.resolveExisting(targetName, sourceName);
      if (decision === 'skip') {
        item.copy = 'skipped';
        continue;
      }
      if (decision === 'keep') {
        item.copy = 'kept';
      } else {
        const source = existingNames.includes(sourceName) ? await loadWorldbookFile(sourceName) : null;
        if (!source) {
          item.reason = `找不到常用世界书「${sourceName}」，可能已被删除或改名。`;
          continue;
        }
        await saveWorldbookFile(targetName, buildFavoriteWorldbookCopyData(source));
        if (!(await listWorldbookNamesLive()).includes(targetName)) {
          item.reason = `副本「${targetName}」保存后没有出现在世界书列表里。`;
          continue;
        }
        item.copy = decision === 'overwrite' ? 'overwritten' : 'created';
      }
    } catch (error) {
      item.reason = errorText(error);
      continue;
    }
    try {
      item.binding = await addAuxWorldbookToCurrentCharacter(character, targetName);
    } catch (error) {
      item.binding = 'failed';
      item.reason = errorText(error);
    }
  }
  return { ok: true, characterName: character.name, results };
}

// ─── AI support assistant ───────────────────────────────────────────────────

export function normalizeSupportAssistantSettings_ACU(raw: unknown): SupportAssistantSettings_ACU {
  return normalizeSupportAssistantSettings(raw);
}

function formatClock(timestamp: number): string {
  try {
    const date = new Date(timestamp);
    const pad = (value: number): string => String(value).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  } catch {
    return '--:--:--';
  }
}

export function collectRecentOfflineErrors_ACU(
  resolveErrorHint?: ((entry: any) => SupportErrorHintSummary_ACU | null) | null,
  limit = 6,
): SupportOfflineErrorItem_ACU[] {
  const count = Math.max(0, Math.trunc(Number(limit)));
  if (!Number.isFinite(count) || count <= 0) return [];
  const errors = getRecentLogs(200)
    .filter((entry) => entry.level === 'error')
    .slice(-count)
    .reverse();
  return errors.map((entry) => ({
    timestamp: formatClock(entry.timestamp),
    tag: scrubDiagnosticText(entry.tag || '通用', 40),
    message: scrubDiagnosticText(entry.message, 220),
    hint: resolveErrorHint ? resolveErrorHint(entry) : null,
  }));
}

function buildFeatureFlags(): Record<string, unknown> {
  const s = settings_ACU as any;
  const decisionRecall = normalizeDecisionRecallSettings(s?.decisionRecallSettings);
  const tokenSavings = s?.tokenSavings && typeof s.tokenSavings === 'object' ? s.tokenSavings : {};
  const contentOptimization = s?.contentOptimizationSettings && typeof s.contentOptimizationSettings === 'object'
    ? s.contentOptimizationSettings
    : {};
  return {
    '自动更新': `${s?.autoUpdateEnabled !== false ? '开启' : '关闭'}（频率=${s?.autoUpdateFrequency ?? 1}，上下文=${s?.autoUpdateThreshold ?? 3}，批处理=${s?.updateBatchSize ?? 3}，跳过最新=${s?.skipUpdateFloors ?? 0}，原生工具提交=${s?.useNativeToolCall === true ? '开启' : '关闭'}）`,
    '剧情推进': `${s?.plotSettings?.enabled === true ? '开启' : '关闭'}${isDecisionRecallStandaloneActive(decisionRecall) ? '（当前因纪要召回单独模式而暂停）' : ''}`,
    '纪要召回': decisionRecall.enabled
      ? `开启（引擎=${decisionRecall.engine === 'local' ? '本地算法' : '决策模型'}，模式=${decisionRecall.mode}）`
      : '关闭',
    '交火模式（向量索引）': `${s?.summaryVectorIndexModeDefault === true ? '开启' : '关闭'}${isLocalRecallActive(decisionRecall) ? '（本地召回生效中，自动检索与索引更新已暂停）' : ''}`,
    'Agent 世界书接管': `${s?.agentWorldbookControl?.enabled === true ? `开启（模式=${s?.agentWorldbookControl?.mode || '未知'}）` : '关闭'}`,
    '智能续写页': `${s?.continuationPageEnabled !== false ? '开启' : '关闭'}`,
    '正文替换': `${contentOptimization.enabled === true ? '开启' : '关闭'}`,
    'Token 节省': `${tokenSavings.enabled === true ? `开启（自动纪要压缩=${tokenSavings.autoChronicle === true ? '开启' : '关闭'}）` : '关闭'}`,
  };
}

function resolveSupportPresetTarget(presetName: string): SupportPresetTarget {
  const normalized = String(presetName || '').trim();
  const resolved = resolvePresetConfig(normalized, settings_ACU as any);
  if (normalized && !resolved.resolved) return { found: false, presetName: normalized };
  const api = resolved.apiConfig as any;
  return {
    found: true,
    presetName: normalized ? (resolved.resolvedPresetName || normalized) : '',
    api,
    nonPrefillSupport: resolved.nonPrefillSupport,
    publicServiceMode: resolved.publicServiceMode,
    jsonFormatOutput: resolved.jsonFormatOutput,
    maxConcurrency: api?.maxConcurrency,
  };
}

const supportPresetResolver: SupportPresetResolver = (presetName) => resolveSupportPresetTarget(presetName);

interface ResolvedSupportTargetDetail_ACU extends SupportApiResolution_ACU {
  apiConfig?: Record<string, any>;
  nonPrefillSupport?: boolean;
  publicServiceMode?: boolean;
}

function resolveSupportTargetDetailed(rawSettings: unknown): ResolvedSupportTargetDetail_ACU {
  const settings = normalizeSupportAssistantSettings_ACU(rawSettings);
  if (settings.apiSource === 'custom') {
    const custom = settings.customApiConfig;
    const label = '独立 API';
    if (!custom.url) {
      return { ok: false, label, model: '', error: '请先在 AI 客服中填写独立 API 的端点地址（基础 URL）。' };
    }
    try {
      assertSafeHttpEndpoint(custom.url);
    } catch (error) {
      return { ok: false, label, model: '', error: errorText(error) || '独立 API 端点地址无效，请检查后重试。' };
    }
    if (!custom.model) {
      return { ok: false, label, model: '', error: '请先在 AI 客服中填写或拉取选择独立 API 的模型名。' };
    }
    return {
      ok: true,
      label,
      model: custom.model,
      apiConfig: {
        url: custom.url,
        apiKey: custom.apiKey,
        model: custom.model,
        customApiFormat: custom.customApiFormat,
        sendChannel: custom.sendChannel,
        max_tokens: custom.maxTokens,
        temperature: custom.temperature,
        streamingEnabled: false,
      },
      nonPrefillSupport: false,
      publicServiceMode: false,
    };
  }

  const presetName = settings.apiPresetName;
  const resolved = resolvePresetConfig(presetName, settings_ACU as any);
  if (presetName && !resolved.resolved) {
    return {
      ok: false,
      label: presetName,
      model: '',
      error: `所选 API 预设「${presetName}」已不存在，请在上方重新选择预设或改用独立 API。`,
    };
  }
  const apiConfig = resolved.apiConfig as any;
  const url = String(apiConfig.url || '').trim();
  const model = String(apiConfig.model || '').trim();
  if (!url || !model) {
    return {
      ok: false,
      label: presetName || '当前活动 API',
      model: '',
      error: '当前 API 预设未填写端点地址或模型名，请先到「API」页完善配置，或切换到「单独配置 API」。',
    };
  }
  return {
    ok: true,
    label: presetName || '当前活动 API',
    model,
    apiConfig: { ...apiConfig, streamingEnabled: false },
    nonPrefillSupport: resolved.nonPrefillSupport,
    publicServiceMode: resolved.publicServiceMode,
  };
}

export function resolveSupportApiTarget_ACU(rawSettings: unknown): SupportApiResolution_ACU {
  const resolved = resolveSupportTargetDetailed(rawSettings);
  return resolved.ok
    ? { ok: true, label: resolved.label, model: resolved.model }
    : { ok: false, label: resolved.label, model: resolved.model, error: resolved.error };
}

export async function testSupportApiConnection_ACU(
  rawSettings: unknown,
  signal?: AbortSignal,
): Promise<ApiConnectionTestResult> {
  const target = resolveSupportTargetDetailed(rawSettings);
  if (!target.ok || !target.apiConfig) {
    return { ok: false, elapsedMs: 0, error: target.error || 'AI 客服 API 配置未就绪。' };
  }
  return testApiConnection_ACU(target.apiConfig, {
    nonPrefillSupport: target.nonPrefillSupport === true,
    signal,
  });
}

export async function fetchSupportCustomModels_ACU(
  customConfig: Pick<SupportCustomApiConfig_ACU, 'url' | 'apiKey' | 'customApiFormat' | 'sendChannel'>,
): Promise<FetchModelsResult> {
  return fetchAvailableModels_ACU(
    String(customConfig?.url || '').trim(),
    String(customConfig?.apiKey || '').trim(),
    customConfig?.customApiFormat,
    { force: true, sendChannel: customConfig?.sendChannel === 'direct' ? 'direct' : 'tavern' },
  );
}

function buildDiagnosticsSnapshot(
  options: SupportDiagnosticsOptions_ACU,
  context?: SupportDiagnosticsContext,
): SupportDiagnosticsSnapshot_ACU {
  const s = settings_ACU as any;
  const fallbackResolved = resolvePresetConfig('', s);
  const fallbackApi = fallbackResolved.apiConfig as any;
  const fallbackSupport = resolveSupportTargetDetailed(s?.supportAssistantSettings || s?.supportAssistantConfig);
  const core = buildSupportDiagnosticsCore({
    uiModeLabel: options.uiModeLabel ?? context?.uiModeLabel,
    settings: normalizeSupportAssistantSettings_ACU(context?.settings ?? s?.supportAssistantSettings ?? s?.supportAssistantConfig),
    apiLabel: context?.apiLabel ?? (fallbackSupport.ok ? fallbackSupport.label : (s?.defaultApiPresetName || '当前配置')),
    model: context?.model ?? (fallbackSupport.ok ? fallbackSupport.model : fallbackApi.model),
    endpoint: context?.endpoint ?? fallbackApi.url,
    protocol: context?.protocol ?? fallbackApi.customApiFormat,
    sendChannel: context?.sendChannel ?? fallbackApi.sendChannel,
    streamingEnabled: context?.streamingEnabled ?? fallbackApi.streamingEnabled,
    nonPrefillSupport: context?.nonPrefillSupport ?? (fallbackSupport.nonPrefillSupport ?? fallbackResolved.nonPrefillSupport),
    publicServiceMode: context?.publicServiceMode ?? (fallbackSupport.publicServiceMode ?? fallbackResolved.publicServiceMode),
    featureFlags: buildFeatureFlags(),
    maxLogs: options.maxLogs,
  });
  const recentErrors = collectRecentOfflineErrors_ACU(options.resolveErrorHint, 5);
  let text = core.text;
  if (options.resolveErrorHint) {
    const hints = recentErrors.filter((item) => item.hint);
    if (hints.length > 0) {
      text += '\n\n【近期报错规则研判】\n' + hints.map((item) => `- ${item.hint!.summary}`).join('\n');
    }
  }
  return {
    text,
    errorCount: core.errorCount ?? 0,
    warnCount: core.warnCount ?? 0,
    recentErrors,
  };
}

export function buildSupportDiagnostics_ACU(options: SupportDiagnosticsOptions_ACU = {}): SupportDiagnosticsSnapshot_ACU {
  return buildDiagnosticsSnapshot(options);
}

export async function askSupportAssistant_ACU(
  options: AskSupportAssistantOptions_ACU,
): Promise<AskSupportAssistantResult_ACU> {
  const settings = normalizeSupportAssistantSettings_ACU(options.settings);
  const aiClient = new AiClient({ getSettings: () => settings_ACU as any });
  const completion: AiCompletionPort = {
    async complete(request) {
      const messages = request.messages as ChatCompletionMessage[];
      if (settings.apiSource !== 'custom') {
        return aiClient.complete({
          messages,
          presetName: String(settings.apiPresetName || '').trim(),
          maxTokens: request.maxTokens,
          temperature: request.temperature,
          tools: request.tools,
          toolChoice: request.toolChoice,
          stream: false,
          source: request.source,
          signal: request.signal ?? null,
        }, { nonPrefillSupport: request.nonPrefillSupport, maxRetries: 0 });
      }
      const apiConfig = normalizeApiConfig({
        ...request.api,
        max_tokens: request.maxTokens,
        temperature: request.temperature,
        streamingEnabled: false,
      });
      return aiClient.complete({
        messages,
        apiConfig,
        maxTokens: request.maxTokens,
        temperature: request.temperature,
        tools: request.tools,
        toolChoice: request.toolChoice,
        stream: false,
        source: request.source,
        signal: request.signal ?? null,
      }, { nonPrefillSupport: request.nonPrefillSupport, maxRetries: 0 });
    },
  };
  const diagnostics: SupportDiagnosticsPort = {
    collect(context?: SupportDiagnosticsContext) {
      const snapshot = buildDiagnosticsSnapshot({
        uiModeLabel: options.diagnosticsOptions?.uiModeLabel ?? options.uiModeLabel,
        resolveErrorHint: options.diagnosticsOptions?.resolveErrorHint,
        maxLogs: options.diagnosticsOptions?.maxLogs,
      }, context);
      return { text: snapshot.text, errorCount: snapshot.errorCount, warnCount: snapshot.warnCount };
    },
  };
  const response = await askSupportAssistantCore({
    question: options.question,
    history: options.history as Array<{ role: 'user' | 'assistant'; content: string }>,
    settings,
    uiModeLabel: options.uiModeLabel,
    includeDiagnostics: settings.includeDiagnostics,
    signal: options.signal ?? null,
    onProgress: options.onProgress as any,
  }, {
    completion,
    presetResolver: supportPresetResolver,
    diagnostics,
  });
  return {
    reply: response.reply,
    matchedTopics: response.matchedTopics,
    lookupRounds: response.lookupRounds,
    usedDiagnostics: response.usedDiagnostics,
    apiLabel: response.apiLabel,
    model: response.model,
    ...(response.usage ? { usage: response.usage } : {}),
  };
}
