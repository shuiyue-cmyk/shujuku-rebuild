/**
 * domain/continuation/continuation-domain.ts — Smart Continuation domain service
 * implementing `IContinuationDomain`.
 *
 * - Reads `continuationSettings` from `ISettingsDomain` (API preset resolution,
 *   custom `outlinePrompt` / `agentPrompts`, `stageSize`, `loopTags`,
 *   `minGenerationTokens`, `autoNextStage`, `maxAutomaticStages`, delays, retries).
 * - Isolates sessions & materials by `chatId` and persists/restores state into
 *   `chat[0].extra.udb_v3_continuation` via `IHostGateway`.
 * - Provides real `repairPendingMaterials(sessionId, moduleKeys, signal?)`.
 *
 * Zero global mutable state, zero `any`, zero `replaceAll`.
 */

import { NOOP_LOGGER, SYSTEM_CLOCK, type Clock, type IHostGateway, type Logger } from '../../core/contracts';
import type { EpochGuard } from '../../core/concurrency';
import type { IAiGateway, ISettingsDomain } from '../contracts';
import {
  RESUMABLE_CONTINUATION_STOP_REASONS,
  type ContinuationMaterial,
  type ContinuationSessionState,
  type ContinuationStageSize,
  type IContinuationDomain,
  type StageOutline,
} from '../m5-contracts';
import {
  ContinuationRunner,
  DEFAULT_MAX_RETRIES_PER_TURN,
  DEFAULT_MAX_TURN_LOGS,
  isResumableSession,
  type ContinuationTurnExecutor,
} from './continuation-runner';
import {
  ContinuationHostGenerationBridge,
  executeHostGenerationTurn,
  type ContinuationBridgePendingTurn,
} from './host-generation-bridge';
import {
  ContinuationMaterialStore,
  isContinuationMaterialContentComplete,
  type ContinuationContextRule,
  type ContinuationMaterialSnapshot,
} from './material-store';
import {
  OutlineValidationError,
  planContinuationStageOutline,
  validateStageOutline,
  type RichStageOutline,
  type StageOutlinePacingContext,
  type StageTempo,
} from './outline-planner';
import type { SqlWriteExecutor } from './agent/sql-write-transaction';
import type {
  ContinuationPromptDriftReport,
} from './agent/run-cache-and-drift';
import type { ContinuationWorldbookSnapshot } from './agent/worldbook-snapshot';
import type { ContinuationHandoffLedgerV2 } from './agent/handoff-summarizer';

export const DEFAULT_CONTINUATION_MATERIAL_MODULES = [
  'hooks',
  'infoGap',
  'constraints',
  'storyArc',
  'chronology',
  'webRefs',
  'userRequirements',
] as const;

export const DEFAULT_MAX_CONTINUATION_STAGES = 10;
export const DEFAULT_MAX_CONTINUATION_DURATION_MS = 30 * 60 * 1000;
export const CONTINUATION_CHAT_EXTRA_KEY = 'udb_v3_continuation';
export const CONTINUATION_SETTINGS_SECTION = 'continuationSettings';

export interface ContinuationPromptSegment {
  readonly role: string;
  readonly content: string;
  readonly enabled?: boolean;
  readonly deletable?: boolean;
}

export type ContinuationAgentPresetMode = 'inherit' | 'current' | 'fixed';

export interface ContinuationAgentPresetSetting {
  readonly mode: ContinuationAgentPresetMode;
  readonly presetName: string;
}

export interface ContinuationWebResearchConfig {
  readonly enabled: boolean;
  readonly sources: Readonly<{ moegirl: boolean; wikipediaZh: boolean; wikipediaEn: boolean; baidu: boolean }>;
  readonly searchProvider: string;
  readonly searxngBaseUrl: string;
  readonly maxToolRounds: number;
  readonly maxPages: number;
  readonly pageCharLimit: number;
  readonly blockedDomains: string;
  /** TT channel guard result: true only when the research can actually run in TauriTavern. */
  readonly effectiveEnabled: boolean;
  readonly unsupportedReasons: readonly string[];
}

export interface ContinuationRuntimeConfig {
  readonly apiPresetMode: 'follow_current' | 'fixed' | 'per_agent';
  readonly fixedApiPresetName: string;
  readonly agentApiPresets: Readonly<Record<string, string>>;
  readonly agentApiPresetSettings: Readonly<Record<string, ContinuationAgentPresetSetting>>;
  readonly outlinePrompt: string;
  readonly outlinePromptSegments: readonly ContinuationPromptSegment[];
  readonly agentPrompts: Readonly<Record<string, string>>;
  readonly agentPromptSegments: Readonly<Record<string, readonly ContinuationPromptSegment[]>>;
  readonly stageSize: ContinuationStageSize;
  readonly customTurnMin: number | null;
  readonly customTurnMax: number | null;
  readonly storyArcVolumePlan: string;
  readonly customStoryArcVolumeCount: number | null;
  readonly outlinePreview: boolean;
  readonly loopTags: string;
  readonly minGenerationTokens: number;
  readonly autoNextStage: boolean;
  readonly maxAutomaticStages: number;
  readonly loopDelaySeconds: number;
  readonly retryDelaySeconds: number;
  readonly generationRetryLimit: number;
  readonly internalAiRetryLimit: number;
  readonly totalDurationMinutes: number;
  readonly maxConsecutivePressureTurns: number;
  readonly storyWindowFloors: number;
  readonly storyTailFloors: number;
  readonly agentHistoryTokenBudget: number;
  readonly agentReadTokenBudget: number | string;
  readonly agentReadFallbackTokens: number;
  readonly finalReview: Readonly<{ enabled: boolean; readTokenBudget: number | string; maxExtraReads: number }>;
  readonly workflow: Readonly<{ autoFixEnabled: boolean; autoFixMaxAttempts: number; reviseLimit: number; repairMaxExtraReads: number }>;
  readonly webResearch: ContinuationWebResearchConfig;
  readonly contextExtractRules: readonly ContinuationContextRule[];
  readonly contextExcludeRules: readonly ContinuationContextRule[];
  readonly agentRunBudget: Readonly<{
    maxIterations: number; maxDelegations: number; maxSameAgent: number;
    maxConcurrent: number; maxReads: number; maxExtraReads: number;
  }>;
  readonly promptCacheEnabled: boolean;
  /** Multi-turn autonomous agent mode (Wave 8B); default false = linear instruction mode. */
  readonly agenticMode: boolean;
}

/** TT web-research channel guard: only SearXNG (with an instance URL) can run in TauriTavern. */
export function getContinuationWebResearchUnsupportedReasons(web: {
  readonly enabled: boolean;
  readonly sources: Readonly<{ baidu: boolean }>;
  readonly searchProvider: string;
  readonly searxngBaseUrl: string;
}): readonly string[] {
  if (!web.enabled) return [];
  const reasons: string[] = [];
  if (web.sources.baidu) reasons.push('百度百科在 TT 不可用（无直连通道），请关闭该来源。');
  if (web.searchProvider !== 'searxng') {
    reasons.push(`搜索引擎 ${web.searchProvider} 在 TT 无法出网：TT 仅支持 SearXNG，请切换为 SearXNG 或关闭网页检索。`);
  } else if (!web.searxngBaseUrl.trim()) {
    reasons.push('SearXNG 实例地址为空，网页检索无法运行。');
  }
  return reasons;
}

export interface ContinuationDomainOptions {
  readonly aiGateway: IAiGateway;
  readonly settings?: ISettingsDomain;
  readonly host?: IHostGateway;
  readonly epochGuard?: EpochGuard;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly maxRetriesPerTurn?: number;
  readonly maxTurnLogs?: number;
  readonly defaultMaxStages?: number;
  readonly defaultMaxDurationMs?: number;
  /** Host-injected web search used only when the TT guard passes (SearXNG). */
  readonly webResearchProvider?: (query: string) => Promise<string>;
  /** Force multi-turn agentic mode regardless of settings (default: settings `agenticMode`). */
  readonly agenticMode?: boolean;
  /** Optional SQL executor handed to agent write transactions at commit. */
  readonly sqlWriteExecutor?: SqlWriteExecutor;
}

interface PersistedContinuationPayload {
  readonly version: 1;
  readonly sessions: readonly ContinuationSessionState[];
  readonly materials: readonly ContinuationMaterial[];
  readonly savedAt: number;
  readonly originInstructions?: Readonly<Record<string, string>>;
  readonly sessionRevisions?: Readonly<Record<string, number>>;
}

export interface StartOrResumeContinuationOptions {
  readonly onStateChange?: (state: ContinuationSessionState) => void;
}

