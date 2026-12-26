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
  type ContinuationMaterialsDiagnostics,
  type ContinuationSessionState,
  type ContinuationStageSize,
  type IContinuationDomain,
  type StageOutline,
  type StageOutlineNode,
  type StageOutlineTurn,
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
  type ContinuationPendingFixSnapshotItem,
} from './material-store';
import {
  DEFAULT_OUTLINE_SYSTEM_PROMPT,
  OutlineValidationError,
  listOutlineTurns,
  planContinuationStageOutline,
  validateStageOutline,
  type RichStageOutline,
  type StageOutlinePacingContext,
  type StageTempo,
} from './outline-planner';
import {
  CONTINUATION_OUTLINE_PROMPT_SEGMENTS_V39,
  DEFAULT_AGENT_PROMPT_SEGMENTS_V39,
  V39_UPGRADED_AGENT_ROLES,
  type ContinuationAgentRoleKeyV39,
  type ContinuationPromptSegmentV39,
} from './default-prompts-v39';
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

/**
 * TT web-research channel notes (master `d681465c` `agent-web-client.ts`
 * per-channel semantics): Baidu Baike and generic web search have no TT
 * route, but that must NOT disable the direct encyclopedia channels
 * (Moegirl / Wikipedia ZH / EN). Reasons describe channels that are
 * unavailable; whether research can run at all is decided by
 * {@link isContinuationWebResearchEffectivelyEnabled}.
 */
export function getContinuationWebResearchUnsupportedReasons(web: {
  readonly enabled: boolean;
  readonly sources: Readonly<{
    baidu?: boolean;
    moegirl?: boolean;
    wikipediaZh?: boolean;
    wikipediaEn?: boolean;
  }>;
  readonly searchProvider: string;
  readonly searxngBaseUrl: string;
}): readonly string[] {
  if (!web.enabled) return [];
  const reasons: string[] = [];
  if (web.sources.baidu) {
    reasons.push('百度百科在 TT 不可用（无直连通道），该来源将被跳过，其余百科来源仍可用。');
  }
  if (web.searchProvider !== 'searxng') {
    reasons.push(`搜索引擎 ${web.searchProvider} 在 TT 无法出网：通用网页搜索不可用，百科来源（萌娘/维基）仍可用。`);
  } else if (!web.searxngBaseUrl.trim()) {
    reasons.push('SearXNG 实例地址为空，通用网页搜索不可用，百科来源（萌娘/维基）仍可用。');
  }
  if (!isContinuationWebResearchEffectivelyEnabled(web)) {
    reasons.push('没有任何可用检索通道：请至少启用一个百科来源（萌娘/维基），或配置可用的 SearXNG 实例地址。');
  }
  return reasons;
}

/**
 * Whether web research can actually run in TauriTavern: enabled AND at least
 * one usable channel — a direct encyclopedia source (Moegirl/Wikipedia) or
 * SearXNG with an instance URL. Enabling Baidu or leaving SearXNG empty only
 * disables those channels, never the encyclopedia sources.
 */
export function isContinuationWebResearchEffectivelyEnabled(web: {
  readonly enabled: boolean;
  readonly sources: Readonly<{
    baidu?: boolean;
    moegirl?: boolean;
    wikipediaZh?: boolean;
    wikipediaEn?: boolean;
  }>;
  readonly searchProvider: string;
  readonly searxngBaseUrl: string;
}): boolean {
  if (!web.enabled) return false;
  const usableEncyclopedia =
    web.sources.moegirl === true || web.sources.wikipediaZh === true || web.sources.wikipediaEn === true;
  const usableSearch = web.searchProvider === 'searxng' && web.searxngBaseUrl.trim().length > 0;
  return usableEncyclopedia || usableSearch;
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
  /** Per-chat continuation settings section (master per-chat envelope parity). */
  readonly settingsByChat?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Current chat's settings section (compat mirror of settingsByChat[target]). */
  readonly settings?: Readonly<Record<string, unknown>>;
  /** Material module revisions (CT-28: persisted alongside materials). */
  readonly materialRevisions?: Readonly<Record<string, number>>;
  /** Real AI floor index materials are settled through (CT-28). */
  readonly settledThroughIndex?: number;
  /** Pending material fixes snapshot (CT-28). */
  readonly pendingFixes?: readonly ContinuationPendingFixSnapshotItem[];
  /** Runner handoff ledgers per session id (CT-28; opaque JSON round-trip). */
  readonly handoffBySession?: Readonly<Record<string, unknown>>;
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

function readTokenBudget(raw: unknown, fallback: number | string): number | string {
  if (typeof raw === 'string' && /^\d+(?:\.\d+)?%$/.test(raw.trim())) return raw.trim();
  if (typeof fallback === 'string') return fallback;
  return Math.floor(readNumber(raw, fallback, 0));
}

/**
 * Master (`d681465c` `defaults.ts` + `agent-model.ts`) default values,
 * restored verbatim: every fallback below matches
 * `buildDefaultContinuationSettings_ACU` unless a stored section overrides it.
 */
export const CONTINUATION_MASTER_DEFAULTS = {
  storyArcVolumePlan: 'medium',
  maxConsecutivePressureTurns: 8,
  storyWindowFloors: 20,
  storyTailFloors: 2,
  agentHistoryTokenBudget: 120000,
  agentReadTokenBudget: '20%',
  agentReadFallbackTokens: 6000,
  finalReviewReadTokenBudget: '50%',
  finalReviewMaxExtraReads: 6,
  workflowAutoFixMaxAttempts: 3,
  workflowReviseLimit: 3,
  workflowRepairMaxExtraReads: 2,
  agentRunBudget: {
    maxIterations: 8,
    maxDelegations: 6,
    maxSameAgent: 2,
    maxConcurrent: 3,
    maxReads: 8,
    maxExtraReads: 3,
  },
  loopDelaySeconds: 5,
  retryDelaySeconds: 3,
  agenticMode: true,
} as const;

/** Renders V39 prompt segments to the single-string form the runner consumes. */
export function renderV39PromptSegmentsText(
  segments: readonly ContinuationPromptSegmentV39[],
): string {
  return segments
    .filter((segment) => segment.enabled !== false && segment.content.trim().length > 0)
    .map((segment) => segment.content.trim())
    .join('\n\n');
}

function readContinuationConfig(rawSection: unknown): ContinuationRuntimeConfig {
  const raw = rawSection;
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

  const outlineSegmentsRaw = readContinuationPromptSegments(src['outlinePrompt']);
  const outlinePromptRaw = outlinePromptText(src['outlinePrompt'], outlineSegmentsRaw);
  // Master V39 parity (`default-prompts-v39.ts`): a missing/blank outline
  // prompt falls back to the full Chinese V39 segment defaults (never a
  // one-sentence stub), keeping multi-role segments + trailing prefill.
  const outlineSegments: ContinuationPromptSegment[] = outlineSegmentsRaw.length > 0
    ? outlineSegmentsRaw
    : CONTINUATION_OUTLINE_PROMPT_SEGMENTS_V39.map((segment) => ({
        role: segment.role,
        content: segment.content,
        ...(segment.enabled !== undefined ? { enabled: segment.enabled } : {}),
        ...(segment.deletable !== undefined ? { deletable: segment.deletable } : {}),
      }));
  const outlinePrompt = outlinePromptRaw.trim()
    ? outlinePromptRaw
    : renderV39PromptSegmentsText(CONTINUATION_OUTLINE_PROMPT_SEGMENTS_V39) || DEFAULT_OUTLINE_SYSTEM_PROMPT;
  const agentPromptMap = readPromptMap(src['agentPrompts']);
  // Fill absent agent roles with the full V39 segment defaults rendered to
  // text so a fresh install (or an old envelope without agentPrompts) runs
  // the complete V39 prompts; user-customized role text stays authoritative.
  for (const roleKey of V39_UPGRADED_AGENT_ROLES) {
    if (!agentPromptMap.prompts[roleKey]?.trim()) {
      agentPromptMap.prompts[roleKey] = renderV39PromptSegmentsText(DEFAULT_AGENT_PROMPT_SEGMENTS_V39[roleKey]);
    }
  }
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
      : CONTINUATION_MASTER_DEFAULTS.storyArcVolumePlan,
    customStoryArcVolumeCount: readOptionalNumber(src['customStoryArcVolumeCount']),
    // #20 (`d681465c`) defaults restored: no outline preview gate, auto next
    // stage on, 6 automatic stages, 3 generation retries, 1000-token floor,
    // unlimited total duration.
    outlinePreview: src['outlinePreview'] === true,
    loopTags: typeof src['loopTags'] === 'string' ? src['loopTags'].trim() : '',
    minGenerationTokens: Math.floor(readNumber(src['minGenerationTokens'], 1000, 0)),
    autoNextStage: src['autoNextStage'] !== false,
    maxAutomaticStages: Math.floor(readNumber(src['maxAutomaticStages'], 6, 0)),
    loopDelaySeconds: readNumber(src['loopDelaySeconds'], CONTINUATION_MASTER_DEFAULTS.loopDelaySeconds, 0),
    retryDelaySeconds: readNumber(src['retryDelaySeconds'], CONTINUATION_MASTER_DEFAULTS.retryDelaySeconds, 0),
    generationRetryLimit: Math.floor(readNumber(src['generationRetryLimit'], 3, 0)),
    internalAiRetryLimit: Math.floor(readNumber(src['internalAiRetryLimit'], 3, 0)),
    totalDurationMinutes: readNumber(src['totalDurationMinutes'], 0, 0),
    maxConsecutivePressureTurns: Math.floor(
      readNumber(src['maxConsecutivePressureTurns'], CONTINUATION_MASTER_DEFAULTS.maxConsecutivePressureTurns, 0),
    ),
    storyWindowFloors: Math.floor(readNumber(src['storyWindowFloors'], CONTINUATION_MASTER_DEFAULTS.storyWindowFloors, 0)),
    storyTailFloors: Math.floor(readNumber(src['storyTailFloors'], CONTINUATION_MASTER_DEFAULTS.storyTailFloors, 0)),
    agentHistoryTokenBudget: Math.floor(
      readNumber(src['agentHistoryTokenBudget'], CONTINUATION_MASTER_DEFAULTS.agentHistoryTokenBudget, 0),
    ),
    agentReadTokenBudget: readTokenBudget(src['agentReadTokenBudget'], CONTINUATION_MASTER_DEFAULTS.agentReadTokenBudget),
    agentReadFallbackTokens: Math.floor(
      readNumber(src['agentReadFallbackTokens'], CONTINUATION_MASTER_DEFAULTS.agentReadFallbackTokens, 0),
    ),
    finalReview: {
      enabled: finalReviewSrc['enabled'] === true,
      readTokenBudget: readTokenBudget(
        finalReviewSrc['readTokenBudget'],
        CONTINUATION_MASTER_DEFAULTS.finalReviewReadTokenBudget,
      ),
      maxExtraReads: Math.floor(
        readNumber(finalReviewSrc['maxExtraReads'], CONTINUATION_MASTER_DEFAULTS.finalReviewMaxExtraReads, 0),
      ),
    },
    workflow: {
      autoFixEnabled: workflowSrc['autoFixEnabled'] !== false,
      autoFixMaxAttempts: Math.floor(
        readNumber(workflowSrc['autoFixMaxAttempts'], CONTINUATION_MASTER_DEFAULTS.workflowAutoFixMaxAttempts, 0),
      ),
      reviseLimit: Math.floor(readNumber(workflowSrc['reviseLimit'], CONTINUATION_MASTER_DEFAULTS.workflowReviseLimit, 0)),
      repairMaxExtraReads: Math.floor(
        readNumber(workflowSrc['repairMaxExtraReads'], CONTINUATION_MASTER_DEFAULTS.workflowRepairMaxExtraReads, 0),
      ),
    },
    webResearch: {
      ...webBase,
      maxToolRounds: Math.floor(readNumber(webSrc['maxToolRounds'], 8, 0)),
      maxPages: Math.floor(readNumber(webSrc['maxPages'], 8, 0)),
      pageCharLimit: Math.floor(readNumber(webSrc['pageCharLimit'], 4000, 0)),
      blockedDomains: typeof webSrc['blockedDomains'] === 'string' ? webSrc['blockedDomains'] : '',
      effectiveEnabled: isContinuationWebResearchEffectivelyEnabled(webBase),
      unsupportedReasons,
    },
    contextExtractRules: readContextRules(src['contextExtractRules']),
    contextExcludeRules: readContextRules(src['contextExcludeRules']),
    agentRunBudget: {
      maxIterations: Math.floor(readNumber(budgetSrc['maxIterations'], CONTINUATION_MASTER_DEFAULTS.agentRunBudget.maxIterations, 0)),
      maxDelegations: Math.floor(readNumber(budgetSrc['maxDelegations'], CONTINUATION_MASTER_DEFAULTS.agentRunBudget.maxDelegations, 0)),
      maxSameAgent: Math.floor(readNumber(budgetSrc['maxSameAgent'], CONTINUATION_MASTER_DEFAULTS.agentRunBudget.maxSameAgent, 0)),
      maxConcurrent: Math.floor(readNumber(budgetSrc['maxConcurrent'], CONTINUATION_MASTER_DEFAULTS.agentRunBudget.maxConcurrent, 0)),
      maxReads: Math.floor(readNumber(budgetSrc['maxReads'], CONTINUATION_MASTER_DEFAULTS.agentRunBudget.maxReads, 0)),
      maxExtraReads: Math.floor(readNumber(budgetSrc['maxExtraReads'], CONTINUATION_MASTER_DEFAULTS.agentRunBudget.maxExtraReads, 0)),
    },
    promptCacheEnabled: src['promptCacheEnabled'] !== false,
    // Master runs the multi-turn agent workflow every turn; linear mode is
    // only selected by an explicit `agenticMode: false`.
    agenticMode: src['agenticMode'] !== false,
  };
}