export interface ApproveOutlineOptions {
  readonly outline?: StageOutline;
  readonly baseRevision?: number;
  readonly expectedStageIndex?: number;
}

export interface SubmitUserInstructionResult {
  readonly action: 'planned' | 'continued';
  readonly session: ContinuationSessionState;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readStringMap(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === 'string' && val.trim()) {
      out[key] = val.trim();
    }
  }
  return out;
}

function readNumber(raw: unknown, fallback: number, min = 0): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, num);
}

function readOptionalNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

/** Parses UI prompt segments (`{role, content, enabled?, deletable?}[]`) tolerantly. */
export function readContinuationPromptSegments(raw: unknown): ContinuationPromptSegment[] {
  if (typeof raw === 'string') {
    return raw.trim() ? [{ role: 'system', content: raw }] : [];
  }
  if (!Array.isArray(raw)) return [];
  const out: ContinuationPromptSegment[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item['content'] !== 'string') continue;
    out.push({
      role: typeof item['role'] === 'string' && item['role'].trim() ? item['role'].trim() : 'system',
      content: item['content'],
      ...(item['enabled'] === false ? { enabled: false } : {}),
      ...(item['deletable'] === false ? { deletable: false } : {}),
    });
  }
  return out;
}

export function continuationPromptSegmentsToText(segments: readonly ContinuationPromptSegment[]): string {
  return segments
    .filter((segment) => segment.enabled !== false && segment.content.trim().length > 0)
    .map((segment) => segment.content.trim())
    .join('\n\n');
}

function readPromptText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return continuationPromptSegmentsToText(readContinuationPromptSegments(raw));
  if (isRecord(raw) && typeof raw['content'] === 'string') return raw['content'];
  return '';
}

function readPromptMap(raw: unknown): {
  prompts: Record<string, string>;
  segments: Record<string, readonly ContinuationPromptSegment[]>;
} {
  const prompts: Record<string, string> = {};
  const segments: Record<string, readonly ContinuationPromptSegment[]> = {};
  if (!isRecord(raw)) return { prompts, segments };
  for (const [key, val] of Object.entries(raw)) {
    const segs = readContinuationPromptSegments(val);
    segments[key] = segs;
    const text = segs.length > 0 ? continuationPromptSegmentsToText(segs) : readPromptText(val);
    if (text.trim()) prompts[key] = text;
  }
  return { prompts, segments };
}

function readAgentPresetSettings(raw: unknown): {
  presets: Record<string, string>;
  settings: Record<string, ContinuationAgentPresetSetting>;
} {
  const presets: Record<string, string> = {};
  const settings: Record<string, ContinuationAgentPresetSetting> = {};
  if (!isRecord(raw)) return { presets, settings };
  for (const [key, val] of Object.entries(raw)) {
    let mode: ContinuationAgentPresetMode = 'inherit';
    let presetName = '';
    if (typeof val === 'string') {
      mode = 'fixed';
      presetName = val.trim();
    } else if (isRecord(val)) {
      const rawMode = val['mode'];
      mode = rawMode === 'fixed' || rawMode === 'current' ? rawMode : 'inherit';
      const nameRaw = val['presetName'] ?? val['presetId'] ?? val['name'];
      presetName = typeof nameRaw === 'string' ? nameRaw.trim() : '';
      if (mode === 'inherit' && presetName) mode = 'fixed';
    } else {
      continue;
    }
    settings[key] = { mode, presetName };
    if (mode === 'fixed' && presetName) presets[key] = presetName;
  }
  return { presets, settings };
}

function readContextRules(raw: unknown): ContinuationContextRule[] {
  if (!Array.isArray(raw)) return [];
  const out: ContinuationContextRule[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const start = typeof item['start'] === 'string' ? item['start'] : '';
    const end = typeof item['end'] === 'string' ? item['end'] : '';
    if (start.trim()) out.push({ start, end });
  }
  return out;
}

function readTokenBudget(raw: unknown, fallback: number): number | string {
  if (typeof raw === 'string' && /^\d+(?:\.\d+)?%$/.test(raw.trim())) return raw.trim();
  return Math.floor(readNumber(raw, fallback, 0));
}

function readContinuationConfig(settings?: ISettingsDomain): ContinuationRuntimeConfig {
  const raw = settings?.getActiveProfile().sections[CONTINUATION_SETTINGS_SECTION];
  const src = isRecord(raw) ? raw : {};

  const modeRaw = src['apiPresetMode'];
  const apiPresetMode: ContinuationRuntimeConfig['apiPresetMode'] =
    modeRaw === 'fixed'
      ? 'fixed'
      : modeRaw === 'per_agent'
        ? 'per_agent'
        : 'follow_current'; // UI writes 'current'; legacy domain wrote 'follow_current'

  const sizeRaw = src['stageSize'];
  const stageSize: ContinuationStageSize =
    sizeRaw === 'short' || sizeRaw === 'long' || sizeRaw === 'custom' ? sizeRaw : 'standard';

  const outlineSegments = readContinuationPromptSegments(src['outlinePrompt']);
  const outlinePrompt = outlinePromptText(src['outlinePrompt'], outlineSegments);
  const agentPromptMap = readPromptMap(src['agentPrompts']);
  const presetSettings = readAgentPresetSettings(src['agentApiPresets']);

  const finalReviewSrc = isRecord(src['finalReview']) ? src['finalReview'] : {};
  const workflowSrc = isRecord(src['workflow']) ? src['workflow'] : {};
  const webSrc = isRecord(src['webResearch']) ? src['webResearch'] : {};
  const webSourcesSrc = isRecord(webSrc['sources']) ? webSrc['sources'] : {};
  const budgetSrc = isRecord(src['agentRunBudget']) ? src['agentRunBudget'] : {};

  const webBase = {
    enabled: webSrc['enabled'] === true,
    sources: {
      // #20 (`d681465c`) defaults: moegirl/zhwiki on; enwiki/baidu off.
      moegirl: webSourcesSrc['moegirl'] !== false,
      wikipediaZh: webSourcesSrc['wikipediaZh'] !== false,
      wikipediaEn: webSourcesSrc['wikipediaEn'] === true,
      baidu: webSourcesSrc['baidu'] === true,
    },
    searchProvider: typeof webSrc['searchProvider'] === 'string' && webSrc['searchProvider'].trim()
      ? webSrc['searchProvider'].trim()
      : 'searxng',
    searxngBaseUrl: typeof webSrc['searxngBaseUrl'] === 'string' ? webSrc['searxngBaseUrl'].trim() : '',
  };
  const unsupportedReasons = getContinuationWebResearchUnsupportedReasons(webBase);

  return {
    apiPresetMode,
    fixedApiPresetName: typeof src['fixedApiPresetName'] === 'string' ? src['fixedApiPresetName'].trim() : '',
    agentApiPresets: presetSettings.presets,
    agentApiPresetSettings: presetSettings.settings,
    outlinePrompt,
    outlinePromptSegments: outlineSegments,
    agentPrompts: agentPromptMap.prompts,
    agentPromptSegments: agentPromptMap.segments,
    stageSize,
    customTurnMin: readOptionalNumber(src['customTurnMin']),
    customTurnMax: readOptionalNumber(src['customTurnMax']),
    storyArcVolumePlan: typeof src['storyArcVolumePlan'] === 'string' && src['storyArcVolumePlan'].trim()
      ? src['storyArcVolumePlan'].trim()
      : 'standard',
    customStoryArcVolumeCount: readOptionalNumber(src['customStoryArcVolumeCount']),
    // #20 (`d681465c`) defaults restored: no outline preview gate, auto next
    // stage on, 6 automatic stages, 3 generation retries, 1000-token floor,
    // unlimited total duration.
    outlinePreview: src['outlinePreview'] === true,
    loopTags: typeof src['loopTags'] === 'string' ? src['loopTags'].trim() : '',
    minGenerationTokens: Math.floor(readNumber(src['minGenerationTokens'], 1000, 0)),
    autoNextStage: src['autoNextStage'] !== false,
    maxAutomaticStages: Math.floor(readNumber(src['maxAutomaticStages'], 6, 0)),
    loopDelaySeconds: readNumber(src['loopDelaySeconds'], 5, 0),
    retryDelaySeconds: readNumber(src['retryDelaySeconds'], 3, 0),
    generationRetryLimit: Math.floor(readNumber(src['generationRetryLimit'], 3, 0)),
    internalAiRetryLimit: Math.floor(readNumber(src['internalAiRetryLimit'], 3, 0)),
    totalDurationMinutes: readNumber(src['totalDurationMinutes'], 0, 0),
    maxConsecutivePressureTurns: Math.floor(readNumber(src['maxConsecutivePressureTurns'], 0, 0)),
    storyWindowFloors: Math.floor(readNumber(src['storyWindowFloors'], 0, 0)),
    storyTailFloors: Math.floor(readNumber(src['storyTailFloors'], 0, 0)),
    agentHistoryTokenBudget: Math.floor(readNumber(src['agentHistoryTokenBudget'], 0, 0)),
    agentReadTokenBudget: readTokenBudget(src['agentReadTokenBudget'], 0),
    agentReadFallbackTokens: Math.floor(readNumber(src['agentReadFallbackTokens'], 0, 0)),
    finalReview: {
      enabled: finalReviewSrc['enabled'] === true,
      readTokenBudget: readTokenBudget(finalReviewSrc['readTokenBudget'], 0),
      maxExtraReads: Math.floor(readNumber(finalReviewSrc['maxExtraReads'], 0, 0)),
    },
    workflow: {
      autoFixEnabled: workflowSrc['autoFixEnabled'] !== false,
      autoFixMaxAttempts: Math.floor(readNumber(workflowSrc['autoFixMaxAttempts'], 2, 0)),
      reviseLimit: Math.floor(readNumber(workflowSrc['reviseLimit'], 2, 0)),
      repairMaxExtraReads: Math.floor(readNumber(workflowSrc['repairMaxExtraReads'], 0, 0)),
    },
    webResearch: {
      ...webBase,
      maxToolRounds: Math.floor(readNumber(webSrc['maxToolRounds'], 8, 0)),
      maxPages: Math.floor(readNumber(webSrc['maxPages'], 8, 0)),
      pageCharLimit: Math.floor(readNumber(webSrc['pageCharLimit'], 4000, 0)),
      blockedDomains: typeof webSrc['blockedDomains'] === 'string' ? webSrc['blockedDomains'] : '',
      effectiveEnabled: webBase.enabled && unsupportedReasons.length === 0,
      unsupportedReasons,
    },
    contextExtractRules: readContextRules(src['contextExtractRules']),
    contextExcludeRules: readContextRules(src['contextExcludeRules']),
    agentRunBudget: {
      maxIterations: Math.floor(readNumber(budgetSrc['maxIterations'], 0, 0)),
      maxDelegations: Math.floor(readNumber(budgetSrc['maxDelegations'], 0, 0)),
      maxSameAgent: Math.floor(readNumber(budgetSrc['maxSameAgent'], 0, 0)),
      maxConcurrent: Math.floor(readNumber(budgetSrc['maxConcurrent'], 0, 0)),
      maxReads: Math.floor(readNumber(budgetSrc['maxReads'], 0, 0)),
      maxExtraReads: Math.floor(readNumber(budgetSrc['maxExtraReads'], 0, 0)),
    },
    promptCacheEnabled: src['promptCacheEnabled'] !== false,
    agenticMode: src['agenticMode'] === true,
  };
}