function outlinePromptText(raw: unknown, segments: readonly ContinuationPromptSegment[]): string {
  if (segments.length > 0) return continuationPromptSegmentsToText(segments);
  return typeof raw === 'string' ? raw : '';
}

const VALID_STAGE_TEMPOS: ReadonlySet<string> = new Set(['buildup', 'mixed', 'surge', 'aftermath']);
const VALID_STAGE_ROLES: ReadonlySet<string> = new Set([
  'setup', 'development', 'escalation', 'turn', 'payoff', 'aftermath',
]);
const VALID_TURN_PACINGS: ReadonlySet<string> = new Set(['setup', 'pressure', 'turn', 'cooldown']);
const VALID_TURN_FUNCTIONS: ReadonlySet<string> = new Set([
  'daily_bond', 'daily_world', 'recovery', 'preparation', 'training',
  'economy', 'side_thread', 'conflict', 'reveal', 'payoff', 'transition',
]);
const VALID_TURN_MAINLINES: ReadonlySet<string> = new Set(['hold', 'micro', 'step', 'milestone']);
const VALID_TURN_TIMES: ReadonlySet<string> = new Set([
  'continuous', 'same_day', 'overnight', 'days', 'weeks', 'months', 'years',
]);

function cloneOutlineTurn(turn: StageOutline['turns'] extends readonly (infer T)[] | undefined ? T : never): StageOutlineTurn {
  const source = turn as StageOutlineTurn;
  return {
    goal: source.goal,
    ...(source.pacing !== undefined ? { pacing: source.pacing } : {}),
    ...(source.function !== undefined ? { function: source.function } : {}),
    ...(source.mainlineDelta !== undefined ? { mainlineDelta: source.mainlineDelta } : {}),
    ...(source.mainline !== undefined ? { mainline: source.mainline } : {}),
    ...(source.timeAdvance !== undefined ? { timeAdvance: source.timeAdvance } : {}),
    ...(source.time !== undefined ? { time: source.time } : {}),
    ...(source.timeAnchor !== undefined ? { timeAnchor: source.timeAnchor } : {}),
    ...(source.anchor !== undefined ? { anchor: source.anchor } : {}),
    ...(source.nodeIndex !== undefined ? { nodeIndex: source.nodeIndex } : {}),
    ...(source.rawInvalid !== undefined ? { rawInvalid: { ...source.rawInvalid } } : {}),
  };
}

function cloneOutline(outline: StageOutline): StageOutline {
  const nodes = outline.nodes;
  return {
    stageIndex: outline.stageIndex,
    title: outline.title,
    goal: outline.goal,
    beats: outline.beats.slice(),
    targetTurns: outline.targetTurns,
    status: outline.status,
    ...(outline.tempo !== undefined ? { tempo: outline.tempo } : {}),
    ...(outline.stageTempo !== undefined ? { stageTempo: outline.stageTempo } : {}),
    ...(outline.role !== undefined ? { role: outline.role } : {}),
    ...(outline.stageRole !== undefined ? { stageRole: outline.stageRole } : {}),
    ...(outline.timeSpanGoal !== undefined ? { timeSpanGoal: outline.timeSpanGoal } : {}),
    ...(outline.turns !== undefined ? { turns: outline.turns.map(cloneOutlineTurn) } : {}),
    ...(nodes !== undefined
      ? {
          nodes: nodes.map((node) => ({
            title: node.title,
            goal: node.goal,
            turns: node.turns.map(cloneOutlineTurn),
          })),
        }
      : {}),
    ...(outline.rawInvalid !== undefined ? { rawInvalid: { ...outline.rawInvalid } } : {}),
  };
}

function sanitizeOutlineTurn(raw: unknown): StageOutlineTurn | null {
  if (!isRecord(raw) || typeof raw['goal'] !== 'string' || !raw['goal'].trim()) return null;
  const rawInvalid: Partial<Record<'pacing' | 'function' | 'mainlineDelta' | 'timeAdvance', string>> = {};
  const readEnum = (
    value: unknown,
    valid: ReadonlySet<string>,
    field: keyof typeof rawInvalid,
  ): string | undefined => {
    if (typeof value !== 'string' || !value.trim()) return undefined;
    if (valid.has(value)) return value;
    rawInvalid[field] = value;
    return undefined;
  };
  const pacing = readEnum(raw['pacing'], VALID_TURN_PACINGS, 'pacing');
  const fn = readEnum(raw['function'], VALID_TURN_FUNCTIONS, 'function');
  const mainlineRaw = raw['mainlineDelta'] ?? raw['mainline'];
  const mainline = readEnum(mainlineRaw, VALID_TURN_MAINLINES, 'mainlineDelta');
  const timeRaw = raw['timeAdvance'] ?? raw['time'];
  const timeAdvance = readEnum(timeRaw, VALID_TURN_TIMES, 'timeAdvance');
  const timeAnchor = typeof raw['timeAnchor'] === 'string' && raw['timeAnchor'].trim()
    ? raw['timeAnchor']
    : typeof raw['anchor'] === 'string' && raw['anchor'].trim()
      ? raw['anchor']
      : undefined;
  const nodeIndexRaw = Number(raw['nodeIndex']);
  return {
    goal: raw['goal'],
    ...(pacing !== undefined ? { pacing: pacing as StageOutlineTurn['pacing'] } : {}),
    ...(fn !== undefined ? { function: fn as StageOutlineTurn['function'] } : {}),
    ...(mainline !== undefined
      ? {
          mainlineDelta: mainline as StageOutlineTurn['mainlineDelta'],
          mainline: mainline as StageOutlineTurn['mainline'],
        }
      : {}),
    ...(timeAdvance !== undefined
      ? {
          timeAdvance: timeAdvance as StageOutlineTurn['timeAdvance'],
          time: timeAdvance as StageOutlineTurn['time'],
        }
      : {}),
    ...(timeAnchor !== undefined ? { timeAnchor, anchor: timeAnchor } : {}),
    ...(Number.isFinite(nodeIndexRaw) && nodeIndexRaw >= 0 ? { nodeIndex: Math.trunc(nodeIndexRaw) } : {}),
    ...(Object.keys(rawInvalid).length > 0 ? { rawInvalid } : {}),
  };
}