function outlinePromptText(raw: unknown, segments: readonly ContinuationPromptSegment[]): string {
  if (segments.length > 0) return continuationPromptSegmentsToText(segments);
  return typeof raw === 'string' ? raw : '';
}

function cloneOutline(outline: StageOutline): StageOutline {
  return {
    stageIndex: outline.stageIndex,
    title: outline.title,
    goal: outline.goal,
    beats: outline.beats.slice(),
    targetTurns: outline.targetTurns,
    status: outline.status,
  };
}

const VALID_TASK_STATUSES: ReadonlySet<string> = new Set([
  'drafting', 'awaiting_outline_review', 'paused', 'running',
  'stopping_after_inflight', 'completed', 'abandoned', 'failed',
]);
const VALID_STAGE_STATUSES: ReadonlySet<string> = new Set([
  'planning', 'awaiting_review', 'running', 'completed', 'abandoned', 'failed',
]);

function sanitizeOutline(raw: unknown): StageOutline | null {
  if (!isRecord(raw) || typeof raw['title'] !== 'string') return null;
  const beats = Array.isArray(raw['beats'])
    ? raw['beats'].filter((beat): beat is string => typeof beat === 'string' && beat.trim().length > 0)
    : [];
  const stageIndex = typeof raw['stageIndex'] === 'number' && Number.isInteger(raw['stageIndex']) && raw['stageIndex'] >= 0
    ? raw['stageIndex']
    : 0;
  const targetTurnsRaw = Number(raw['targetTurns']);
  const targetTurns = Number.isFinite(targetTurnsRaw) && targetTurnsRaw >= 1
    ? Math.trunc(targetTurnsRaw)
    : Math.max(1, beats.length);
  return {
    stageIndex,
    title: raw['title'],
    goal: typeof raw['goal'] === 'string' ? raw['goal'] : '',
    beats,
    targetTurns,
    status: typeof raw['status'] === 'string' && VALID_STAGE_STATUSES.has(raw['status'])
      ? (raw['status'] as StageOutline['status'])
      : 'awaiting_review',
  };
}

function sanitizeSessionState(raw: unknown, targetChatId: string | null): ContinuationSessionState | null {
  if (!isRecord(raw) || typeof raw['sessionId'] !== 'string' || !raw['sessionId'].trim()) return null;
  const outlines = Array.isArray(raw['outlines'])
    ? raw['outlines'].map(sanitizeOutline).filter((o): o is StageOutline => o !== null)
    : [];
  const turnLogs = Array.isArray(raw['turnLogs'])
    ? raw['turnLogs'].filter(isRecord).map((entry) => ({
        turnIndex: Math.trunc(readNumber(entry['turnIndex'], 0, 0)),
        stageIndex: Math.trunc(readNumber(entry['stageIndex'], 0, 0)),
        instruction: typeof entry['instruction'] === 'string' ? entry['instruction'] : '',
        ...(typeof entry['generatedSummary'] === 'string' ? { generatedSummary: entry['generatedSummary'] } : {}),
        timestamp: readNumber(entry['timestamp'], 0, 0),
      }))
    : [];
  const num = (value: unknown, fallback: number): number => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  return {
    sessionId: raw['sessionId'],
    chatId: targetChatId,
    status: typeof raw['status'] === 'string' && VALID_TASK_STATUSES.has(raw['status'])
      ? (raw['status'] as ContinuationSessionState['status'])
      : 'paused',
    ...(typeof raw['stopReason'] === 'string'
      ? { stopReason: raw['stopReason'] as ContinuationSessionState['stopReason'] }
      : {}),
    currentStageIndex: Math.max(0, Math.trunc(num(raw['currentStageIndex'], 0))),
    currentTurnInStage: Math.max(0, Math.trunc(num(raw['currentTurnInStage'], 0))),
    totalTurnsCompleted: Math.max(0, Math.trunc(num(raw['totalTurnsCompleted'], turnLogs.length))),
    maxStages: Math.max(0, Math.trunc(num(raw['maxStages'], DEFAULT_MAX_CONTINUATION_STAGES))),
    maxDurationMs: Math.max(0, Math.trunc(num(raw['maxDurationMs'], DEFAULT_MAX_CONTINUATION_DURATION_MS))),
    startedAt: typeof raw['startedAt'] === 'number' && Number.isFinite(raw['startedAt']) ? raw['startedAt'] : null,
    outlines,
    turnLogs,
    ...(typeof raw['lastError'] === 'string' ? { lastError: raw['lastError'] } : {}),
  };
}

function cloneSession(session: ContinuationSessionState): ContinuationSessionState {
  const cloned: ContinuationSessionState = {
    sessionId: session.sessionId,
    chatId: session.chatId,
    status: session.status,
    ...(session.stopReason !== undefined ? { stopReason: session.stopReason } : {}),
    currentStageIndex: session.currentStageIndex,
    currentTurnInStage: session.currentTurnInStage,
    totalTurnsCompleted: session.totalTurnsCompleted,
    maxStages: session.maxStages,
    maxDurationMs: session.maxDurationMs,
    startedAt: session.startedAt,
    outlines: session.outlines.map(cloneOutline),
    turnLogs: session.turnLogs.map((entry) => ({
      turnIndex: entry.turnIndex,
      stageIndex: entry.stageIndex,
      instruction: entry.instruction,
      ...(entry.generatedSummary !== undefined ? { generatedSummary: entry.generatedSummary } : {}),
      timestamp: entry.timestamp,
    })),
    ...(session.lastError !== undefined ? { lastError: session.lastError } : {}),
  };
  return cloned;
}