function sanitizeOutlineNode(raw: unknown): StageOutlineNode | null {
  if (!isRecord(raw)) return null;
  const turns = Array.isArray(raw['turns'])
    ? raw['turns'].map(sanitizeOutlineTurn).filter((turn): turn is StageOutlineTurn => turn !== null)
    : [];
  return {
    title: typeof raw['title'] === 'string' ? raw['title'] : '',
    goal: typeof raw['goal'] === 'string' ? raw['goal'] : '',
    turns,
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
  // V39 rich fields must survive sanitize/persist: tempo/role/timeSpanGoal,
  // per-turn 4D attributes and node structure are preserved verbatim
  // (unrecognized enum spellings land in rawInvalid for diagnostics).
  const tempoRaw = raw['tempo'] ?? raw['stageTempo'] ?? raw['stage_tempo'];
  const roleRaw = raw['role'] ?? raw['stageRole'] ?? raw['stage_role'];
  const tempo = typeof tempoRaw === 'string' && VALID_STAGE_TEMPOS.has(tempoRaw)
    ? (tempoRaw as StageOutline['tempo'])
    : undefined;
  const role = typeof roleRaw === 'string' && VALID_STAGE_ROLES.has(roleRaw)
    ? (roleRaw as StageOutline['role'])
    : undefined;
  const stageRawInvalid: StageOutline['rawInvalid'] = {
    ...(typeof tempoRaw === 'string' && tempoRaw.trim() && tempo === undefined ? { tempo: tempoRaw } : {}),
    ...(typeof roleRaw === 'string' && roleRaw.trim() && role === undefined ? { role: roleRaw } : {}),
  };
  const turns = Array.isArray(raw['turns'])
    ? raw['turns'].map(sanitizeOutlineTurn).filter((turn): turn is StageOutlineTurn => turn !== null)
    : undefined;
  const nodes = Array.isArray(raw['nodes'])
    ? raw['nodes'].map(sanitizeOutlineNode).filter((node): node is StageOutlineNode => node !== null)
    : undefined;
  const targetTurns = Number.isFinite(targetTurnsRaw) && targetTurnsRaw >= 1
    ? Math.trunc(targetTurnsRaw)
    : Math.max(1, beats.length > 0 ? beats.length : (turns?.length ?? 1));
  return {
    stageIndex,
    title: raw['title'],
    goal: typeof raw['goal'] === 'string' ? raw['goal'] : '',
    beats: beats.length > 0 ? beats : (turns ?? []).map((turn) => turn.goal),
    targetTurns,
    status: typeof raw['status'] === 'string' && VALID_STAGE_STATUSES.has(raw['status'])
      ? (raw['status'] as StageOutline['status'])
      : 'awaiting_review',
    ...(tempo !== undefined ? { tempo, stageTempo: tempo } : {}),
    ...(role !== undefined ? { role, stageRole: role } : {}),
    ...(typeof raw['timeSpanGoal'] === 'string' && raw['timeSpanGoal'].trim()
      ? { timeSpanGoal: raw['timeSpanGoal'] }
      : typeof raw['stage_time_span'] === 'string' && raw['stage_time_span'].trim()
        ? { timeSpanGoal: raw['stage_time_span'] }
        : {}),
    ...(turns !== undefined && turns.length > 0 ? { turns } : {}),
    ...(nodes !== undefined && nodes.length > 0 ? { nodes } : {}),
    ...(Object.keys(stageRawInvalid ?? {}).length > 0 ? { rawInvalid: stageRawInvalid } : {}),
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

/** Master first-floor envelope field (`d681465c` CONTINUATION_FIRST_FLOOR_FIELD_ACU). */
export const CONTINUATION_LEGACY_FIRST_FLOOR_FIELD = '_qrf_continuation';
/** Master agent material frame field (`d681465c` AGENT_MODULE_FIELD_ACU). */
export const CONTINUATION_LEGACY_MODULE_FRAME_FIELD = '_qrf_continuation_agent';

const LEGACY_WRITABLE_MODULES = [
  'hooks', 'infoGap', 'constraints', 'storyArc', 'chronology', 'webRefs',
] as const;

/**
 * Converts a master (`d681465c`) first-floor envelope's activeTask into a
 * domain session (P0-07 legacy migration). Tolerant best-effort: unknown
 * shapes yield null instead of throwing, so a corrupt legacy field never
 * blocks the current chat.
 */
function migrateLegacyMasterEnvelopeToSession(
  raw: unknown,
  targetChatId: string | null,
): ContinuationSessionState | null {
  if (!isRecord(raw) || !isRecord(raw['activeTask'])) return null;
  const task = raw['activeTask'];
  const taskId = typeof task['taskId'] === 'string' && task['taskId'].trim() ? task['taskId'] : null;
  if (!taskId) return null;
  const stagesRaw = Array.isArray(task['stages']) ? task['stages'] : [];
  const outlines: StageOutline[] = [];
  let totalTurnsCompleted = 0;
  let currentStageIndex = 0;
  let currentTurnInStage = 0;
  stagesRaw.forEach((stageRaw, stagePosition) => {
    if (!isRecord(stageRaw)) return;
    const revisions = Array.isArray(stageRaw['revisions']) ? stageRaw['revisions'] : [];
    const activeRevisionNo = typeof stageRaw['activeRevision'] === 'number'
      ? stageRaw['activeRevision']
      : revisions.length;
    const active = revisions.find(
      (rev) => isRecord(rev) && rev['revision'] === activeRevisionNo,
    ) ?? revisions[revisions.length - 1];
    const outlineRaw = isRecord(active) && isRecord(active['outline']) ? active['outline'] : null;
    const completedTurns = typeof stageRaw['completedTurns'] === 'number' && Number.isFinite(stageRaw['completedTurns'])
      ? Math.max(0, Math.trunc(stageRaw['completedTurns']))
      : 0;
    totalTurnsCompleted += completedTurns;
    const stageId = typeof stageRaw['stageId'] === 'string' ? stageRaw['stageId'] : null;
    if (stageId !== null && stageId === task['activeStageId']) {
      currentStageIndex = stagePosition;
      currentTurnInStage = completedTurns;
    }
    if (!outlineRaw) return;
    const nodes = Array.isArray(outlineRaw['nodes'])
      ? outlineRaw['nodes'].map(sanitizeOutlineNode).filter((node): node is StageOutlineNode => node !== null)
      : undefined;
    const flatTurns: StageOutlineTurn[] = [];
    const beats: string[] = [];
    for (const node of nodes ?? []) {
      for (const turn of node.turns) {
        flatTurns.push(turn);
        beats.push(node.title ? `${node.title}: ${turn.goal}` : turn.goal);
      }
    }
    const tempoRaw = outlineRaw['tempo'];
    const roleRaw = outlineRaw['role'];
    const tempo = typeof tempoRaw === 'string' && VALID_STAGE_TEMPOS.has(tempoRaw)
      ? (tempoRaw as StageOutline['tempo'])
      : undefined;
    const role = typeof roleRaw === 'string' && VALID_STAGE_ROLES.has(roleRaw)
      ? (roleRaw as StageOutline['role'])
      : undefined;
    const totalTurnsRaw = Number(outlineRaw['totalTurns']);
    outlines.push({
      stageIndex: stagePosition,
      title: typeof outlineRaw['title'] === 'string' ? outlineRaw['title'] : `阶段 ${stagePosition + 1}`,
      goal: typeof outlineRaw['goal'] === 'string' ? outlineRaw['goal'] : '',
      beats,
      targetTurns: Number.isFinite(totalTurnsRaw) && totalTurnsRaw >= 1 ? Math.trunc(totalTurnsRaw) : Math.max(1, beats.length),
      status: typeof stageRaw['status'] === 'string' && VALID_STAGE_STATUSES.has(stageRaw['status'])
        ? (stageRaw['status'] as StageOutline['status'])
        : 'awaiting_review',
      ...(tempo !== undefined ? { tempo, stageTempo: tempo } : {}),
      ...(role !== undefined ? { role, stageRole: role } : {}),
      ...(typeof outlineRaw['timeSpanGoal'] === 'string' && outlineRaw['timeSpanGoal'].trim()
        ? { timeSpanGoal: outlineRaw['timeSpanGoal'] }
        : {}),
      ...(flatTurns.length > 0 ? { turns: flatTurns } : {}),
      ...(nodes !== undefined && nodes.length > 0 ? { nodes } : {}),
    });
  });
  const statusRaw = typeof task['status'] === 'string' && VALID_TASK_STATUSES.has(task['status'])
    ? (task['status'] as ContinuationSessionState['status'])
    : 'paused';
  const restoredStatus: ContinuationSessionState['status'] =
    statusRaw === 'running' || statusRaw === 'stopping_after_inflight' ? 'paused' : statusRaw;
  return {
    sessionId: taskId,
    chatId: targetChatId,
    status: restoredStatus,
    ...(restoredStatus === 'paused' && (statusRaw === 'running' || statusRaw === 'stopping_after_inflight')
      ? { stopReason: 'manual' as const }
      : {}),
    currentStageIndex,
    currentTurnInStage,
    totalTurnsCompleted,
    maxStages: typeof task['maxStages'] === 'number' && Number.isFinite(task['maxStages'])
      ? Math.max(0, Math.trunc(task['maxStages']))
      : DEFAULT_MAX_CONTINUATION_STAGES,
    maxDurationMs: typeof task['maxDurationMs'] === 'number' && Number.isFinite(task['maxDurationMs'])
      ? Math.max(0, Math.trunc(task['maxDurationMs']))
      : DEFAULT_MAX_CONTINUATION_DURATION_MS,
    startedAt: typeof task['runStartedAt'] === 'number' && Number.isFinite(task['runStartedAt'])
      ? task['runStartedAt']
      : null,
    outlines,
    turnLogs: [],
  };
}

interface LegacyMaterialFold {
  readonly materials: readonly ContinuationMaterial[];
  readonly settledThroughIndex: number;
  readonly anchorFloorIndex: number;
}

/**
 * Folds master floor-anchored material frames (`_qrf_continuation_agent`)
 * in floor order into plain materials (P0-07): checkpoint snapshots replace
 * the fold, deltas upsert/remove by id honoring swipe identity when present.
 */
function foldLegacyMaterialFrames(
  chat: readonly unknown[],
  now: number,
): LegacyMaterialFold | null {
  const folded = new Map<string, Map<string, Record<string, unknown>>>();
  let userRequirements: string[] | null = null;
  let settledThroughIndex = -1;
  let anchorFloorIndex = -1;
  let anyFrame = false;

  const moduleMap = (moduleKey: string): Map<string, Record<string, unknown>> => {
    let map = folded.get(moduleKey);
    if (!map) {
      map = new Map<string, Record<string, unknown>>();
      folded.set(moduleKey, map);
    }
    return map;
  };
  const upsertRecords = (moduleKey: string, records: unknown): void => {
    if (!Array.isArray(records)) return;
    const map = moduleMap(moduleKey);
    for (const record of records) {
      if (!isRecord(record)) continue;
      const id = typeof record['id'] === 'string' && record['id'].trim() ? record['id'] : null;
      if (!id) continue;
      map.set(id, record);
    }
  };

  chat.forEach((message, index) => {
    if (!isRecord(message)) return;
    const frame = message[CONTINUATION_LEGACY_MODULE_FRAME_FIELD];
    if (!isRecord(frame)) return;
    const swipeId = typeof message['swipe_id'] === 'number' ? String(message['swipe_id']) : null;
    const checkpoint = isRecord(frame['checkpoint']) ? frame['checkpoint'] : null;
    const snapshot = checkpoint && isRecord(checkpoint['snapshot']) ? checkpoint['snapshot'] : null;
    if (snapshot) {
      anyFrame = true;
      anchorFloorIndex = index;
      for (const moduleKey of LEGACY_WRITABLE_MODULES) {
        folded.set(moduleKey, new Map<string, Record<string, unknown>>());
        upsertRecords(moduleKey, snapshot[moduleKey]);
      }
      if (Array.isArray(snapshot['userRequirements'])) {
        userRequirements = snapshot['userRequirements'].filter(
          (value): value is string => typeof value === 'string',
        );
      }
      if (typeof snapshot['settledThroughIndex'] === 'number' && Number.isFinite(snapshot['settledThroughIndex'])) {
        settledThroughIndex = Math.trunc(snapshot['settledThroughIndex']);
      }
    }
    const deltas = Array.isArray(frame['deltas']) ? frame['deltas'] : [];
    for (const deltaRaw of deltas) {
      if (!isRecord(deltaRaw)) continue;
      const deltaSwipe = typeof deltaRaw['swipeId'] === 'string' ? deltaRaw['swipeId'] : null;
      if (deltaSwipe !== null && swipeId !== null && deltaSwipe !== swipeId) continue;
      anyFrame = true;
      anchorFloorIndex = index;
      const writes = isRecord(deltaRaw['writes']) ? deltaRaw['writes'] : null;
      if (writes) {
        for (const moduleKey of LEGACY_WRITABLE_MODULES) upsertRecords(moduleKey, writes[moduleKey]);
      }
      const removed = isRecord(deltaRaw['removedIds']) ? deltaRaw['removedIds'] : null;
      if (removed) {
        for (const moduleKey of LEGACY_WRITABLE_MODULES) {
          const ids = removed[moduleKey];
          if (!Array.isArray(ids)) continue;
          const map = moduleMap(moduleKey);
          for (const id of ids) if (typeof id === 'string') map.delete(id);
        }
      }
      if (Array.isArray(deltaRaw['userRequirements'])) {
        userRequirements = deltaRaw['userRequirements'].filter(
          (value): value is string => typeof value === 'string',
        );
      }
      if (typeof deltaRaw['settledThroughIndex'] === 'number' && Number.isFinite(deltaRaw['settledThroughIndex'])) {
        settledThroughIndex = Math.trunc(deltaRaw['settledThroughIndex']);
      }
    }
  });

  if (!anyFrame) return null;
  // Assignments inside the forEach closure are invisible to narrowing.
  const finalUserRequirements = userRequirements as string[] | null;
  const materials: ContinuationMaterial[] = [];
  for (const moduleKey of LEGACY_WRITABLE_MODULES) {
    const records = Array.from(folded.get(moduleKey)?.values() ?? []);
    if (records.length === 0) continue;
    materials.push({
      id: `module:${moduleKey}`,
      moduleKey,
      title: `${moduleKey}（旧版迁移）`,
      content: JSON.stringify(records, null, 2),
      updatedAt: now,
    });
  }
  if (finalUserRequirements !== null && finalUserRequirements.length > 0) {
    materials.push({
      id: 'module:userRequirements',
      moduleKey: 'userRequirements',
      title: 'userRequirements（旧版迁移）',
      content: JSON.stringify(finalUserRequirements, null, 2),
      updatedAt: now,
    });
  }
  return {
    materials,
    settledThroughIndex: settledThroughIndex >= 0 ? settledThroughIndex : anchorFloorIndex,
    anchorFloorIndex,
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
  /** Per-chat settings sections from each chat's continuation envelope (CT-08). */
  private readonly perChatSettings = new Map<string, Record<string, unknown>>();
  /** Floor-anchored material waterlines per normalized chat scope (CT-28/P0-07). */
  private readonly materialAnchors = new Map<string, { settledThroughIndex: number }>();
  /** Live AbortControllers for outline planning / material repair per session (CT-05). */
  private readonly planningControllers = new Map<string, Set<AbortController>>();
  /** Handoff ledgers restored from the host envelope when the runner has none (CT-28). */
  private readonly persistedHandoffs = new Map<string, unknown>();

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

  private static normalizeChatScope(chatId: string | null | undefined): string {
    return chatId?.trim() || '__default__';
  }

  /**
   * Legacy global continuation settings copy (master `continuationGlobalSettings`
   * on the global settings object), tolerated from the profile sections or the
   * host extension settings. Used as a fallback layer under per-chat settings.
   */
  private readLegacyGlobalContinuationSettings(): Record<string, unknown> | null {
    const sections = this.settings?.getActiveProfile().sections;
    const fromSections = isRecord(sections) ? sections['continuationGlobalSettings'] : undefined;
    if (isRecord(fromSections)) return { ...fromSections };
    const extensionSettings = this.host?.getExtensionSettings?.();
    const fromExtension = isRecord(extensionSettings)
      ? extensionSettings['continuationGlobalSettings']
      : undefined;
    if (isRecord(fromExtension)) return { ...fromExtension };
    return null;
  }

  /**
   * Effective settings section for a chat (CT-08): profile section (global
   * layer) <- legacy global copy <- that chat's own envelope section.
   * Changing Chat A therefore never overwrites Chat B.
   */
  private resolveSettingsSection(chatId?: string | null): Record<string, unknown> {
    const profile = this.settings?.getActiveProfile();
    const profileSectionRaw = isRecord(profile?.sections)
      ? profile.sections[CONTINUATION_SETTINGS_SECTION]
      : undefined;
    let merged: Record<string, unknown> = isRecord(profileSectionRaw) ? { ...profileSectionRaw } : {};
    const globalCopy = this.readLegacyGlobalContinuationSettings();
    if (globalCopy) merged = { ...merged, ...globalCopy };
    const scope = ContinuationDomainService.normalizeChatScope(
      chatId !== undefined ? chatId : this.host?.getChatId(),
    );
    const perChat = this.perChatSettings.get(scope);
    if (perChat) merged = { ...merged, ...perChat };
    return merged;
  }

  getRuntimeConfig(chatId?: string | null): ContinuationRuntimeConfig {
    return readContinuationConfig(this.resolveSettingsSection(chatId));
  }

  /** Dynamic settings getter: every call re-resolves the effective config. */
  getSettings(chatId?: string | null): ContinuationRuntimeConfig {
    return this.getRuntimeConfig(chatId);
  }

  /**
   * Replaces/merges one chat's continuation settings section and persists it
   * into that chat's envelope only (CT-08 isolation).
   */
  updateChatContinuationSettings(
    chatId: string | null,
    section: Readonly<Record<string, unknown>>,
  ): ContinuationRuntimeConfig {
    const scope = ContinuationDomainService.normalizeChatScope(chatId);
    const current = this.perChatSettings.get(scope) ?? {};
    this.perChatSettings.set(scope, { ...current, ...section });
    void this.schedulePersist(chatId);
    return this.getRuntimeConfig(chatId);
  }

  resolveAgentPresetId(agentKey = 'outline', chatId?: string | null): string | undefined {
    const cfg = this.getRuntimeConfig(chatId);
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
    const cfg = this.getRuntimeConfig(resolvedChatId);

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

  /**
   * User-facing material save with schema + revision-conflict protection
   * (CT-24): structured modules must carry a JSON array; when the caller
   * supplies the revision it saw while editing, a concurrent Agent write
   * in the meantime yields a conflict error instead of a silent overwrite.
   */
  saveUserMaterial(
    material: ContinuationMaterial,
    options?: { readonly chatId?: string | null; readonly expectedRevision?: number },
  ): { readonly ok: boolean; readonly revision: number; readonly error?: string } {
    const resolvedChat = options?.chatId !== undefined ? options.chatId : this.getCurrentChatScope();
    const moduleKey = material.moduleKey.trim();
    const currentRevision = this.materialStore.getModuleRevision(moduleKey, resolvedChat);
    if (options?.expectedRevision !== undefined && options.expectedRevision !== currentRevision) {
      return {
        ok: false,
        revision: currentRevision,
        error: `资料模块「${moduleKey}」已在编辑期间被更新（当前 revision ${currentRevision}，基线 ${options.expectedRevision}），请刷新后重新编辑，避免覆盖新内容。`,
      };
    }
    const structuredModules: ReadonlySet<string> = new Set([
      'hooks', 'infoGap', 'constraints', 'storyArc', 'chronology', 'webRefs', 'userRequirements',
    ]);
    const content = material.content.trim();
    if (!content) {
      return { ok: false, revision: currentRevision, error: '资料内容不能为空。' };
    }
    if (structuredModules.has(moduleKey)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
      } catch {
        return { ok: false, revision: currentRevision, error: `资料模块「${moduleKey}」内容必须是 JSON 数组。` };
      }
      if (!Array.isArray(parsed)) {
        return { ok: false, revision: currentRevision, error: `资料模块「${moduleKey}」内容必须是 JSON 数组。` };
      }
      if (moduleKey === 'userRequirements') {
        if (!parsed.every((entry) => typeof entry === 'string')) {
          return { ok: false, revision: currentRevision, error: 'userRequirements 必须是字符串数组。' };
        }
      } else if (!parsed.every((entry) => isRecord(entry))) {
        return { ok: false, revision: currentRevision, error: `资料模块「${moduleKey}」条目必须是对象。` };
      }
    }
    this.upsertMaterial(material, resolvedChat);
    return { ok: true, revision: this.materialStore.getModuleRevision(moduleKey, resolvedChat) };
  }

  /**
   * Registers an AbortController for an in-flight planning/repair call so
   * `stop()`/`pause()` can cancel it immediately (CT-05). The returned
   * signal also follows the caller-supplied external signal when present.
   */
  private registerPlanningController(
    sessionId: string,
    externalSignal?: AbortSignal,
  ): { readonly signal: AbortSignal; readonly cleanup: () => void } {
    const controller = new AbortController();
    let set = this.planningControllers.get(sessionId);
    if (!set) {
      set = new Set<AbortController>();
      this.planningControllers.set(sessionId, set);
    }
    set.add(controller);
    const onExternalAbort = (): void => {
      if (!controller.signal.aborted) controller.abort(externalSignal?.reason);
    };
    if (externalSignal) {
      if (externalSignal.aborted) onExternalAbort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    return {
      signal: controller.signal,
      cleanup: () => {
        if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
        const current = this.planningControllers.get(sessionId);
        if (current) {
          current.delete(controller);
          if (current.size === 0) this.planningControllers.delete(sessionId);
        }
      },
    };
  }

  private abortPlanningControllers(sessionId: string): void {
    const set = this.planningControllers.get(sessionId);
    if (!set) return;
    for (const controller of Array.from(set)) {
      if (!controller.signal.aborted) controller.abort(new Error('Continuation planning stopped'));
    }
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

  /** Whether a host chat message is a real AI floor (not user/system/tool). */
  private static isAiFloor(message: unknown): boolean {
    if (!isRecord(message)) return false;
    if (message['is_system'] === true) return false;
    if (message['is_user'] === true) return false;
    if (message['role'] === 'assistant') return true;
    if (message['role'] === 'user' || message['role'] === 'system') return false;
    return message['is_user'] === false;
  }

  private static lastAiFloorIndexOf(chat: readonly unknown[]): number {
    for (let index = chat.length - 1; index >= 0; index -= 1) {
      if (ContinuationDomainService.isAiFloor(chat[index])) return index;
    }
    return -1;
  }

  /**
   * Recomputes the material waterline for a chat from real floors: advances
   * to the last AI floor on persist, and rolls back (clamps) when floors
   * were deleted/swiped/regenerated so settledThroughIndex never points
   * past a vanished floor (P0-07). Never hardcodes -1 over real floors.
   */
  private refreshMaterialAnchor(
    chatId: string | null | undefined,
    chat?: readonly unknown[],
  ): { settledThroughIndex: number; lastAiFloorIndex: number } {
    const scope = ContinuationDomainService.normalizeChatScope(chatId);
    const messages = chat ?? this.host?.getChat() ?? [];
    const lastAiFloorIndex = ContinuationDomainService.lastAiFloorIndexOf(messages);
    // Advance to the last surviving AI floor; when floors were deleted the
    // last AI index shrinks, which is exactly the rollback clamp.
    const settledThroughIndex = lastAiFloorIndex;
    this.materialAnchors.set(scope, { settledThroughIndex });
    return { settledThroughIndex, lastAiFloorIndex };
  }

  /** Real floor-anchor diagnostics for the materials UI (P0-07). */
  getMaterialsDiagnostics(chatId?: string | null): ContinuationMaterialsDiagnostics {
    const resolvedChat = chatId !== undefined ? chatId : this.getCurrentChatScope();
    const scope = ContinuationDomainService.normalizeChatScope(resolvedChat);
    const chat = this.host?.getChat() ?? [];
    const lastAiFloorIndex = ContinuationDomainService.lastAiFloorIndexOf(chat);
    const stored = this.materialAnchors.get(scope)?.settledThroughIndex ?? -1;
    // A waterline past the last surviving AI floor is stale (floors deleted):
    // report the clamped value so the UI never shows a phantom anchor.
    const settledThroughIndex = Math.min(stored, Math.max(lastAiFloorIndex, -1));
    return {
      chatId: resolvedChat,
      settledThroughIndex,
      anchorFloorIndex: settledThroughIndex,
      lastAiFloorIndex,
      floorCount: chat.length,
    };
  }

  /**
   * Called when host floors may have changed (delete/swipe/regenerate):
   * rolls the material waterline back to the last surviving AI floor.
   */
  handleChatFloorsChanged(chatId?: string | null): ContinuationMaterialsDiagnostics {
    const resolvedChat = chatId !== undefined ? chatId : this.getCurrentChatScope();
    const scope = ContinuationDomainService.normalizeChatScope(resolvedChat);
    this.materialAnchors.delete(scope);
    this.refreshMaterialAnchor(resolvedChat);
    const diagnostics = this.getMaterialsDiagnostics(resolvedChat);
    this.notifyMaterialChange(resolvedChat);
    return diagnostics;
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
    const handoffBySession: Record<string, unknown> = {};
    for (const session of scopedSessions) {
      const origin = this.originInstructions.get(session.sessionId);
      if (origin) originInstructions[session.sessionId] = origin;
      sessionRevisions[session.sessionId] = this.sessionRevisions.get(session.sessionId) ?? 1;
      const ledger = this.runner.getHandoffLedger(session.sessionId);
      if (ledger) {
        try {
          // CT-28: handoff rides in the host envelope (JSON round-trip safe).
          handoffBySession[session.sessionId] = JSON.parse(JSON.stringify(ledger)) as unknown;
        } catch {
          handoffBySession[session.sessionId] = this.persistedHandoffs.get(session.sessionId) ?? null;
        }
      } else {
        const restored = this.persistedHandoffs.get(session.sessionId);
        if (restored !== undefined) handoffBySession[session.sessionId] = restored;
      }
    }

    const scopeKey = ContinuationDomainService.normalizeChatScope(targetChatId);
    const anchor = this.refreshMaterialAnchor(targetChatId, chat);
    const pendingSnapshot = this.materialStore.buildSnapshot(
      [...DEFAULT_CONTINUATION_MATERIAL_MODULES],
      targetChatId,
    );
    const perChatSection = this.perChatSettings.get(scopeKey);
    const payload: PersistedContinuationPayload = {
      version: 1,
      sessions: scopedSessions,
      materials: scopedMaterials,
      savedAt: this.clock.now(),
      originInstructions,
      sessionRevisions,
      ...(perChatSection
        ? {
            settingsByChat: { [scopeKey]: perChatSection },
            settings: perChatSection,
          }
        : {}),
      materialRevisions: this.materialStore.getRevisions(targetChatId),
      settledThroughIndex: anchor.settledThroughIndex,
      pendingFixes: pendingSnapshot.pendingFixes,
      ...(Object.keys(handoffBySession).length > 0 ? { handoffBySession } : {}),
    };

    const firstMsg = chat[0]!;
    const hadPreviousValue = isRecord(firstMsg.extra)
      && Object.prototype.hasOwnProperty.call(firstMsg.extra, CONTINUATION_CHAT_EXTRA_KEY);
    const previousValue = isRecord(firstMsg.extra) ? firstMsg.extra[CONTINUATION_CHAT_EXTRA_KEY] : undefined;
    const existingExtra = isRecord(firstMsg.extra) ? { ...firstMsg.extra } : {};
    existingExtra[CONTINUATION_CHAT_EXTRA_KEY] = payload;
    const updatedMessages = chat.slice();
    updatedMessages[0] = { ...firstMsg, extra: existingExtra };

    // Transactional host persistence (master replaceWithinQueue semantics):
    // mutate the first floor only after the chat identity checks pass, and
    // roll the in-memory chat back if saveChat() fails (CT-28).
    let mutated = false;
    try {
      const ok = await this.host.setChatMessages(updatedMessages);
      if (!ok) return false;
      mutated = true;
      const saved = await this.host.saveChat();
      if (!saved) throw new Error('host.saveChat() reported failure');
      return true;
    } catch (error) {
      this.logger.warn('[continuation] persistToHost failed, rolling back first-floor mutation:', error);
      if (mutated) {
        const rollbackExtra = isRecord(firstMsg.extra) ? { ...firstMsg.extra } : {};
        if (hadPreviousValue) rollbackExtra[CONTINUATION_CHAT_EXTRA_KEY] = previousValue;
        else delete rollbackExtra[CONTINUATION_CHAT_EXTRA_KEY];
        const rolledBack = chat.slice();
        rolledBack[0] = { ...firstMsg, extra: rollbackExtra };
        try {
          await this.host.setChatMessages(rolledBack);
          await this.host.saveChat();
        } catch (rollbackError) {
          this.logger.warn('[continuation] persist rollback failed:', rollbackError);
        }
      }
      return false;
    }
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
    const targetChatId = this.getCurrentChatScope(chatId);
    const scopeKey = ContinuationDomainService.normalizeChatScope(targetChatId);
    const extra = chat[0]?.extra;
    const raw = isRecord(extra) ? extra[CONTINUATION_CHAT_EXTRA_KEY] : undefined;
    const payload: Record<string, unknown> | null = isRecord(raw) ? raw : null;

    // Replace only this chat's scope; other chats' sessions stay untouched.
    for (const [sessionId, session] of Array.from(this.sessions.entries())) {
      if (session.chatId === targetChatId) {
        this.sessions.delete(sessionId);
        this.sessionRevisions.delete(sessionId);
        this.originInstructions.delete(sessionId);
      }
    }

    let sessionsLoaded = 0;
    let materialsLoaded = 0;
    const loadedIds: string[] = [];

    if (payload) {
      // Version compatibility: accept v1 payloads (and legacy payloads that
      // carry sessions/materials without an explicit version).
      const version = payload['version'];
      if (version !== 1 && version !== undefined && version !== '1') {
        this.logger.warn(`[continuation] unsupported persisted version: ${String(version)}`);
      } else {
        if (Array.isArray(payload['sessions'])) {
          for (const item of payload['sessions']) {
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

        const revisionsRaw = isRecord(payload['sessionRevisions']) ? payload['sessionRevisions'] : {};
        const originsRaw = isRecord(payload['originInstructions']) ? payload['originInstructions'] : {};
        for (const sessionId of loadedIds) {
          const rev = Number(revisionsRaw[sessionId]);
          this.sessionRevisions.set(sessionId, Number.isFinite(rev) && rev >= 1 ? Math.trunc(rev) : 1);
          const origin = originsRaw[sessionId];
          if (typeof origin === 'string' && origin.trim()) this.originInstructions.set(sessionId, origin);
        }

        if (Array.isArray(payload['materials'])) {
          const validMaterials = payload['materials'].filter(
            (m): m is ContinuationMaterial => isRecord(m) && typeof m['id'] === 'string' && typeof m['moduleKey'] === 'string',
          );
          this.materialStore.importSnapshot(targetChatId, validMaterials);
          materialsLoaded = validMaterials.length;
        }

        // CT-08/CT-28 envelope extras: per-chat settings, material anchor,
        // pending fixes and handoff ledgers ride in the same payload.
        const settingsByChat = isRecord(payload['settingsByChat']) ? payload['settingsByChat'] : null;
        const byChatSection = settingsByChat && isRecord(settingsByChat[scopeKey])
          ? settingsByChat[scopeKey]
          : null;
        const compatSection = isRecord(payload['settings']) ? payload['settings'] : null;
        const section = byChatSection ?? compatSection;
        if (section) this.perChatSettings.set(scopeKey, { ...section });
        if (typeof payload['settledThroughIndex'] === 'number' && Number.isFinite(payload['settledThroughIndex'])) {
          this.materialAnchors.set(scopeKey, {
            settledThroughIndex: Math.trunc(payload['settledThroughIndex']),
          });
        }
        const handoffsRaw = isRecord(payload['handoffBySession']) ? payload['handoffBySession'] : null;
        if (handoffsRaw) {
          for (const [handoffSessionId, handoff] of Object.entries(handoffsRaw)) {
            this.persistedHandoffs.set(handoffSessionId, handoff);
          }
        }
      }
    }

    // ── Legacy migration (P0-07): master first-floor envelope ─────────────
    // `_qrf_continuation` on floor 0 (or in its extra) carries
    // {settings, activeTask}; settings become this chat's envelope section
    // (global copy fallback stays underneath) and activeTask becomes a session.
    if (sessionsLoaded === 0 || materialsLoaded === 0) {
      const first = chat[0];
      const legacyRaw = (isRecord(first) ? first[CONTINUATION_LEGACY_FIRST_FLOOR_FIELD] : undefined)
        ?? (isRecord(extra) ? extra[CONTINUATION_LEGACY_FIRST_FLOOR_FIELD] : undefined);
      if (isRecord(legacyRaw)) {
        if (isRecord(legacyRaw['settings']) && !this.perChatSettings.has(scopeKey)) {
          this.perChatSettings.set(scopeKey, { ...legacyRaw['settings'] });
        }
        if (sessionsLoaded === 0) {
          const migrated = migrateLegacyMasterEnvelopeToSession(legacyRaw, targetChatId);
          if (migrated) {
            this.sessions.set(migrated.sessionId, cloneSession(migrated));
            this.sessionRevisions.set(migrated.sessionId, 1);
            const origin = isRecord(legacyRaw['activeTask'])
              ? legacyRaw['activeTask']['originInstruction']
              : null;
            if (typeof origin === 'string' && origin.trim()) {
              this.originInstructions.set(migrated.sessionId, origin.trim());
            }
            loadedIds.push(migrated.sessionId);
            sessionsLoaded += 1;
          }
        }
      }
    }

    // ── Legacy floor-anchored material frames ─────────────────────────────
    if (materialsLoaded === 0) {
      const fold = foldLegacyMaterialFrames(chat, this.clock.now());
      if (fold && fold.materials.length > 0) {
        // Merge into (not replace) any already-imported materials.
        for (const material of fold.materials) this.materialStore.upsert(material, targetChatId);
        materialsLoaded = fold.materials.length;
        this.materialAnchors.set(scopeKey, { settledThroughIndex: fold.settledThroughIndex });
      }
    }

    // Anchor the waterline to real floors when nothing restored it.
    if (!this.materialAnchors.has(scopeKey)) {
      this.refreshMaterialAnchor(targetChatId, chat);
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
    const cfg = this.getRuntimeConfig(session.chatId);
    const presetId = this.resolveAgentPresetId('materials', session.chatId);
    // CT-05: repair work is cancellable via stop()/pause().
    const registered = this.registerPlanningController(sessionId, signal);
    const effectiveSignal = registered.signal;

    // CT-24: role-specific V39 prompt per module (master repair path routes
    // each module through its owning sub-agent's prompt + schema contract).
    const roleByModule: Readonly<Record<string, ContinuationAgentRoleKeyV39>> = {
      hooks: 'maintainer',
      infoGap: 'maintainer',
      chronology: 'maintainer',
      storyArc: 'arcArchitect',
      webRefs: 'webResearcher',
      constraints: 'main',
      userRequirements: 'main',
    };
    const schemaHintByModule: Readonly<Record<string, string>> = {
      hooks: '输出 JSON 数组，条目含 id、summary、status（planted/reinforced/misled/partially_paid/paid/abandoned）、importance（high/mid/low）。',
      infoGap: '输出 JSON 数组，条目含 id 与 revealStatus（unrevealed/partial/revealed）及知晓状态。',
      chronology: '输出 JSON 数组，条目含 id、summary 与故事时间事实。',
      storyArc: '输出 JSON 数组，条目含 id、title、goal；volume 须声明 narrativeRole 与阶段范围。',
      webRefs: '输出 JSON 数组，条目含 title、tags、brief 与来源引用。',
      constraints: '输出 JSON 数组，条目含 id 与约束正文。',
      userRequirements: '输出 JSON 字符串数组（每条为一条用户要求）。',
    };

    try {
    for (const moduleKey of uniqueKeys) {
      if (effectiveSignal.aborted) break;
      const existing = this.materialStore.list(moduleKey, session.chatId);
      if (existing.some(m => isContinuationMaterialContentComplete(m.content))) {
        continue;
      }
      // Revision guard (CT-24): remember the revision before the AI call;
      // a concurrent Agent write during the call turns this repair into a
      // conflict instead of silently overwriting the newer content.
      const revisionBefore = this.materialStore.getModuleRevision(moduleKey, session.chatId);

      const roleKey = roleByModule[moduleKey];
      const customPrompt = cfg.agentPrompts[moduleKey]?.trim();
      const rolePrompt = roleKey ? cfg.agentPrompts[roleKey]?.trim() : undefined;
      const systemContent = customPrompt
        || (rolePrompt
          ? `${rolePrompt}\n\n【本次定向补足】模块「${moduleKey}」缺少完整内容，请只补足该模块，不要改写其它模块。${schemaHintByModule[moduleKey] ?? ''}`
          : `请为智能续写补足资料模块「${moduleKey}」，直接输出清晰可用的设定/素材正文。${schemaHintByModule[moduleKey] ?? ''}`);
      const outlineSummary = session.outlines
        .map(o => `阶段${o.stageIndex}: ${o.title} — ${o.goal}`)
        .join('\n');
      const existingSnippet = existing
        .map((m) => m.content.trim())
        .filter(Boolean)
        .join('\n')
        .slice(0, 2000);
      const recentTurns = session.turnLogs
        .slice(-3)
        .map((entry) => entry.generatedSummary?.trim() || entry.instruction.trim())
        .filter(Boolean)
        .join('\n');

      try {
        const result = await this.aiGateway.complete({
          namespace: `cont-${sessionId}`,
          role: 'continuation',
          ...(presetId ? { presetId } : {}),
          messages: [
            {
              role: 'system',
              content: systemContent,
            },
            {
              role: 'user',
              content: [
                outlineSummary ? `当前大纲：\n${outlineSummary}` : '',
                existingSnippet ? `该模块现有残缺内容（参考勿照抄）：\n${existingSnippet}` : '',
                recentTurns ? `最近已完成轮次：\n${recentTurns}` : '',
                `请补足模块：${moduleKey}`,
              ].filter(Boolean).join('\n\n'),
            },
          ],
          signal: effectiveSignal,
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
        // CT-24 revision guard: refuse to overwrite a concurrent Agent write.
        const revisionAfter = this.materialStore.getModuleRevision(moduleKey, session.chatId);
        if (revisionAfter !== revisionBefore) {
          this.logger.warn(
            `[continuation] repairPendingMaterials(${moduleKey}) revision conflict (${revisionBefore} -> ${revisionAfter}); keeping newer content`,
          );
          failed.push(moduleKey);
          continue;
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
        if (effectiveSignal.aborted) break;
        this.logger.warn(`[continuation] repairPendingMaterials(${moduleKey}) failed:`, error);
        failed.push(moduleKey);
      }
    }
    } finally {
      registered.cleanup();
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

    const cfg = this.getRuntimeConfig(session.chatId);
    const presetId = this.resolveAgentPresetId('outline', session.chatId);
    // CT-05: planning is cancellable via stop()/pause().
    const registered = this.registerPlanningController(sessionId, signal);

    // V39 pacing context (CT-19/#19): computed strictly from COMPLETED
    // turns (master resolveStageOutlinePacingContext_ACU) — unexecuted
    // planned turns never inflate the streak or the previous tempo.
    const pacingContext = this.computeCompletedPacingContext(session, session.outlines.length);

    try {
      const outline = await planContinuationStageOutline({
        sessionId,
        stageIndex,
        prompt,
        ...(materialsText !== undefined ? { materialsText } : {}),
        ...(cfg.outlinePrompt.trim() ? { outlinePrompt: cfg.outlinePrompt } : {}),
        ...(presetId ? { presetId } : {}),
        aiGateway: this.aiGateway,
        signal: registered.signal,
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
        // P0-06: with outlinePreview off the planned stage is auto-accepted
        // (session ready in `paused`) instead of blocking on manual confirm;
        // a running session keeps running on its existing stages.
        const nextStatus = current.status === 'running' || current.status === 'stopping_after_inflight'
          ? current.status
          : cfg.outlinePreview
            ? 'awaiting_outline_review'
            : 'paused';
        const nextSession: ContinuationSessionState = {
          ...current,
          status: nextStatus,
          outlines: [...current.outlines, cloneOutline(planned)],
        };
        // Successful planning recovers the session from a prior
        // outline_validation_failed diagnosis (CT-20).
        const { stopReason: _clearedStopReason, lastError: _clearedLastError, ...recovered } = nextSession;
        void _clearedStopReason;
        void _clearedLastError;
        this.sessions.set(sessionId, recovered);
        this.bumpSessionRevision(sessionId);
        void this.schedulePersist(current.chatId);
        this.notifyStateChange(recovered);
      }

      return cloneOutline(planned);
    } catch (error) {
      if (error instanceof OutlineValidationError) {
        // CT-20: persist the failure diagnosis so a reload preserves it and
        // the user can recover by replanning instead of seeing a clean slate.
        this.persistOutlineValidationFailure(sessionId, error);
      }
      throw error;
    } finally {
      registered.cleanup();
    }
  }

  /** Completed-turn count frozen into a stage position (master completedTurns). */
  private completedTurnsForStage(session: ContinuationSessionState, stagePosition: number): number {
    const outline = session.outlines[stagePosition];
    if (!outline) return 0;
    if (stagePosition < session.currentStageIndex) {
      return Math.max(0, outline.targetTurns);
    }
    if (stagePosition === session.currentStageIndex) {
      return Math.max(0, Math.min(session.currentTurnInStage, outline.targetTurns));
    }
    return 0;
  }

  /**
   * Cross-stage pacing context from COMPLETED turns only (CT-19 /
   * master outline-schema 482-512): previous tempo is the stage before
   * `targetStageIndex`; the pressure streak counts trailing
   * pressure/turn pacings over the concatenated completed history
   * (including the current stage's completed prefix), never over
   * unexecuted planned turns.
   */
  private computeCompletedPacingContext(
    session: ContinuationSessionState,
    targetStageIndex: number,
  ): StageOutlinePacingContext {
    let previousTempo: StageTempo | null = null;
    const previous = session.outlines[Math.min(Math.max(targetStageIndex - 1, 0), session.outlines.length - 1)];
    if (previous && targetStageIndex > 0) {
      const rich = previous as RichStageOutline;
      const tempo = rich.tempo ?? rich.stageTempo;
      if (tempo === 'buildup' || tempo === 'mixed' || tempo === 'surge' || tempo === 'aftermath') {
        previousTempo = tempo;
      }
    }
    const historyPacings: string[] = [];
    session.outlines.forEach((outline, position) => {
      const completed = this.completedTurnsForStage(session, position);
      if (completed <= 0) return;
      const turns = listOutlineTurns(outline);
      for (const turn of turns.slice(0, completed)) {
        historyPacings.push(typeof turn.pacing === 'string' ? turn.pacing : '');
      }
    });
    let leadingPressureStreak = 0;
    for (let index = historyPacings.length - 1; index >= 0; index -= 1) {
      const pacing = historyPacings[index];
      if (pacing === 'pressure' || pacing === 'turn') leadingPressureStreak += 1;
      else break;
    }
    return { previousTempo, leadingPressureStreak };
  }

  /** Persists + notifies an outline validation failure (CT-20). */
  private persistOutlineValidationFailure(sessionId: string, error: OutlineValidationError): void {
    const current = this.sessions.get(sessionId);
    if (!current) return;
    const failed: ContinuationSessionState = {
      ...current,
      status: 'paused',
      stopReason: 'outline_validation_failed',
      lastError: error.message,
    };
    this.sessions.set(sessionId, failed);
    this.bumpSessionRevision(sessionId);
    void this.schedulePersist(current.chatId);
    this.notifyStateChange(failed);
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

    // CT-18 edit guards (master replaceActiveOutline / commitEditedOutline):
    // a running loop owns the outline; terminal sessions cannot be edited
    // back to life; completed stages and the completed prefix of the
    // current stage (including the turn under execution) are frozen.
    if (session.status === 'running' || session.status === 'stopping_after_inflight' || this.activeRunPromises.has(sessionId)) {
      throw new Error('Continuation session is running; pause it before editing the outline');
    }
    if (session.status === 'completed' || session.status === 'abandoned') {
      throw new Error(`Continuation session "${sessionId}" is ${session.status}; its outlines are frozen`);
    }

    const cloned = cloneOutline(outline);
    const existingIndex = session.outlines.findIndex(item => item.stageIndex === cloned.stageIndex);
    const targetPosition = existingIndex >= 0
      ? existingIndex
      : (session.currentStageIndex >= 0 && session.currentStageIndex < session.outlines.length
        ? session.currentStageIndex
        : -1);
    if (targetPosition >= 0) {
      if (targetPosition < session.currentStageIndex) {
        throw new Error('Completed stages are frozen and cannot be edited');
      }
      const stored = session.outlines[targetPosition]!;
      const completedTurns = targetPosition === session.currentStageIndex
        ? Math.max(0, Math.min(session.currentTurnInStage, stored.targetTurns))
        : 0;
      if (completedTurns > 0) {
        const storedTurns = listOutlineTurns(stored);
        const candidateTurns = listOutlineTurns(cloned);
        const prefixLength = Math.min(completedTurns, storedTurns.length, candidateTurns.length);
        for (let index = 0; index < prefixLength; index += 1) {
          const before = storedTurns[index]!;
          const after = candidateTurns[index]!;
          if (
            before.goal !== after.goal
            || before.pacing !== after.pacing
            || before.function !== after.function
            || before.mainlineDelta !== after.mainlineDelta
            || before.timeAdvance !== after.timeAdvance
            || before.timeAnchor !== after.timeAnchor
          ) {
            throw new Error('Completed turns are frozen and cannot be edited');
          }
        }
        if (candidateTurns.length < storedTurns.length && candidateTurns.length <= completedTurns) {
          throw new Error('The turn currently being executed cannot be deleted from the outline');
        }
        if (stored.beats.length > 0 && cloned.beats.length <= completedTurns && stored.targetTurns > completedTurns) {
          throw new Error('The turn currently being executed cannot be deleted from the outline');
        }
      }
      if (stored.status === 'completed') {
        throw new Error('Completed stages are frozen and cannot be edited');
      }
    }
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
    // CT-18: confirming must never resurrect a terminal session into
    // `paused` (master acceptOutline requires a live awaiting-review task).
    if (session.status === 'completed' || session.status === 'abandoned') {
      throw new Error(
        `Continuation session "${sessionId}" is ${session.status}; submit a follow-up instruction to start a new stage instead of approving its outline`,
      );
    }
    if (session.status === 'running' || session.status === 'stopping_after_inflight') {
      throw new Error('Continuation session is running; its outline is already accepted');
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

  /**
   * Runs the session, then (P0-06/CT-16) automatically plans and continues
   * subsequent stages while `autoNextStage` is on, the per-run automatic
   * cap (`maxAutomaticStages`) and the total stage cap allow it, and an
   * origin instruction exists to plan from. Settings are re-resolved for
   * every auto-planned stage, so mid-run edits apply from the next stage.
   * With `outlinePreview` on, an auto-planned stage stops for confirmation.
   */
  async startOrResume(
    sessionId: string,
    turnExecutor: ContinuationTurnExecutor,
    signal?: AbortSignal,
    options?: StartOrResumeContinuationOptions,
  ): Promise<ContinuationSessionState> {
    let current = await this.runSessionOnce(sessionId, turnExecutor, signal, options);
    let automaticStagesThisCall = 0;
    while (current.status === 'completed') {
      if (signal?.aborted) break;
      const cfg = this.getRuntimeConfig(current.chatId);
      if (!cfg.autoNextStage) break;
      if (cfg.maxAutomaticStages > 0 && automaticStagesThisCall >= cfg.maxAutomaticStages) {
        this.setStageLimitPause(sessionId, current);
        return this.getSession(sessionId) ?? current;
      }
      if (current.maxStages > 0 && current.outlines.length >= current.maxStages) {
        this.setStageLimitPause(sessionId, current);
        return this.getSession(sessionId) ?? current;
      }
      const origin = this.originInstructions.get(sessionId)?.trim() ?? '';
      if (!origin) break;
      // Completion is terminal for the runner; clear it so planning and the
      // next run can proceed on the same session (no disconnected session).
      const reopened: ContinuationSessionState = {
        ...current,
        status: 'paused',
        currentStageIndex: current.outlines.length,
        currentTurnInStage: 0,
      };
      const { stopReason: _dropStop, lastError: _dropError, ...reopenedClean } = reopened;
      void _dropStop;
      void _dropError;
      this.sessions.set(sessionId, reopenedClean);
      try {
        await this.planStageOutline(sessionId, origin, signal);
      } catch (error) {
        if (signal?.aborted) break;
        this.logger.warn(`[continuation] auto-next-stage planning failed for ${sessionId}:`, error);
        const recovered = this.getSession(sessionId);
        return recovered ?? current;
      }
      automaticStagesThisCall += 1;
      const planned = this.getSession(sessionId);
      if (!planned) return current;
      if (cfg.outlinePreview) {
        // Auto-planned stage waits for manual confirmation (master parity).
        return planned;
      }
      this.approveOutline(sessionId);
      current = await this.runSessionOnce(sessionId, turnExecutor, signal, options);
    }
    return current;
  }

  private setStageLimitPause(sessionId: string, current: ContinuationSessionState): void {
    const paused: ContinuationSessionState = {
      ...current,
      status: 'paused',
      stopReason: 'stage_limit_reached',
    };
    this.sessions.set(sessionId, cloneSession(paused));
    this.notifyStateChange(paused);
    void this.schedulePersist(current.chatId);
  }

  private async runSessionOnce(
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

    // Settings resolve per run (CT-09 hot settings): agent prompts ride a
    // live getter proxy so mid-run prompt edits apply on the next turn;
    // numeric budgets/retries refresh at each run/stage boundary (the
    // auto-next loop above re-resolves them per stage).
    const cfg = this.getRuntimeConfig(session.chatId);
    const liveAgentPrompts: Record<string, string> = new Proxy({}, {
      get: (_target, prop) => {
        if (typeof prop !== 'string') return undefined;
        return this.getRuntimeConfig(session.chatId).agentPrompts[prop];
      },
      has: (_target, prop) =>
        typeof prop === 'string' && prop in this.getRuntimeConfig(session.chatId).agentPrompts,
      ownKeys: () => Object.keys(this.getRuntimeConfig(session.chatId).agentPrompts),
      getOwnPropertyDescriptor: (_target, prop) => {
        if (typeof prop !== 'string') return undefined;
        const value = this.getRuntimeConfig(session.chatId).agentPrompts[prop];
        return value === undefined
          ? undefined
          : { value, enumerable: true, configurable: true, writable: true };
      },
    });
    const clearGenAtStart = this.clearGeneration;
    const runPromise = this.runner.run({
      session,
      turnExecutor,
      ...(signal !== undefined ? { signal } : {}),
      maxRetriesPerTurn: this.configuredMaxRetriesPerTurn ?? cfg.generationRetryLimit,
      internalAiRetryLimit: cfg.internalAiRetryLimit,
      agentPrompts: liveAgentPrompts,
      finalReview: { enabled: cfg.finalReview.enabled, reviseLimit: cfg.workflow.reviseLimit },
      workflow: {
        autoFixEnabled: cfg.workflow.autoFixEnabled,
        autoFixMaxAttempts: cfg.workflow.autoFixMaxAttempts,
        reviseLimit: cfg.workflow.reviseLimit,
      },
      historyTokenBudget: cfg.agentHistoryTokenBudget,
      // CT-19: maxConsecutivePressureTurns is a PLANNING pacing cap only
      // (enforced in planStageOutline); it must not double as the runner's
      // runtime retry-pressure counter, so it is deliberately not passed.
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
      const cfg = this.getRuntimeConfig(session.chatId);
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
      if (result.ok) {
        return result.output !== undefined ? { ok: true, output: result.output } : { ok: true };
      }
      if (result.stoppedByUser) {
        return {
          ok: false,
          error: result.error ?? 'Host generation stopped by user',
          stoppedByUser: true,
        };
      }
      return {
        ok: false,
        error: result.error ?? 'Host generation turn failed',
        nonRetryable: result.nonRetryable !== false,
      };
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

  /** Whether the stage at `position` has no remaining turns to execute. */
  private isStageFullyCompleted(session: ContinuationSessionState, position: number): boolean {
    const outline = session.outlines[position];
    if (!outline) return false;
    if (outline.status === 'completed') return true;
    return this.completedTurnsForStage(session, position) >= Math.max(1, outline.targetTurns);
  }

  /**
   * Revises the CURRENT active stage's remaining turns in place (CT-16):
   * the completed prefix is preserved verbatim, only unexecuted turns are
   * replanned. The session status follows the outlinePreview setting.
   */
  private async planRevisedCurrentStage(
    sessionId: string,
    instruction: string,
    signal?: AbortSignal,
  ): Promise<StageOutline> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }
    const position = session.currentStageIndex;
    const old = session.outlines[position];
    if (!old) {
      throw new Error(`Continuation session "${sessionId}" has no active stage to revise`);
    }
    const completed = this.completedTurnsForStage(session, position);
    const cfg = this.getRuntimeConfig(session.chatId);
    const presetId = this.resolveAgentPresetId('outline', session.chatId);
    const materials = this.materialStore.list(undefined, session.chatId);
    const materialsText = materials.length > 0
      ? materials
          .map((m) => (m.title.trim() ? `### ${m.title.trim()}\n${m.content.trim()}` : m.content.trim()))
          .filter((entry) => entry.length > 0)
          .join('\n\n')
      : undefined;
    const pacingContext = this.computeCompletedPacingContext(session, position);
    const registered = this.registerPlanningController(sessionId, signal);

    const completedSummary = completed > 0
      ? `\n本阶段已有 ${completed} 轮完成，不要重复规划已完成部分，只输出尚未完成的剩余轮次（每轮一个 beat）。`
      : '';
    try {
      const plannedRaw = await planContinuationStageOutline({
        sessionId,
        stageIndex: old.stageIndex,
        prompt: `${instruction}${completedSummary}`,
        ...(materialsText !== undefined ? { materialsText } : {}),
        ...(cfg.outlinePrompt.trim() ? { outlinePrompt: cfg.outlinePrompt } : {}),
        ...(presetId ? { presetId } : {}),
        aiGateway: this.aiGateway,
        signal: registered.signal,
        pacingContext,
        maxConsecutivePressureTurns: cfg.maxConsecutivePressureTurns,
      });
      const planned = cloneOutline(plannedRaw);
      const oldTurns = old.turns ?? [];
      const newTurnsPart = planned.turns ?? [];
      const mergedTurns: StageOutlineTurn[] = completed > 0
        ? [...oldTurns.slice(0, completed).map(cloneOutlineTurn), ...newTurnsPart.map(cloneOutlineTurn)]
        : newTurnsPart.map(cloneOutlineTurn);
      const mergedBeats = completed > 0
        ? [...old.beats.slice(0, completed), ...planned.beats]
        : planned.beats.slice();
      const beats = mergedBeats.length > 0
        ? mergedBeats
        : mergedTurns.map((turn) => turn.goal);
      const tempo = planned.tempo ?? old.tempo;
      const role = planned.role ?? old.role;
      const merged: StageOutline = {
        stageIndex: old.stageIndex,
        title: planned.title.trim() ? planned.title : old.title,
        goal: planned.goal.trim() ? planned.goal : old.goal,
        beats,
        targetTurns: Math.max(1, beats.length > 0 ? beats.length : Math.max(planned.targetTurns, completed + newTurnsPart.length)),
        status: old.status === 'completed' ? 'awaiting_review' : old.status,
        ...(tempo !== undefined ? { tempo, stageTempo: tempo } : {}),
        ...(role !== undefined ? { role, stageRole: role } : {}),
        ...(planned.timeSpanGoal !== undefined ? { timeSpanGoal: planned.timeSpanGoal } : old.timeSpanGoal !== undefined ? { timeSpanGoal: old.timeSpanGoal } : {}),
        ...(mergedTurns.length > 0 ? { turns: mergedTurns } : {}),
        ...(completed === 0 && planned.nodes !== undefined ? { nodes: planned.nodes } : {}),
      };
      const current = this.sessions.get(sessionId) ?? session;
      const nextOutlines = current.outlines.map((item, idx) => (idx === position ? cloneOutline(merged) : cloneOutline(item)));
      const nextStatus: ContinuationSessionState['status'] =
        current.status === 'running' || current.status === 'stopping_after_inflight'
          ? current.status
          : cfg.outlinePreview
            ? 'awaiting_outline_review'
            : 'paused';
      const nextSession: ContinuationSessionState = { ...current, status: nextStatus, outlines: nextOutlines };
      const { stopReason: _dropStop, lastError: _dropError, ...recovered } = nextSession;
      void _dropStop;
      void _dropError;
      this.sessions.set(sessionId, recovered);
      this.bumpSessionRevision(sessionId);
      void this.schedulePersist(current.chatId);
      this.notifyStateChange(recovered);
      return cloneOutline(merged);
    } catch (error) {
      if (error instanceof OutlineValidationError) {
        this.persistOutlineValidationFailure(sessionId, error);
      }
      throw error;
    } finally {
      registered.cleanup();
    }
  }

  /**
   * Single user-message entry (master `sendAgentMessage` semantics):
   * - running: cleanly pause first (in-flight cursor preserved), apply the
   *   directive to the current stage, and resume when a turn executor was
   *   supplied — progress is never destroyed without notice;
   * - text on a live session: revise the current stage's remaining turns
   *   (or append the next stage when the current one is fully done);
   * - text on a completed/abandoned session: starts a NEW stage on the
   *   same session instead of rejecting the follow-up (P0-06).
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
    const wasRunning = activeRun !== undefined;
    if (activeRun) {
      this.pause(sessionId);
      await activeRun.catch((): undefined => undefined);
    }

    const session = this.sessions.get(sessionId) ?? existing;
    const mode = options?.mode ?? 'auto';
    const wantsContinue = mode === 'continue';
    const trimmed = text.trim();
    const isTerminal = session.status === 'completed' || session.status === 'abandoned';

    if (!trimmed && !isTerminal) {
      const canContinueNow =
        options?.turnExecutor !== undefined &&
        session.outlines.length > 0 &&
        (session.status === 'paused' || session.status === 'awaiting_outline_review');
      if (mode === 'continue' || (mode === 'auto' && canContinueNow)) {
        if (!options?.turnExecutor) {
          throw new Error('A turnExecutor is required to continue a continuation session');
        }
        if (session.status === 'awaiting_outline_review') {
          this.approveOutline(sessionId);
        }
        const continued = await this.startOrResume(sessionId, options.turnExecutor, options.signal);
        return { action: 'continued', session: continued };
      }
      if (wantsContinue) {
        throw new Error('A turnExecutor is required to continue a continuation session');
      }
      throw new Error('Continuation instruction text must not be empty');
    }

    if (!trimmed) {
      throw new Error('Continuation instruction text must not be empty');
    }

    if (isTerminal) {
      // Follow-up on a finished session starts a new stage on the SAME
      // session (accumulating the origin instruction), never a hard reject.
      const previousOrigin = this.originInstructions.get(sessionId)?.trim() ?? '';
      this.originInstructions.set(sessionId, previousOrigin ? `${previousOrigin}\n${trimmed}` : trimmed);
      const reopened: ContinuationSessionState = {
        ...session,
        status: 'paused',
        currentStageIndex: session.outlines.length,
        currentTurnInStage: 0,
      };
      const { stopReason: _dropStop, lastError: _dropError, ...reopenedClean } = reopened;
      void _dropStop;
      void _dropError;
      this.sessions.set(sessionId, reopenedClean);
      await this.planStageOutline(sessionId, trimmed, options?.signal);
      const plannedSession = this.getSession(sessionId);
      if (!plannedSession) {
        throw new Error(`Continuation session "${sessionId}" not found`);
      }
      return { action: 'planned', session: plannedSession };
    }

    const cfg = this.getRuntimeConfig(session.chatId);
    const currentPosition = session.currentStageIndex;
    const hasLiveCurrentStage =
      session.outlines[currentPosition] !== undefined
      && !this.isStageFullyCompleted(session, currentPosition)
      && session.outlines[currentPosition]?.status !== 'completed';

    if (hasLiveCurrentStage && !wantsContinue) {
      await this.planRevisedCurrentStage(sessionId, trimmed, options?.signal);
    } else {
      await this.planStageOutline(sessionId, trimmed, options?.signal);
    }

    // Cleanly resume after interrupting a live run (master continue_now):
    // only when the caller supplied an executor AND a run was interrupted,
    // or the caller explicitly asked to continue.
    const shouldResume = wasRunning && options?.turnExecutor !== undefined;
    if (shouldResume && options?.turnExecutor) {
      const afterPlan = this.getSession(sessionId);
      if (afterPlan && afterPlan.outlines.length > 0) {
        if (afterPlan.status === 'awaiting_outline_review' && !cfg.outlinePreview) {
          this.approveOutline(sessionId);
        }
        if (afterPlan.status !== 'awaiting_outline_review') {
          const continued = await this.startOrResume(sessionId, options.turnExecutor, options.signal);
          return { action: 'continued', session: continued };
        }
      }
    }

    const planned = this.getSession(sessionId);
    if (!planned) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }
    return { action: 'planned', session: planned };
  }

  /**
   * Replans the CURRENT stage's remaining turns in place from the persisted
   * origin instruction (CT-16) — the completed prefix stays verbatim. When
   * the current stage is already fully done, this plans the next stage.
   */
  async replanRemaining(
    sessionId: string,
    signal?: AbortSignal,
    instruction?: string,
  ): Promise<StageOutline> {
    const explicit = instruction?.trim() ?? '';
    const origin = explicit || this.originInstructions.get(sessionId)?.trim() || '';
    if (!origin) {
      throw new Error(`Continuation session "${sessionId}" has no persisted origin instruction to replan from`);
    }
    const activeRun = this.activeRunPromises.get(sessionId);
    if (activeRun) {
      this.pause(sessionId);
      await activeRun.catch((): undefined => undefined);
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }
    const position = session.currentStageIndex;
    if (
      session.outlines[position] !== undefined
      && !this.isStageFullyCompleted(session, position)
      && session.status !== 'completed'
      && session.status !== 'abandoned'
    ) {
      return this.planRevisedCurrentStage(sessionId, origin, signal);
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

  /**
   * Stops in-flight planning/repair work immediately (CT-05) and pauses the
   * run at the next safe boundary. The in-flight cursor is preserved, so a
   * later resume re-runs only the interrupted turn.
   */
  stop(sessionId: string): ContinuationSessionState | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    this.abortPlanningControllers(sessionId);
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

  pause(sessionId: string): ContinuationSessionState | null {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    // CT-05: pausing also cancels any in-flight outline planning / repair.
    this.abortPlanningControllers(sessionId);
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

    // Planning has no inflight generation to finish — cancel it outright.
    this.abortPlanningControllers(sessionId);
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
    // CT-06: clearing while a host generation is in flight must stop the
    // host prose cleanly instead of letting it write back into a cleared chat.
    const stopHostIfActive = (hadActiveRun: boolean): void => {
      if (!hadActiveRun) return;
      try {
        this.host?.stopGeneration();
      } catch (error) {
        this.logger.warn('[continuation] host.stopGeneration() during clear failed:', error);
      }
    };
    if (chatId === undefined) {
      const hadActiveRun = Array.from(this.sessions.values()).some(
        (session) => session.status === 'running' || session.status === 'stopping_after_inflight',
      );
      for (const sessionId of Array.from(this.planningControllers.keys())) {
        this.abortPlanningControllers(sessionId);
      }
      this.clearGeneration += 1;
      this.runner.abortAll();
      this.sessions.clear();
      this.sessionRevisions.clear();
      this.originInstructions.clear();
      this.materialStore.clear();
      stopHostIfActive(hadActiveRun);
      return;
    }
    const scope = chatId?.trim() || null;
    let hadActiveRun = false;
    for (const [sessionId, session] of Array.from(this.sessions.entries())) {
      if (session.chatId === scope) {
        if (session.status === 'running' || session.status === 'stopping_after_inflight') {
          hadActiveRun = true;
        }
        this.abortPlanningControllers(sessionId);
        this.runner.pause(sessionId);
        this.sessions.delete(sessionId);
        this.sessionRevisions.delete(sessionId);
        this.originInstructions.delete(sessionId);
      }
    }
    this.materialStore.clear(scope);
    stopHostIfActive(hadActiveRun);
    void this.schedulePersist(scope);
    this.notifyMaterialChange(scope);
  }

  clearChat(chatId: string | null): void {
    this.clearAll(chatId);
  }

  dispose(): void {
    this.attachedBridge?.dispose();
    for (const sessionId of Array.from(this.planningControllers.keys())) {
      this.abortPlanningControllers(sessionId);
    }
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