export class ContinuationDomainService implements IContinuationDomain {
  private readonly aiGateway: IAiGateway;
  private readonly settings: ISettingsDomain | undefined;
  private readonly host: IHostGateway | undefined;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly defaultMaxStages: number;
  private readonly defaultMaxDurationMs: number;
  private readonly materialStore = new ContinuationMaterialStore();
  private readonly runner: ContinuationRunner;
  private readonly sessions = new Map<string, ContinuationSessionState>();
  private readonly sessionRevisions = new Map<string, number>();
  private readonly originInstructions = new Map<string, string>();
  private readonly activeRunPromises = new Map<string, Promise<ContinuationSessionState>>();
  private readonly stateListeners = new Set<(state: ContinuationSessionState) => void>();
  private readonly materialListeners = new Set<(chatId: string | null) => void>();
  private readonly configuredMaxRetriesPerTurn: number | undefined;
  private readonly explicitDefaultDurationMs: number | undefined;
  private readonly configuredAgenticMode: boolean | undefined;
  private attachedBridge: ContinuationHostGenerationBridge | undefined;
  private hostTurnSeq = 0;
  private persistQueue: Promise<boolean> = Promise.resolve(true);
  private sessionSeq = 0;
  private clearGeneration = 0;

  /** Subscribes to live session state changes (running/paused/turn progress) for UI refresh. */
  subscribeStateChanges(listener: (state: ContinuationSessionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  subscribeMaterialChanges(listener: (chatId: string | null) => void): () => void {
    this.materialListeners.add(listener);
    return () => {
      this.materialListeners.delete(listener);
    };
  }

  private notifyStateChange(session: ContinuationSessionState): void {
    const cloned = cloneSession(session);
    for (const listener of Array.from(this.stateListeners)) {
      try {
        listener(cloned);
      } catch {
        // Listener faults must not break domain mutations.
      }
    }
  }

  private notifyMaterialChange(chatId: string | null): void {
    for (const listener of Array.from(this.materialListeners)) {
      try {
        listener(chatId);
      } catch {
        // Listener faults must not break domain mutations.
      }
    }
  }

  getSessionRevision(sessionId: string): number {
    return this.sessionRevisions.get(sessionId) ?? 0;
  }

  private bumpSessionRevision(sessionId: string): void {
    this.sessionRevisions.set(sessionId, (this.sessionRevisions.get(sessionId) ?? 0) + 1);
  }

  /** Serialized, queued host persistence; every mutation schedules a flush. */
  schedulePersist(chatId?: string | null): Promise<boolean> {
    const run = this.persistQueue
      .then(() => this.persistToHost(chatId))
      .catch((error: unknown) => {
        this.logger.warn('[continuation] scheduled persist failed:', error);
        return false;
      });
    this.persistQueue = run.then(() => true, () => true);
    return run;
  }

  flushPersist(): Promise<boolean> {
    return this.persistQueue;
  }

  /** Attaches the single host-generation bridge (also passable to HostEventRouter by bootstrap). */
  attachHostGenerationBridge(bridge: ContinuationHostGenerationBridge): void {
    this.attachedBridge = bridge;
  }

  getHostGenerationBridge(): ContinuationHostGenerationBridge | undefined {
    return this.attachedBridge;
  }

  /**
   * Creates (and attaches) the canonical host-generation bridge for this
   * domain. Bootstrap should pass the returned bridge to HostEventRouter so
   * there is exactly one generation-event consumer.
   */
  createHostGenerationBridge(options?: {
    readonly estimateTokens?: (text: string) => Promise<number> | number;
    readonly onAutoContinue?: (turn: ContinuationBridgePendingTurn) => Promise<void> | void;
  }): ContinuationHostGenerationBridge {
    const bridge = new ContinuationHostGenerationBridge({
      ...(this.host ? { host: this.host } : {}),
      ...(options?.estimateTokens ? { estimateTokens: options.estimateTokens } : {}),
      onTurnConfirmed: (turn) => {
        const session = this.sessions.get(turn.sessionId);
        void this.schedulePersist(session?.chatId ?? turn.chatId);
      },
      ...(options?.onAutoContinue ? { onAutoContinue: options.onAutoContinue } : {}),
    });
    this.attachedBridge = bridge;
    return bridge;
  }

  constructor(options: ContinuationDomainOptions) {
    this.aiGateway = options.aiGateway;
    this.settings = options.settings;
    this.host = options.host;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.defaultMaxStages = Math.max(
      1,
      Math.floor(options.defaultMaxStages ?? DEFAULT_MAX_CONTINUATION_STAGES),
    );
    this.defaultMaxDurationMs = Math.max(
      0,
      Math.floor(options.defaultMaxDurationMs ?? DEFAULT_MAX_CONTINUATION_DURATION_MS),
    );
    this.configuredMaxRetriesPerTurn = options.maxRetriesPerTurn !== undefined
      ? Math.max(0, Math.floor(options.maxRetriesPerTurn))
      : undefined;
    this.explicitDefaultDurationMs = options.defaultMaxDurationMs !== undefined
      ? Math.max(0, Math.floor(options.defaultMaxDurationMs))
      : undefined;
    this.configuredAgenticMode = options.agenticMode;

    this.runner = new ContinuationRunner({
      aiGateway: this.aiGateway,
      materialStore: this.materialStore,
      ...(options.epochGuard !== undefined ? { epochGuard: options.epochGuard } : {}),
      ...(options.host ? { host: options.host } : {}),
      clock: this.clock,
      logger: this.logger,
      maxRetriesPerTurn: options.maxRetriesPerTurn ?? DEFAULT_MAX_RETRIES_PER_TURN,
      maxTurnLogs: options.maxTurnLogs ?? DEFAULT_MAX_TURN_LOGS,
      ...(options.webResearchProvider ? { webResearchProvider: options.webResearchProvider } : {}),
      ...(this.configuredAgenticMode !== undefined ? { agenticMode: this.configuredAgenticMode } : {}),
      ...(options.sqlWriteExecutor ? { sqlWriteExecutor: options.sqlWriteExecutor } : {}),
    });
  }

  getRuntimeConfig(): ContinuationRuntimeConfig {
    return readContinuationConfig(this.settings);
  }

  resolveAgentPresetId(agentKey = 'outline'): string | undefined {
    const cfg = this.getRuntimeConfig();
    const perAgent = cfg.agentApiPresetSettings[agentKey];
    if (perAgent?.mode === 'fixed' && perAgent.presetName) {
      return perAgent.presetName;
    }
    if (cfg.apiPresetMode === 'per_agent' && cfg.agentApiPresets[agentKey]) {
      return cfg.agentApiPresets[agentKey];
    }
    if (cfg.apiPresetMode === 'fixed' && cfg.fixedApiPresetName) {
      return cfg.fixedApiPresetName;
    }
    if (perAgent?.mode === 'current' || cfg.apiPresetMode === 'follow_current') {
      const featurePresetId = this.settings?.getActiveProfile().featurePresetIds.continuation?.trim();
      if (featurePresetId) return featurePresetId;
      return undefined;
    }
    const featurePresetId = this.settings?.getActiveProfile().featurePresetIds.continuation?.trim();
    if (featurePresetId) return featurePresetId;
    return undefined;
  }

  private getCurrentChatScope(explicitChatId?: string | null): string | null {
    if (explicitChatId !== undefined) {
      return explicitChatId?.trim() || null;
    }
    return this.host?.getChatId()?.trim() || null;
  }

  getMaterialStore(): ContinuationMaterialStore {
    return this.materialStore;
  }

  /** Structured V2 handoff ledger for a session (Wave 8B runner-carried state). */
  getHandoffLedger(sessionId: string): ContinuationHandoffLedgerV2 | null {
    return this.runner.getHandoffLedger(sessionId);
  }

  /** Last read-only worldbook snapshot captured for a session run. */
  getLastWorldbookSnapshot(sessionId: string): ContinuationWorldbookSnapshot | undefined {
    return this.runner.getLastWorldbookSnapshot(sessionId);
  }

  /** Last prompt prefix-drift report for a session (prompt-cache diagnostics). */
  getPromptDriftReport(sessionId: string): ContinuationPromptDriftReport | undefined {
    return this.runner.getLastPromptDriftReport(sessionId);
  }

  /** Iteration run-cache state for `(chatId, sessionId)` when prompt cache ran. */
  getRunCacheState(sessionId: string, chatId?: string | null): ReturnType<ContinuationRunner['getCachedRunState']> {
    const scope = chatId !== undefined ? (chatId?.trim() || '__default__') : undefined;
    const session = this.sessions.get(sessionId);
    const resolvedChat = scope ?? session?.chatId ?? '__default__';
    return this.runner.getCachedRunState(resolvedChat, sessionId);
  }

  getSession(sessionId: string): ContinuationSessionState | null {
    const session = this.sessions.get(sessionId);
    return session ? cloneSession(session) : null;
  }

  listSessions(chatId?: string | null): readonly ContinuationSessionState[] {
    const filterChat = chatId === undefined ? undefined : (chatId?.trim() || null);
    const result: ContinuationSessionState[] = [];
    for (const session of this.sessions.values()) {
      if (filterChat !== undefined && session.chatId !== filterChat) continue;
      result.push(cloneSession(session));
    }
    return result;
  }

  createSession(options: {
    chatId?: string | null;
    maxStages?: number;
    maxDurationMs?: number;
    seedOutlines?: readonly StageOutline[];
    originInstruction?: string;
  }): ContinuationSessionState {
    this.sessionSeq += 1;
    const resolvedChatId = this.getCurrentChatScope(options.chatId);
    const sessionId = `cont_${this.clock.now().toString(36)}_${this.sessionSeq}`;
    const seedOutlines = options.seedOutlines ? options.seedOutlines.map(cloneOutline) : [];
    const cfg = this.getRuntimeConfig();

    // Total stage cap comes from the story-arc volume plan, NOT from the
    // per-run automatic-stage cap (which only pauses for confirmation).
    const volumeCount = cfg.storyArcVolumePlan === 'custom' ? cfg.customStoryArcVolumeCount : null;
    const defaultTotalStages = volumeCount !== null && volumeCount >= 1
      ? Math.floor(volumeCount)
      : this.defaultMaxStages;
    // #20: totalDurationMinutes 0 = unlimited unless the host explicitly
    // configured a constructor-level duration default.
    const defaultDurationMs = cfg.totalDurationMinutes > 0
      ? Math.floor(cfg.totalDurationMinutes * 60_000)
      : (this.explicitDefaultDurationMs ?? 0);

    const session: ContinuationSessionState = {
      sessionId,
      chatId: resolvedChatId,
      status: seedOutlines.length > 0 ? 'awaiting_outline_review' : 'drafting',
      currentStageIndex: 0,
      currentTurnInStage: 0,
      totalTurnsCompleted: 0,
      maxStages: options.maxStages ?? defaultTotalStages,
      maxDurationMs: options.maxDurationMs ?? defaultDurationMs,
      startedAt: null,
      outlines: seedOutlines,
      turnLogs: [],
    };

    this.sessions.set(sessionId, session);
    this.sessionRevisions.set(sessionId, 1);
    if (options.originInstruction?.trim()) {
      this.originInstructions.set(sessionId, options.originInstruction.trim());
    }
    void this.schedulePersist(resolvedChatId);
    this.notifyStateChange(session);
    return cloneSession(session);
  }

  getOriginInstruction(sessionId: string): string {
    return this.originInstructions.get(sessionId) ?? '';
  }

  upsertMaterial(material: ContinuationMaterial, chatId?: string | null): void {
    const resolvedChat = chatId !== undefined ? chatId : this.getCurrentChatScope();
    this.materialStore.upsert(material, resolvedChat);
    void this.schedulePersist(resolvedChat);
    this.notifyMaterialChange(resolvedChat);
  }

  listMaterials(moduleKey?: string, chatId?: string | null): readonly ContinuationMaterial[] {
    const resolvedChat = chatId !== undefined ? chatId : this.getCurrentChatScope();
    return this.materialStore.list(moduleKey, resolvedChat);
  }

  /**
   * Always-populated materials snapshot for UI tabs: `materialCompletion`
   * and `pendingFixes` are present (possibly empty/pending) by construction.
   */
  getMaterialSnapshot(
    requiredModules: readonly string[] = [...DEFAULT_CONTINUATION_MATERIAL_MODULES],
    chatId?: string | null,
  ): ContinuationMaterialSnapshot {
    const resolvedChat = chatId !== undefined ? chatId : this.getCurrentChatScope();
    return this.materialStore.buildSnapshot(requiredModules, resolvedChat);
  }

  /**
   * Persists sessions & materials for `chatId` into `chat[0].extra.udb_v3_continuation`
   * so refreshing or switching chats keeps data intact and isolated.
   */
  async persistToHost(chatId?: string | null): Promise<boolean> {
    if (!this.host) return false;
    const chat = this.host.getChat();
    if (!Array.isArray(chat) || chat.length === 0) return false;

    const targetChatId = this.getCurrentChatScope(chatId);
    const hostChatId = this.host.getChatId()?.trim() || null;
    if (targetChatId !== null && hostChatId !== null && targetChatId !== hostChatId) {
      this.logger.warn(
        `[continuation] persist skipped: target chat "${targetChatId}" != host chat "${hostChatId}"`,
      );
      return false;
    }
    const scopedSessions = this.listSessions(targetChatId);
    const scopedMaterials = this.materialStore.exportSnapshot(targetChatId);

    const originInstructions: Record<string, string> = {};
    const sessionRevisions: Record<string, number> = {};
    for (const session of scopedSessions) {
      const origin = this.originInstructions.get(session.sessionId);
      if (origin) originInstructions[session.sessionId] = origin;
      sessionRevisions[session.sessionId] = this.sessionRevisions.get(session.sessionId) ?? 1;
    }

    const payload: PersistedContinuationPayload = {
      version: 1,
      sessions: scopedSessions,
      materials: scopedMaterials,
      savedAt: this.clock.now(),
      originInstructions,
      sessionRevisions,
    };

    const firstMsg = chat[0]!;
    const existingExtra = isRecord(firstMsg.extra) ? { ...firstMsg.extra } : {};
    existingExtra[CONTINUATION_CHAT_EXTRA_KEY] = payload;
    const updatedMessages = chat.slice();
    updatedMessages[0] = { ...firstMsg, extra: existingExtra };

    const ok = await this.host.setChatMessages(updatedMessages);
    if (ok) {
      await this.host.saveChat();
    }
    return ok;
  }

  /**
   * Loads persisted continuation sessions & materials from `chat[0].extra.udb_v3_continuation`
   * for the active chat, isolating them from other chats.
   */
  loadFromHost(chatId?: string | null): { readonly sessionsLoaded: number; readonly materialsLoaded: number } {
    if (!this.host) {
      return { sessionsLoaded: 0, materialsLoaded: 0 };
    }
    const chat = this.host.getChat();
    if (!Array.isArray(chat) || chat.length === 0) {
      return { sessionsLoaded: 0, materialsLoaded: 0 };
    }
    const extra = chat[0]?.extra;
    const raw = isRecord(extra) ? extra[CONTINUATION_CHAT_EXTRA_KEY] : undefined;
    if (!isRecord(raw)) {
      return { sessionsLoaded: 0, materialsLoaded: 0 };
    }
    // Version compatibility: accept v1 payloads (and legacy payloads that
    // carry sessions/materials without an explicit version).
    const version = raw['version'];
    if (version !== 1 && version !== undefined && version !== '1') {
      this.logger.warn(`[continuation] unsupported persisted version: ${String(version)}`);
      return { sessionsLoaded: 0, materialsLoaded: 0 };
    }
    if (!Array.isArray(raw['sessions']) && !Array.isArray(raw['materials'])) {
      return { sessionsLoaded: 0, materialsLoaded: 0 };
    }

    const targetChatId = this.getCurrentChatScope(chatId);
    // Replace only this chat's scope; other chats' sessions stay untouched.
    for (const [sessionId, session] of Array.from(this.sessions.entries())) {
      if (session.chatId === targetChatId) {
        this.sessions.delete(sessionId);
        this.sessionRevisions.delete(sessionId);
        this.originInstructions.delete(sessionId);
      }
    }

    let sessionsLoaded = 0;
    const loadedIds: string[] = [];
    if (Array.isArray(raw['sessions'])) {
      for (const item of raw['sessions']) {
        const session = sanitizeSessionState(item, targetChatId);
        if (!session) continue;
        // A session persisted mid-run reloads as paused (never running).
        const restored: ContinuationSessionState =
          session.status === 'running' || session.status === 'stopping_after_inflight'
            ? { ...session, status: 'paused', stopReason: session.stopReason ?? 'manual' }
            : session;
        this.sessions.set(restored.sessionId, cloneSession(restored));
        loadedIds.push(restored.sessionId);
        sessionsLoaded += 1;
      }
    }

    const revisionsRaw = isRecord(raw['sessionRevisions']) ? raw['sessionRevisions'] : {};
    const originsRaw = isRecord(raw['originInstructions']) ? raw['originInstructions'] : {};
    for (const sessionId of loadedIds) {
      const rev = Number(revisionsRaw[sessionId]);
      this.sessionRevisions.set(sessionId, Number.isFinite(rev) && rev >= 1 ? Math.trunc(rev) : 1);
      const origin = originsRaw[sessionId];
      if (typeof origin === 'string' && origin.trim()) this.originInstructions.set(sessionId, origin);
    }

    let materialsLoaded = 0;
    if (Array.isArray(raw['materials'])) {
      const validMaterials = raw['materials'].filter(
        (m): m is ContinuationMaterial => isRecord(m) && typeof m['id'] === 'string' && typeof m['moduleKey'] === 'string',
      );
      this.materialStore.importSnapshot(targetChatId, validMaterials);
      materialsLoaded = validMaterials.length;
    }

    this.materialStore.setActiveChat(targetChatId);
    return { sessionsLoaded, materialsLoaded };
  }

  /**
   * Uses the AI gateway to repair/fill missing continuation material modules for a session.
   */
  async repairPendingMaterials(
    sessionId: string,
    moduleKeys: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ readonly repaired: readonly string[]; readonly failed: readonly string[] }> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }

    const uniqueKeys = Array.from(
      new Set(moduleKeys.map(k => k.trim()).filter(Boolean)),
    );
    const repaired: string[] = [];
    const failed: string[] = [];
    const cfg = this.getRuntimeConfig();
    const presetId = this.resolveAgentPresetId('materials');

    for (const moduleKey of uniqueKeys) {
      if (signal?.aborted) break;
      const existing = this.materialStore.list(moduleKey, session.chatId);
      if (existing.some(m => isContinuationMaterialContentComplete(m.content))) {
        continue;
      }

      const customPrompt = cfg.agentPrompts[moduleKey]?.trim();
      const outlineSummary = session.outlines
        .map(o => `阶段${o.stageIndex}: ${o.title} — ${o.goal}`)
        .join('\n');

      try {
        const result = await this.aiGateway.complete({
          namespace: `cont-${sessionId}`,
          role: 'continuation',
          ...(presetId ? { presetId } : {}),
          messages: [
            {
              role: 'system',
              content: customPrompt || `请为智能续写补足资料模块「${moduleKey}」，直接输出清晰可用的设定/素材正文。`,
            },
            {
              role: 'user',
              content: outlineSummary
                ? `当前大纲：\n${outlineSummary}\n\n请补足模块：${moduleKey}`
                : `请补足模块：${moduleKey}`,
            },
          ],
          signal,
        });
        const content = result.content.trim();
        if (!content) {
          failed.push(moduleKey);
          continue;
        }
        // Write back with the canonical `module:<key>` JSON-array schema used
        // by manual edits, replacing any legacy repair records for the module.
        let storedContent = content;
        try {
          const parsed: unknown = JSON.parse(content);
          if (!Array.isArray(parsed)) throw new Error('not an array');
          storedContent = JSON.stringify(parsed, null, 2);
        } catch {
          storedContent = JSON.stringify(
            [{ id: `${moduleKey}-repaired`, summary: content, content }],
            null,
            2,
          );
        }
        this.materialStore.replaceModuleMaterials({
          id: `module:${moduleKey}`,
          moduleKey,
          title: `${moduleKey}（自动补足）`,
          content: storedContent,
          updatedAt: this.clock.now(),
        }, session.chatId);
        repaired.push(moduleKey);
      } catch (error) {
        if (signal?.aborted) break;
        this.logger.warn(`[continuation] repairPendingMaterials(${moduleKey}) failed:`, error);
        failed.push(moduleKey);
      }
    }

    if (repaired.length > 0) {
      void this.schedulePersist(session.chatId);
      this.notifyMaterialChange(session.chatId);
    }
    return { repaired, failed };
  }

  async planStageOutline(
    sessionId: string,
    prompt: string,
    signal?: AbortSignal,
  ): Promise<StageOutline> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }

    const stageIndex = session.outlines.length;
    const materials = this.materialStore.list(undefined, session.chatId);
    const materialsText = materials.length > 0
      ? materials
          .map((m) => (m.title.trim() ? `### ${m.title.trim()}\n${m.content.trim()}` : m.content.trim()))
          .filter((entry) => entry.length > 0)
          .join('\n\n')
      : undefined;

    const cfg = this.getRuntimeConfig();
    const presetId = this.resolveAgentPresetId('outline');

    // V39 pacing context (#19): previous stage tempo + trailing pressure
    // streak from the last rich outline, enforced by the planner after parse.
    let previousTempo: StageTempo | null = null;
    let leadingPressureStreak = 0;
    for (let i = session.outlines.length - 1; i >= 0; i -= 1) {
      const rich = session.outlines[i] as RichStageOutline;
      const tempo = rich.tempo ?? rich.stageTempo;
      if (tempo === 'buildup' || tempo === 'mixed' || tempo === 'surge' || tempo === 'aftermath') {
        previousTempo = tempo;
      }
      const turns = rich.turns;
      if (turns && turns.length > 0) {
        let streak = 0;
        for (let t = turns.length - 1; t >= 0; t -= 1) {
          const pacing = turns[t]?.pacing;
          if (pacing === 'pressure' || pacing === 'turn') streak += 1;
          else break;
        }
        leadingPressureStreak = streak;
      }
      if (previousTempo !== null || leadingPressureStreak > 0) break;
    }
    const pacingContext: StageOutlinePacingContext = { previousTempo, leadingPressureStreak };

    try {
      const outline = await planContinuationStageOutline({
        sessionId,
        stageIndex,
        prompt,
        ...(materialsText !== undefined ? { materialsText } : {}),
        ...(cfg.outlinePrompt.trim() ? { outlinePrompt: cfg.outlinePrompt } : {}),
        ...(presetId ? { presetId } : {}),
        aiGateway: this.aiGateway,
        ...(signal !== undefined ? { signal } : {}),
        pacingContext,
        maxConsecutivePressureTurns: cfg.maxConsecutivePressureTurns,
      });

      // Custom stage-size bounds clamp the planned turn count.
      let planned = cloneOutline(outline);
      if (cfg.stageSize === 'custom') {
        let targetTurns = planned.targetTurns;
        if (cfg.customTurnMin !== null && cfg.customTurnMin >= 1) {
          targetTurns = Math.max(targetTurns, Math.floor(cfg.customTurnMin));
        }
        if (cfg.customTurnMax !== null && cfg.customTurnMax >= 1) {
          targetTurns = Math.min(targetTurns, Math.floor(cfg.customTurnMax));
        }
        if (targetTurns !== planned.targetTurns) {
          planned = { ...planned, targetTurns: Math.max(1, targetTurns) };
        }
      }

      const current = this.sessions.get(sessionId);
      if (current) {
        const nextStatus = current.status === 'running' || current.status === 'stopping_after_inflight'
          ? current.status
          : 'awaiting_outline_review';
        const nextSession: ContinuationSessionState = {
          ...current,
          status: nextStatus,
          outlines: [...current.outlines, cloneOutline(planned)],
        };
        this.sessions.set(sessionId, nextSession);
        this.bumpSessionRevision(sessionId);
        void this.schedulePersist(current.chatId);
        this.notifyStateChange(nextSession);
      }

      return cloneOutline(planned);
    } catch (error) {
      if (error instanceof OutlineValidationError) {
        const current = this.sessions.get(sessionId);
        if (current) {
          this.sessions.set(sessionId, {
            ...current,
            stopReason: 'outline_validation_failed',
            lastError: error.message,
          });
        }
      }
      throw error;
    }
  }

  updateStageOutline(
    sessionId: string,
    outline: StageOutline,
    options?: { readonly baseRevision?: number },
  ): ContinuationSessionState {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }
    if (options?.baseRevision !== undefined && options.baseRevision !== this.getSessionRevision(sessionId)) {
      throw new Error(
        `Stale outline revision for session "${sessionId}": base ${options.baseRevision}, current ${this.getSessionRevision(sessionId)}`,
      );
    }
    const validation = validateStageOutline(outline);
    if (!validation.valid) {
      throw new OutlineValidationError(validation.errors);
    }

    const cloned = cloneOutline(outline);
    const existingIndex = session.outlines.findIndex(item => item.stageIndex === cloned.stageIndex);
    let nextOutlines: StageOutline[];

    if (existingIndex >= 0) {
      nextOutlines = session.outlines.map((item, idx) =>
        idx === existingIndex ? cloned : cloneOutline(item),
      );
    } else if (session.currentStageIndex >= 0 && session.currentStageIndex < session.outlines.length) {
      const targetStageIndex = session.outlines[session.currentStageIndex]!.stageIndex;
      nextOutlines = session.outlines.map((item, idx) =>
        idx === session.currentStageIndex
          ? { ...cloned, stageIndex: targetStageIndex }
          : cloneOutline(item),
      );
    } else {
      nextOutlines = [
        ...session.outlines.map(cloneOutline),
        { ...cloned, stageIndex: session.outlines.length },
      ];
    }

    const updated: ContinuationSessionState = {
      ...session,
      outlines: nextOutlines,
    };
    this.sessions.set(sessionId, updated);
    this.bumpSessionRevision(sessionId);
    void this.schedulePersist(session.chatId);
    this.notifyStateChange(updated);
    return cloneSession(updated);
  }

  /** Saves the active-stage outline with strict schema + revision validation. */
  saveActiveOutline(
    sessionId: string,
    outline: StageOutline,
    baseRevision?: number,
  ): ContinuationSessionState {
    return this.updateStageOutline(sessionId, outline, baseRevision !== undefined ? { baseRevision } : undefined);
  }

  approveOutline(sessionId: string, options?: ApproveOutlineOptions): ContinuationSessionState {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }
    if (options?.baseRevision !== undefined && options.baseRevision !== this.getSessionRevision(sessionId)) {
      throw new Error(
        `Stale outline revision for session "${sessionId}": base ${options.baseRevision}, current ${this.getSessionRevision(sessionId)}`,
      );
    }
    if (options?.outline) {
      const validation = validateStageOutline(options.outline);
      if (!validation.valid) {
        throw new OutlineValidationError(validation.errors);
      }
      if (options.expectedStageIndex !== undefined && options.outline.stageIndex !== options.expectedStageIndex) {
        throw new Error(
          `Outline stageIndex ${options.outline.stageIndex} does not match expected stage ${options.expectedStageIndex}`,
        );
      }
      this.updateStageOutline(sessionId, options.outline);
    }
    const current = this.sessions.get(sessionId) ?? session;
    if (current.outlines.length === 0) {
      throw new Error(`Continuation session "${sessionId}" has no outlines to approve`);
    }
    for (const outline of current.outlines) {
      const validation = validateStageOutline(outline);
      if (!validation.valid) {
        throw new OutlineValidationError(validation.errors);
      }
    }

    const updated: ContinuationSessionState = {
      sessionId: current.sessionId,
      chatId: current.chatId,
      status: 'paused',
      currentStageIndex: current.currentStageIndex,
      currentTurnInStage: current.currentTurnInStage,
      totalTurnsCompleted: current.totalTurnsCompleted,
      maxStages: current.maxStages,
      maxDurationMs: current.maxDurationMs,
      startedAt: current.startedAt,
      outlines: current.outlines.map(cloneOutline),
      turnLogs: current.turnLogs.slice(),
    };

    this.sessions.set(sessionId, updated);
    this.bumpSessionRevision(sessionId);
    void this.schedulePersist(current.chatId);
    this.notifyStateChange(updated);
    return cloneSession(updated);
  }

  /**
   * Confirms the outline (strict validation) and immediately continues
   * multi-stage execution — the real "confirm and continue" entry.
   */
  async confirmOutlineAndContinue(
    sessionId: string,
    turnExecutor: ContinuationTurnExecutor,
    options?: ApproveOutlineOptions & StartOrResumeContinuationOptions & { readonly signal?: AbortSignal },
  ): Promise<ContinuationSessionState> {
    this.approveOutline(sessionId, options);
    return this.startOrResume(sessionId, turnExecutor, options?.signal, options);
  }

  /** Real start/resume entry (alias of `startOrResume` with fresh settings). */
  async continueTask(
    sessionId: string,
    turnExecutor: ContinuationTurnExecutor,
    signal?: AbortSignal,
    options?: StartOrResumeContinuationOptions,
  ): Promise<ContinuationSessionState> {
    return this.startOrResume(sessionId, turnExecutor, signal, options);
  }

  /** Retries the current (paused) turn without replanning earlier stages. */
  async retryCurrentTurn(
    sessionId: string,
    turnExecutor: ContinuationTurnExecutor,
    signal?: AbortSignal,
    options?: StartOrResumeContinuationOptions,
  ): Promise<ContinuationSessionState> {
    return this.startOrResume(sessionId, turnExecutor, signal, options);
  }

  async startOrResume(
    sessionId: string,
    turnExecutor: ContinuationTurnExecutor,
    signal?: AbortSignal,
    options?: StartOrResumeContinuationOptions,
  ): Promise<ContinuationSessionState> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }

    if (session.status === 'completed' || session.status === 'abandoned') {
      return cloneSession(session);
    }

    if (
      session.stopReason !== undefined &&
      !RESUMABLE_CONTINUATION_STOP_REASONS.has(session.stopReason)
    ) {
      return cloneSession(session);
    }

    if (session.outlines.length === 0) {
      const invalid: ContinuationSessionState = {
        ...session,
        status: 'paused',
        stopReason: 'state_invalid',
        lastError: 'Continuation session has no planned stage outlines',
      };
      this.sessions.set(sessionId, invalid);
      return cloneSession(invalid);
    }

    this.materialStore.setActiveChat(session.chatId);

    // Fresh settings snapshot per run: retry limits, budgets, prompts and the
    // automatic-stage cap all take effect from the next turn onward.
    const cfg = this.getRuntimeConfig();
    const clearGenAtStart = this.clearGeneration;
    const runPromise = this.runner.run({
      session,
      turnExecutor,
      ...(signal !== undefined ? { signal } : {}),
      maxRetriesPerTurn: this.configuredMaxRetriesPerTurn ?? cfg.generationRetryLimit,
      internalAiRetryLimit: cfg.internalAiRetryLimit,
      agentPrompts: cfg.agentPrompts,
      finalReview: { enabled: cfg.finalReview.enabled, reviseLimit: cfg.workflow.reviseLimit },
      workflow: {
        autoFixEnabled: cfg.workflow.autoFixEnabled,
        autoFixMaxAttempts: cfg.workflow.autoFixMaxAttempts,
        reviseLimit: cfg.workflow.reviseLimit,
      },
      historyTokenBudget: cfg.agentHistoryTokenBudget,
      maxConsecutivePressureTurns: cfg.maxConsecutivePressureTurns,
      maxAutomaticStages: cfg.maxAutomaticStages,
      contextExtractRules: cfg.contextExtractRules,
      contextExcludeRules: cfg.contextExcludeRules,
      webResearchEnabled: cfg.webResearch.effectiveEnabled,
      webResearchPageCharLimit: cfg.webResearch.pageCharLimit,
      promptCacheEnabled: cfg.promptCacheEnabled,
      agenticMode: this.configuredAgenticMode ?? cfg.agenticMode,
      agentReadTokenBudget: cfg.agentReadTokenBudget,
      agentReadFallbackTokens: cfg.agentReadFallbackTokens,
      ...(cfg.agentRunBudget.maxIterations > 0
        || cfg.agentRunBudget.maxDelegations > 0
        || cfg.agentRunBudget.maxSameAgent > 0
        || cfg.agentRunBudget.maxConcurrent > 0
        || cfg.agentRunBudget.maxReads > 0
        || cfg.agentRunBudget.maxExtraReads > 0
        ? { agentRunBudget: cfg.agentRunBudget }
        : {}),
      onStateChange: (next) => {
        if (this.clearGeneration !== clearGenAtStart || !this.sessions.has(sessionId)) {
          return;
        }
        this.sessions.set(sessionId, cloneSession(next));
        this.notifyStateChange(next);
        options?.onStateChange?.(cloneSession(next));
        void this.schedulePersist(next.chatId);
      },
    });
    this.activeRunPromises.set(sessionId, runPromise);
    let finalState: ContinuationSessionState;
    try {
      finalState = await runPromise;
    } finally {
      if (this.activeRunPromises.get(sessionId) === runPromise) {
        this.activeRunPromises.delete(sessionId);
      }
    }

    if (this.clearGeneration !== clearGenAtStart || !this.sessions.has(sessionId)) {
      return cloneSession(finalState);
    }
    this.sessions.set(sessionId, cloneSession(finalState));
    this.notifyStateChange(finalState);
    await this.schedulePersist(finalState.chatId);
    return cloneSession(finalState);
  }

  /**
   * Builds a turn executor that drives real host generations through the
   * attached bridge (single consumer created by `createHostGenerationBridge`
   * or passed in). Bridge retries are authoritative: exhausted turns come
   * back `nonRetryable` so the runner never resends them.
   */
  createHostGenerationTurnExecutor(
    sessionId: string,
    bridgeOverride?: ContinuationHostGenerationBridge,
  ): ContinuationTurnExecutor {
    const host = this.host;
    return async (instruction, signal) => {
      if (!host) {
        return { ok: false, error: 'Host gateway unavailable for continuation turn', nonRetryable: true };
      }
      const session = this.sessions.get(sessionId);
      if (!session) {
        return { ok: false, error: `Continuation session "${sessionId}" not found`, nonRetryable: true };
      }
      const cfg = this.getRuntimeConfig();
      this.hostTurnSeq += 1;
      const turn: ContinuationBridgePendingTurn = {
        chatId: session.chatId ?? host.getChatId() ?? '__default__',
        sessionId,
        stageIndex: session.currentStageIndex,
        turnIndex: session.currentTurnInStage,
        attemptId: `host-turn-${sessionId}-${session.totalTurnsCompleted}-${this.hostTurnSeq}`,
        loopTags: cfg.loopTags,
        minGenerationTokens: cfg.minGenerationTokens,
        retryDelaySeconds: cfg.retryDelaySeconds,
        generationRetryLimit: cfg.generationRetryLimit,
        retryCount: 0,
        autoNextStage: cfg.autoNextStage,
        maxAutomaticStages: cfg.maxAutomaticStages,
        loopDelaySeconds: cfg.loopDelaySeconds,
      };
      const bridge = bridgeOverride ?? this.attachedBridge ?? this.createHostGenerationBridge();
      const result = await executeHostGenerationTurn(host, bridge, turn, instruction, signal);
      return result.ok
        ? { ok: true }
        : { ok: false, error: result.error ?? 'Host generation turn failed', nonRetryable: true };
    };
  }

  async startOrResumeWithHost(
    sessionId: string,
    signal?: AbortSignal,
    options?: StartOrResumeContinuationOptions,
  ): Promise<ContinuationSessionState> {
    return this.startOrResume(sessionId, this.createHostGenerationTurnExecutor(sessionId), signal, options);
  }

  async confirmOutlineAndContinueWithHost(
    sessionId: string,
    signal?: AbortSignal,
    options?: ApproveOutlineOptions & StartOrResumeContinuationOptions,
  ): Promise<ContinuationSessionState> {
    this.approveOutline(sessionId, options);
    return this.startOrResumeWithHost(sessionId, signal, options);
  }

  /**
   * Single user-message entry: pauses an active run first (never plans
   * concurrently with the runner), then either continues an approved/paused
   * task or plans the next stage outline. Completed/abandoned sessions are
   * rejected explicitly instead of silently appending stages.
   */
  async submitUserInstruction(
    sessionId: string,
    text: string,
    options?: {
      readonly turnExecutor?: ContinuationTurnExecutor;
      readonly signal?: AbortSignal;
      readonly mode?: 'plan' | 'continue' | 'auto';
    },
  ): Promise<SubmitUserInstructionResult> {
    const existing = this.sessions.get(sessionId);
    if (!existing) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }

    const activeRun = this.activeRunPromises.get(sessionId);
    if (activeRun) {
      this.pause(sessionId);
      await activeRun.catch((): undefined => undefined);
    }

    const session = this.sessions.get(sessionId) ?? existing;
    if (session.status === 'completed' || session.status === 'abandoned') {
      throw new Error(
        `Continuation session "${sessionId}" is ${session.status}; create a new session instead of appending stages`,
      );
    }

    const mode = options?.mode ?? 'auto';
    const trimmed = text.trim();
    const canContinueNow =
      options?.turnExecutor !== undefined &&
      session.outlines.length > 0 &&
      (session.status === 'paused' || session.status === 'awaiting_outline_review');

    if (mode === 'continue' || (mode === 'auto' && canContinueNow && !trimmed)) {
      if (!options?.turnExecutor) {
        throw new Error('A turnExecutor is required to continue a continuation session');
      }
      if (session.status === 'awaiting_outline_review') {
        this.approveOutline(sessionId);
      }
      const continued = await this.startOrResume(
        sessionId,
        options.turnExecutor,
        options.signal,
      );
      return { action: 'continued', session: continued };
    }

    if (!trimmed) {
      throw new Error('Continuation instruction text must not be empty');
    }
    const outline = await this.planStageOutline(sessionId, trimmed, options?.signal);
    void outline;
    const planned = this.getSession(sessionId);
    if (!planned) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }
    return { action: 'planned', session: planned };
  }

  /** Replans remaining stages from the persisted origin instruction. */
  async replanRemaining(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<StageOutline> {
    const origin = this.originInstructions.get(sessionId)?.trim() ?? '';
    if (!origin) {
      throw new Error(`Continuation session "${sessionId}" has no persisted origin instruction to replan from`);
    }
    const activeRun = this.activeRunPromises.get(sessionId);
    if (activeRun) {
      this.pause(sessionId);
      await activeRun.catch((): undefined => undefined);
    }
    return this.planStageOutline(sessionId, origin, signal);
  }

  abandonSession(sessionId: string): ContinuationSessionState | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    this.runner.pause(sessionId);
    const updated: ContinuationSessionState = {
      ...session,
      status: 'abandoned',
      stopReason: 'manual',
    };
    this.sessions.set(sessionId, updated);
    void this.schedulePersist(updated.chatId);
    this.notifyStateChange(updated);
    return cloneSession(updated);
  }

  /**
   * Stops/abandons the old session and creates a fresh one, carrying the
   * origin instruction forward (or the explicitly supplied replacement).
   */
  abandonAndCreateNewSession(
    sessionId: string,
    options?: { readonly originInstruction?: string; readonly chatId?: string | null },
  ): ContinuationSessionState {
    const old = this.sessions.get(sessionId);
    const origin = options?.originInstruction?.trim()
      || this.originInstructions.get(sessionId)
      || undefined;
    if (old) this.abandonSession(sessionId);
    return this.createSession({
      chatId: options?.chatId ?? old?.chatId ?? null,
      ...(origin ? { originInstruction: origin } : {}),
    });
  }

  pause(sessionId: string): ContinuationSessionState | null {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    this.runner.pause(sessionId);

    if (
      session.status === 'completed' ||
      session.status === 'abandoned' ||
      session.status === 'paused' ||
      session.status === 'failed'
    ) {
      return cloneSession(session);
    }

    const updated: ContinuationSessionState = {
      ...session,
      status: 'paused',
      stopReason: 'manual',
    };
    this.sessions.set(sessionId, updated);
    void this.schedulePersist(updated.chatId);
    this.notifyStateChange(updated);
    return cloneSession(updated);
  }

  stopAfterInflight(sessionId: string): ContinuationSessionState | null {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    const signalled = this.runner.stopAfterInflight(sessionId);
    if (signalled) {
      const updated: ContinuationSessionState = {
        ...session,
        status: 'stopping_after_inflight',
      };
      this.sessions.set(sessionId, updated);
      void this.schedulePersist(updated.chatId);
      this.notifyStateChange(updated);
      return cloneSession(updated);
    }

    if (session.status === 'running') {
      const updated: ContinuationSessionState = {
        ...session,
        status: 'paused',
        stopReason: 'manual',
      };
      this.sessions.set(sessionId, updated);
      void this.schedulePersist(updated.chatId);
      this.notifyStateChange(updated);
      return cloneSession(updated);
    }

    return cloneSession(session);
  }

  canResume(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return false;
    }
    return isResumableSession(session);
  }

  /**
   * Scoped clear: passing a `chatId` clears only that chat's sessions and
   * materials; omitting it keeps the legacy clear-everything behavior.
   */
  clearAll(chatId?: string | null): void {
    if (chatId === undefined) {
      this.clearGeneration += 1;
      this.runner.abortAll();
      this.sessions.clear();
      this.sessionRevisions.clear();
      this.originInstructions.clear();
      this.materialStore.clear();
      return;
    }
    const scope = chatId?.trim() || null;
    for (const [sessionId, session] of Array.from(this.sessions.entries())) {
      if (session.chatId === scope) {
        this.runner.pause(sessionId);
        this.sessions.delete(sessionId);
        this.sessionRevisions.delete(sessionId);
        this.originInstructions.delete(sessionId);
      }
    }
    this.materialStore.clear(scope);
    void this.schedulePersist(scope);
    this.notifyMaterialChange(scope);
  }

  clearChat(chatId: string | null): void {
    this.clearAll(chatId);
  }

  dispose(): void {
    this.attachedBridge?.dispose();
    this.runner.abortAll();
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.status === 'running' || session.status === 'stopping_after_inflight') {
        this.sessions.set(sessionId, {
          ...session,
          status: 'paused',
          stopReason: 'manual',
        });
      }
    }
    void this.flushPersist();
    this.stateListeners.clear();
    this.materialListeners.clear();
  }
}
