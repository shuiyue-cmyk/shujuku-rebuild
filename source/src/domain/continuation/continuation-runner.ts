/**
 * domain/continuation/continuation-runner.ts — Turn-by-turn continuation runner
 * with EpochGuard chat-switch safety, retry exhaustion handling, rolling turn
 * log compaction, immediate pause, and stop-after-inflight support.
 *
 * Zero global mutable state, zero side-effect imports, zero legacy dependencies.
 */

import {
  NOOP_LOGGER,
  SYSTEM_CLOCK,
  type Clock,
  type IHostGateway,
  type Logger,
} from '../../core/contracts';
import type { EpochGuard } from '../../core/concurrency';
import type { AiChatMessage, IAiGateway } from '../contracts';
import {
  RESUMABLE_CONTINUATION_STOP_REASONS,
  type ContinuationSessionState,
  type ContinuationStopReason,
  type StageOutline,
} from '../m5-contracts';
import {
  applyContinuationContextRules,
  type ContinuationContextRule,
  type ContinuationMaterialStore,
} from './material-store';
import {
  buildEmptyContinuationWorldbookSnapshot,
  captureContinuationWorldbookSnapshot,
  filterContinuationWorldbookSnapshot,
  readWorldbookSnapshotEntry,
  renderContinuationWorldbookFullText,
  searchWorldbookSnapshot,
  type ContinuationWorldbookSnapshot,
  type ContinuationWorldbookSourceConfig,
} from './agent/worldbook-snapshot';
import {
  compactAgentHistory,
  DEFAULT_HISTORY_TOKEN_BUDGET,
  type AgentConversationMessage,
} from './agent/history-compactor';
import {
  cloneHandoffLedgerV2,
  isContinuationHandoffLedgerV2,
  renderHandoffLedgerReport,
  summarizeStageHandoffV2,
  type ContinuationHandoffLedgerV2,
  type HandoffSourceMessage,
} from './agent/handoff-summarizer';
import {
  buildContinuationRunCursorKey,
  ContinuationPromptDriftDetector,
  createContinuationRunCache,
  type ContinuationPromptDriftReport,
  type ContinuationRunCache,
  type ContinuationRunResumeState,
} from './agent/run-cache-and-drift';
import {
  renderAgentSubagentCatalog,
  runContinuationAgentMainLoop,
  type AgentMainLoopEvent,
  type ContinuationAgentMainLoopResumeState,
} from './agent/agent-main-loop';
import {
  isSubagentWritableAgent,
  modelCallerFromGateway,
  runContinuationSubagent,
} from './agent/agent-subagent-runtime';
import {
  AGENT_DEFAULT_PROMPTS_V39,
  type AgentCompactHistoryResult,
  type AgentOpeningWorkflowResult,
  type AgentOpeningWorkflowStep,
  type AgentSearchScope,
  type AgentStageWriteRequest,
  type AgentStageWriteResult,
  type AgentToolRuntimePorts,
  type AgentWebToolCall,
} from './agent/agent-protocol';
import {
  AgentReadGate,
  AgentWriteTransaction,
  applyConstraintRegistration,
  createEmptyModuleSnapshot,
  nextWebRefId,
  searchContinuationCorpus,
  type ContinuationCorpus,
  type ContinuationModuleSnapshot,
  type ModuleEntryMap,
  type SqlWriteExecutor,
  type WritableModule,
  WRITABLE_MODULES,
} from './agent/sql-write-transaction';
import {
  ContinuationWebResearchBudget,
  parseBlockedDomains,
  resolveContinuationWebToolRoute,
  truncateWebText,
  type ContinuationWebResearchBudgetSettings,
} from './agent/web-research-client';

export const DEFAULT_MAX_TURN_LOGS = 20;
export const DEFAULT_MAX_RETRIES_PER_TURN = 2;
export const DEFAULT_INTERNAL_AI_RETRY_LIMIT = 2;

const MAX_SNIPPET_CHARS = 80;

export interface ContinuationTurnExecutorResult {
  readonly ok: boolean;
  readonly output?: string;
  readonly error?: string;
  /**
   * When true the executor (e.g. the host-generation bridge) has already
   * exhausted its own retry budget; the runner must not resend the turn.
   */
  readonly nonRetryable?: boolean;
  /** Alias for `nonRetryable` used by host-bridge executors. */
  readonly exhausted?: boolean;
}

export type ContinuationTurnExecutor = (
  instruction: string,
  signal: AbortSignal,
) => Promise<ContinuationTurnExecutorResult>;

export interface ContinuationFinalReviewConfig {
  readonly enabled?: boolean;
  readonly reviseLimit?: number;
  /** Reviewer/final-review read budget (CT-10); fixed tokens or percent string. */
  readonly readTokenBudget?: number | string;
  /** Extra review rounds beyond `reviseLimit` (CT-10). */
  readonly maxExtraReads?: number;
}

export interface ContinuationWorkflowConfig {
  readonly autoFixEnabled?: boolean;
  readonly autoFixMaxAttempts?: number;
  readonly reviseLimit?: number;
  /** Extra repair reads (CT-10) added to the auto-fix attempt budget when > 0. */
  readonly repairMaxExtraReads?: number;
}

/** One real host chat floor supplied by a `getChatFloors()` provider (CT-21). */
export interface ContinuationChatFloor {
  readonly index?: number;
  readonly role?: string;
  readonly isAi?: boolean;
  readonly is_ai?: boolean;
  readonly is_user?: boolean;
  readonly text?: string;
  readonly content?: string;
  readonly mes?: string;
  readonly [key: string]: unknown;
}

/** One table sheet supplied by a tables provider for `$TABLE` reads (CT-21). */
export interface ContinuationTableData {
  readonly name?: string;
  readonly table?: string;
  readonly title?: string;
  /** Header row first (spreadsheet/content shape). */
  readonly content?: readonly (readonly unknown[])[];
  readonly headers?: readonly string[];
  readonly columns?: readonly string[];
  readonly rows?: readonly (readonly unknown[] | Readonly<Record<string, unknown>>)[];
}

/** Web-research live settings (CT-29); mirrors the persisted domain config shape. */
export interface ContinuationWebResearchLiveSettings extends ContinuationWebResearchBudgetSettings {
  readonly enabled?: boolean;
  readonly pageCharLimit?: number;
  readonly sources?: readonly string[];
}

/** Per-agent run budget override accepted live (CT-09/CT-10). */
export interface ContinuationLiveAgentRunBudget {
  readonly maxIterations?: number;
  readonly maxDelegations?: number;
  readonly maxSameAgent?: number;
  readonly maxConcurrent?: number;
  readonly maxReads?: number;
  readonly maxExtraReads?: number;
}

/**
 * Fresh per-turn settings returned by a `getSettings()` provider (CT-09).
 * Every field is optional; unspecified fields keep the previous value.
 * Mirrors the persisted `ContinuationRuntimeConfig` names so the domain can
 * forward its live config section directly.
 */
export interface ContinuationLiveSettings {
  readonly maxRetriesPerTurn?: number;
  readonly generationRetryLimit?: number;
  readonly internalAiRetryLimit?: number;
  readonly agentPrompts?: Readonly<Record<string, string>>;
  readonly finalReview?: ContinuationFinalReviewConfig;
  readonly workflow?: ContinuationWorkflowConfig;
  readonly historyTokenBudget?: number;
  readonly agentHistoryTokenBudget?: number;
  readonly maxConsecutivePressureTurns?: number;
  readonly maxAutomaticStages?: number;
  readonly autoNextStage?: boolean;
  readonly contextExtractRules?: readonly ContinuationContextRule[];
  readonly contextExcludeRules?: readonly ContinuationContextRule[];
  readonly webResearchEnabled?: boolean;
  readonly webResearch?: ContinuationWebResearchLiveSettings;
  readonly agenticMode?: boolean;
  readonly promptCacheEnabled?: boolean;
  readonly webResearchPageCharLimit?: number;
  readonly agentReadTokenBudget?: number | string;
  readonly agentReadFallbackTokens?: number;
  readonly agentRunBudget?: ContinuationLiveAgentRunBudget;
  readonly storyWindowFloors?: number;
  readonly storyTailFloors?: number;
  readonly loopDelaySeconds?: number;
  readonly totalDurationMs?: number;
  readonly maxDurationMs?: number;
  readonly totalDurationMinutes?: number;
  readonly handoffSemantic?: boolean;
  /** Flat aliases accepted alongside the nested domain shapes. */
  readonly repairMaxExtraReads?: number;
  readonly reviewerReadTokenBudget?: number | string;
  readonly reviewerMaxExtraReads?: number;
  readonly worldbookSourceMode?: string;
  readonly worldbookManualBookNames?: readonly string[];
  readonly worldbookEnabledEntriesByBook?: Readonly<Record<string, readonly (number | string)[]>>;
  readonly worldbookConfig?: ContinuationWorldbookSourceConfig;
}

/** Info handed to `onRequestNextStage` when the final planned stage completes (P0-06). */
export interface ContinuationNextStageRequest {
  readonly session: ContinuationSessionState;
  readonly sessionId: string;
  readonly stageIndex: number;
  readonly nextStageIndex: number;
  readonly stagesCompletedThisRun: number;
  readonly maxAutomaticStages: number;
  readonly autoNextStage: boolean;
  readonly signal?: AbortSignal;
}

/** Flexible next-stage planning result accepted from `onRequestNextStage` (P0-06). */
export type ContinuationNextStageResult =
  | StageOutline
  | readonly StageOutline[]
  | { readonly outline: StageOutline }
  | { readonly outlines: readonly StageOutline[] }
  | null
  | undefined;

export type ContinuationNextStageCallback = (
  request: ContinuationNextStageRequest,
) => Promise<ContinuationNextStageResult> | ContinuationNextStageResult;

export interface ContinuationRunnerOptions {
  readonly aiGateway: IAiGateway;
  readonly materialStore: ContinuationMaterialStore;
  readonly epochGuard?: EpochGuard;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly maxRetriesPerTurn?: number;
  readonly maxTurnLogs?: number;
  readonly internalAiRetryLimit?: number;
  /** Per-agent prompt texts keyed by agent role (`main`, `instructionComposer`, `reviewer`, `finalReviewer`). */
  readonly agentPrompts?: Readonly<Record<string, string>>;
  readonly finalReview?: ContinuationFinalReviewConfig;
  readonly workflow?: ContinuationWorkflowConfig;
  readonly historyTokenBudget?: number;
  readonly maxConsecutivePressureTurns?: number;
  readonly contextExtractRules?: readonly ContinuationContextRule[];
  readonly contextExcludeRules?: readonly ContinuationContextRule[];
  /**
   * Optional web-research provider (host-injected fetch/search). Only called
   * when a run explicitly enables web research through the TT channel guard.
   */
  readonly webResearchProvider?: (query: string) => Promise<string>;
  /** Host gateway used to capture the read-only worldbook snapshot at run start. */
  readonly host?: IHostGateway;
  /**
   * Multi-turn autonomous agent mode: per turn the instruction is produced by
   * `runContinuationAgentMainLoop` through read/search/worldbook/web/write
   * ports. Default false — simple instruction mode keeps the linear path.
   */
  readonly agenticMode?: boolean;
  /** Enables the iteration run-cache + prompt prefix-drift diagnostics. */
  readonly promptCacheEnabled?: boolean;
  /** Injected run cache; created in-memory when prompt cache is enabled. */
  readonly runCache?: ContinuationRunCache;
  /** Optional SQL executor receiving write-transaction statements at commit. */
  readonly sqlWriteExecutor?: SqlWriteExecutor;
  /** Per-page character cap applied to web-research text (default 4000). */
  readonly webResearchPageCharLimit?: number;
  /** True to let the V2 handoff summarizer spend AI calls (default deterministic). */
  readonly handoffSemantic?: boolean;
  /** Read-gate budgets for agentic mode (positive/fixed or percent string). */
  readonly agentReadTokenBudget?: number | string;
  readonly agentReadFallbackTokens?: number;
  /** Fresh settings provider re-read on every turn (CT-09). */
  readonly getSettings?: () => ContinuationLiveSettings | Promise<ContinuationLiveSettings> | null | undefined;
  /** Real host chat floors provider for `$STORY_RANGE` etc. (CT-21); falls back to `host.getChat()`. */
  readonly getChatFloors?: () => readonly ContinuationChatFloor[] | Promise<readonly ContinuationChatFloor[]>;
  /** Tables provider for `$TABLE` reads/search (CT-21). */
  readonly getTables?: () => readonly ContinuationTableData[] | Promise<readonly ContinuationTableData[]>;
  /** Static tables for `$TABLE` reads when no provider is wired. */
  readonly tables?: readonly ContinuationTableData[];
  /** Auto-plan the next stage when the final planned stage completes (P0-06). */
  readonly onRequestNextStage?: ContinuationNextStageCallback;
  /** Session-stream sink receiving every agent main-loop event (CT-23). */
  readonly onEvent?: (event: AgentMainLoopEvent) => void;
  /** Whether automatic next-stage planning is allowed (default true when a callback is wired). */
  readonly autoNextStage?: boolean;
  readonly storyWindowFloors?: number;
  readonly storyTailFloors?: number;
  readonly loopDelaySeconds?: number;
  readonly webResearch?: ContinuationWebResearchLiveSettings;
  readonly totalDurationMs?: number;
  /** Worldbook source settings frozen at capture time (CT-33). */
  readonly worldbookSourceMode?: string;
  readonly worldbookManualBookNames?: readonly string[];
  readonly worldbookEnabledEntriesByBook?: Readonly<Record<string, readonly (number | string)[]>>;
  readonly worldbookConfig?: ContinuationWorldbookSourceConfig;
  /** Execute the fixed opening workflow on `open_round` (default true in agentic mode). */
  readonly openingWorkflowEnabled?: boolean;
}

export interface RunContinuationSessionOptions {
  readonly session: ContinuationSessionState;
  readonly turnExecutor: ContinuationTurnExecutor;
  readonly signal?: AbortSignal;
  readonly onStateChange?: (state: ContinuationSessionState) => void;
  /** Per-run overrides (fresh settings snapshot); fall back to constructor options. */
  readonly maxRetriesPerTurn?: number;
  readonly internalAiRetryLimit?: number;
  readonly agentPrompts?: Readonly<Record<string, string>>;
  readonly finalReview?: ContinuationFinalReviewConfig;
  readonly workflow?: ContinuationWorkflowConfig;
  readonly historyTokenBudget?: number;
  readonly maxConsecutivePressureTurns?: number;
  readonly maxAutomaticStages?: number;
  readonly contextExtractRules?: readonly ContinuationContextRule[];
  readonly contextExcludeRules?: readonly ContinuationContextRule[];
  /** True only when the TT web-research guard passed for this run. */
  readonly webResearchEnabled?: boolean;
  /** Per-run agentic-mode override (falls back to the constructor option). */
  readonly agenticMode?: boolean;
  /** Per-run prompt-cache override (falls back to the constructor option). */
  readonly promptCacheEnabled?: boolean;
  /** Per-run web-research page char cap (falls back to constructor, then 4000). */
  readonly webResearchPageCharLimit?: number;
  /** Per-run read-gate budgets for agentic mode. */
  readonly agentReadTokenBudget?: number | string;
  readonly agentReadFallbackTokens?: number;
  /** Per-run agent loop budget (iteration/delegation caps); 0 fields use loop defaults. */
  readonly agentRunBudget?: Readonly<{
    maxIterations?: number;
    maxDelegations?: number;
    maxSameAgent?: number;
    maxConcurrent?: number;
    maxReads?: number;
    maxExtraReads?: number;
  }>;
  /** Fresh settings provider re-read on every turn (CT-09); beats the constructor provider. */
  readonly getSettings?: () => ContinuationLiveSettings | Promise<ContinuationLiveSettings> | null | undefined;
  /** Real host chat floors provider for `$STORY_RANGE` etc. (CT-21). */
  readonly getChatFloors?: () => readonly ContinuationChatFloor[] | Promise<readonly ContinuationChatFloor[]>;
  /** Tables provider for `$TABLE` reads/search (CT-21). */
  readonly getTables?: () => readonly ContinuationTableData[] | Promise<readonly ContinuationTableData[]>;
  /** Static tables for `$TABLE` reads when no provider is wired. */
  readonly tables?: readonly ContinuationTableData[];
  /** Plan the next stage instead of completing when the last stage finishes (P0-06). */
  readonly onRequestNextStage?: ContinuationNextStageCallback;
  /** Session-stream sink receiving every agent main-loop event (CT-23). */
  readonly onEvent?: (event: AgentMainLoopEvent) => void;
  /** Whether automatic next-stage planning is allowed (default true). */
  readonly autoNextStage?: boolean;
  /** Recent AI floors readable/searchable as story (CT-10/CT-21); <=0 = no limit. */
  readonly storyWindowFloors?: number;
  /** Trailing AI floors injected in full every turn (CT-10/CT-21). */
  readonly storyTailFloors?: number;
  /** Delay between turns in seconds (CT-10). */
  readonly loopDelaySeconds?: number;
  /** Web-research budgets: maxToolRounds/maxPages/blockedDomains (CT-29). */
  readonly webResearch?: ContinuationWebResearchLiveSettings;
  /** Total-duration watchdog deadline in ms; overrides session `maxDurationMs` when set (CT-05). */
  readonly totalDurationMs?: number;
  /** Execute the fixed opening workflow on `open_round` (default true in agentic mode). */
  readonly openingWorkflowEnabled?: boolean;
  /** Worldbook source settings frozen at capture time (CT-33). */
  readonly worldbookSourceMode?: string;
  readonly worldbookManualBookNames?: readonly string[];
  readonly worldbookEnabledEntriesByBook?: Readonly<Record<string, readonly (number | string)[]>>;
  readonly worldbookConfig?: ContinuationWorldbookSourceConfig;
}

type StopMode = 'none' | 'immediate' | 'after_inflight';

interface ActiveRunControl {
  readonly controller: AbortController;
  stopMode: StopMode;
}

function truncateText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  if (maxChars <= 3) {
    return normalized.slice(0, Math.max(0, maxChars));
  }
  return `${normalized.slice(0, maxChars - 3)}...`;
}

function updateOutlineStatus(
  outlines: readonly StageOutline[],
  stageIndex: number,
  status: StageOutline['status'],
): readonly StageOutline[] {
  return outlines.map((outline, idx) =>
    idx === stageIndex ? { ...outline, status } : outline,
  );
}

/** A normalized real chat floor (CT-21). */
interface ResolvedChatFloor {
  readonly index: number;
  readonly isAi: boolean;
  readonly text: string;
}

function resolvedFloorText(floor: ContinuationChatFloor): string {
  if (typeof floor.text === 'string') return floor.text;
  if (typeof floor.content === 'string') return floor.content;
  if (typeof floor.mes === 'string') return floor.mes;
  return '';
}

function resolvedFloorIsAi(floor: ContinuationChatFloor): boolean {
  if (typeof floor.isAi === 'boolean') return floor.isAi;
  if (typeof floor.is_ai === 'boolean') return floor.is_ai;
  if (typeof floor.role === 'string' && floor.role.trim()) {
    const role = floor.role.trim().toLowerCase();
    return role === 'assistant' || role === 'ai' || role === 'bot' || role === 'model';
  }
  if (typeof floor.is_user === 'boolean') return !floor.is_user;
  // Host chat records without role flags are AI floors (user floors carry is_user).
  return true;
}

function normalizeChatFloors(raw: readonly ContinuationChatFloor[] | null | undefined): ResolvedChatFloor[] {
  if (!raw) return [];
  return raw.map((floor, position) => ({
    index: typeof floor.index === 'number' && Number.isFinite(floor.index) ? Math.floor(floor.index) : position,
    isAi: resolvedFloorIsAi(floor),
    text: resolvedFloorText(floor),
  }));
}

function normalizeTables(raw: readonly ContinuationTableData[] | null | undefined): ContinuationTableData[] {
  return raw ? [...raw] : [];
}

function tableNameOf(table: ContinuationTableData): string {
  return (table.name ?? table.table ?? table.title ?? '').trim();
}

function tableHeadersOf(table: ContinuationTableData): string[] {
  if (table.headers && table.headers.length > 0) return [...table.headers];
  if (table.columns && table.columns.length > 0) return [...table.columns];
  const first = table.content?.[0];
  return first ? first.map((cell) => String(cell ?? '')) : [];
}

function tableRowsOf(table: ContinuationTableData): readonly (readonly unknown[] | Readonly<Record<string, unknown>>)[] {
  if (table.rows && table.rows.length > 0) return table.rows;
  if (table.content && table.content.length > 1) return table.content.slice(1);
  return [];
}

function renderTableCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function renderTableData(table: ContinuationTableData, range?: { readonly from: number; readonly to: number }): string {
  const name = tableNameOf(table) || '（未命名表格）';
  const headers = tableHeadersOf(table);
  const rows = tableRowsOf(table);
  const from = range ? Math.max(1, range.from) : 1;
  const to = range ? Math.min(rows.length, range.to) : rows.length;
  const lines: string[] = [`【表格：${name}】（共 ${rows.length} 行${range ? `，显示第 ${from}-${Math.max(from, to)} 行` : ''}）`];
  if (headers.length > 0) lines.push(`表头：${headers.map(renderTableCell).join(' | ')}`);
  for (let rowIndex = from - 1; rowIndex < to; rowIndex += 1) {
    const row = rows[rowIndex];
    if (!row) continue;
    if (Array.isArray(row)) {
      lines.push(`${rowIndex + 1}. ${row.map(renderTableCell).join(' | ')}`);
    } else {
      const cells = headers.length > 0
        ? headers.map((header) => renderTableCell((row as Readonly<Record<string, unknown>>)[header]))
        : Object.entries(row).map(([key, value]) => `${key}=${renderTableCell(value)}`);
      lines.push(`${rowIndex + 1}. ${cells.join(' | ')}`);
    }
  }
  if (rows.length === 0) lines.push('（该表没有数据行）');
  return lines.join('\n');
}

/** Rough token estimate for context accounting after tool batches (CT-22). */
function estimateContextTokens(text: string): number {
  if (!text) return 0;
  let tokens = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    tokens += cp >= 0x2e80 && cp <= 0x9fff ? 1 : cp === 0x20 || cp === 0x0a ? 0.05 : 0.25;
  }
  return Math.max(1, Math.ceil(tokens));
}

/** Abortable sleep; resolves `true` when aborted before the delay elapsed. */
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(signal?.aborted === true);
  return new Promise<boolean>((resolve) => {
    if (signal?.aborted) {
      resolve(true);
      return;
    }
    const timer = setTimeout((): void => {
      signal?.removeEventListener('abort', onAbort);
      resolve(false);
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function normalizeNextStageResult(result: ContinuationNextStageResult, baseIndex: number): StageOutline[] {
  const collect = (value: unknown): StageOutline[] => {
    if (!value || typeof value !== 'object') return [];
    const record = value as Record<string, unknown>;
    if (Array.isArray(value)) return value.flatMap((item) => collect(item));
    if (isRecordValue(record['outline'])) return collect(record['outline']);
    if (Array.isArray(record['outlines'])) return (record['outlines'] as unknown[]).flatMap((item) => collect(item));
    if (typeof record['targetTurns'] === 'number' && typeof record['title'] === 'string') {
      const outline = value as StageOutline;
      const beats = Array.isArray(outline.beats) ? outline.beats.filter((b) => typeof b === 'string') : [];
      return [{
        ...outline,
        stageIndex: typeof outline.stageIndex === 'number' ? outline.stageIndex : baseIndex,
        title: outline.title,
        goal: typeof outline.goal === 'string' ? outline.goal : '',
        beats,
        targetTurns: Math.max(1, Math.floor(outline.targetTurns)),
        status: outline.status === 'completed' || outline.status === 'running' ? 'awaiting_review' : (outline.status ?? 'awaiting_review'),
      }];
    }
    return [];
  };
  return collect(result);
}

/**
 * Compacts older turn logs into a bounded rolling window while keeping the most
 * recent turns verbatim.
 */
export function compactTurnHistory(
  turnLogs: ContinuationSessionState['turnLogs'],
  maxEntries: number = DEFAULT_MAX_TURN_LOGS,
): ContinuationSessionState['turnLogs'] {
  const limit = Math.max(1, Math.floor(maxEntries));
  if (turnLogs.length <= limit) {
    return turnLogs.slice();
  }

  if (limit === 1) {
    const latest = turnLogs[turnLogs.length - 1];
    return latest ? [latest] : [];
  }

  const keepRecentCount = limit - 1;
  const splitIndex = turnLogs.length - keepRecentCount;
  const older = turnLogs.slice(0, splitIndex);
  const recent = turnLogs.slice(splitIndex);

  const first = older[0]!;
  const last = older[older.length - 1]!;
  const snippets = older
    .map((entry) => {
      const text = entry.generatedSummary ?? entry.instruction;
      return `#${entry.turnIndex}: ${truncateText(text, MAX_SNIPPET_CHARS)}`;
    })
    .join(' | ');

  const summaryEntry: ContinuationSessionState['turnLogs'][number] = {
    turnIndex: first.turnIndex,
    stageIndex: first.stageIndex,
    instruction: `[Compacted ${older.length} turns: ${first.turnIndex}-${last.turnIndex}]`,
    generatedSummary: snippets,
    timestamp: last.timestamp,
  };

  return [summaryEntry, ...recent];
}

/**
 * Returns `true` when a continuation session can safely be resumed.
 * Completed and abandoned sessions are never resumable. Sessions with an
 * explicit `stopReason` must be in `RESUMABLE_CONTINUATION_STOP_REASONS`.
 */
export function isResumableSession(session: ContinuationSessionState): boolean {
  if (
    session.status === 'completed' ||
    session.status === 'abandoned' ||
    session.status === 'running' ||
    session.status === 'stopping_after_inflight'
  ) {
    return false;
  }

  if (session.stopReason !== undefined) {
    return RESUMABLE_CONTINUATION_STOP_REASONS.has(session.stopReason);
  }

  return session.status === 'paused';
}

const DEFAULT_INSTRUCTION_SYSTEM_PROMPT = [
  '你是智能续写的指令生成器（instructionComposer，又称 writer）。',
  '请基于当前阶段目标、节拍与本地资料，为下一轮正文生成一条简洁、可直接发送给宿主生成的续写指令。',
  '指令应明确本轮要推进的剧情节拍、人物动作与收尾画面，不要复述大纲，不要输出正文，不要输出标签外解释。',
].join('\n');

interface TurnInstructionBuildOptions {
  readonly agentPrompts?: Readonly<Record<string, string>>;
  readonly historyTokenBudget?: number;
  readonly contextExtractRules?: readonly ContinuationContextRule[];
  readonly contextExcludeRules?: readonly ContinuationContextRule[];
  readonly webResearchText?: string;
  /** Read-only worldbook catalog lines captured at run start (job #18). */
  readonly worldbookCatalogText?: string;
  /** Full text of the trailing story floors (CT-10/CT-30), already rule-filtered by the caller. */
  readonly storyTailText?: string;
  /** Structured V2 handoff ledger carried across stages (job #17). */
  readonly handoffLedger?: ContinuationHandoffLedgerV2 | null;
}

/** Maps persisted turn logs to compactor messages (one turn group per log). */
function turnLogsToConversationMessages(
  turnLogs: ContinuationSessionState['turnLogs'],
): AgentConversationMessage[] {
  return turnLogs.map((log) => {
    const text = log.generatedSummary?.trim()
      ? `${log.instruction.trim()}\n-> ${log.generatedSummary.trim()}`
      : log.instruction.trim();
    return {
      id: log.turnIndex,
      kind: 'turn' as const,
      text,
      digest: truncateText(log.generatedSummary ?? log.instruction, 160),
      turnKey: `${log.stageIndex}#${log.turnIndex}`,
      at: log.timestamp,
    };
  });
}

/** Maps persisted turn logs to handoff-summarizer source messages. */
function turnLogsToHandoffMessages(
  turnLogs: ContinuationSessionState['turnLogs'],
): HandoffSourceMessage[] {
  return turnLogs.map((log) => ({
    kind: 'turn' as const,
    text: log.generatedSummary?.trim()
      ? `${log.instruction.trim()}\n-> ${log.generatedSummary.trim()}`
      : log.instruction.trim(),
    digest: truncateText(log.generatedSummary ?? log.instruction, 160),
    turnKey: `${log.stageIndex}#${log.turnIndex}`,
  }));
}

function ledgerHasContent(ledger: ContinuationHandoffLedgerV2 | null | undefined): boolean {
  if (!ledger) return false;
  if (ledger.currentGoal.trim()) return true;
  return Object.values({
    activePlotlines: ledger.activePlotlines,
    effectiveConstraints: ledger.effectiveConstraints,
    nextStageConstraints: ledger.nextStageConstraints,
    decisions: ledger.decisions,
    completedBeats: ledger.completedBeats,
    completedItems: ledger.completedItems,
    pendingItems: ledger.pendingItems,
    unresolvedForeshadowing: ledger.unresolvedForeshadowing,
    infoGaps: ledger.infoGaps,
    chronology: ledger.chronology,
    blockers: ledger.blockers,
    continuityFacts: ledger.continuityFacts,
    readKeys: ledger.readKeys,
    recentTurns: ledger.recentTurns,
  }).some((list) => list.length > 0);
}

/**
 * Worldbook text for prompt injection (CT-33): full entry bodies instead of
 * the old 2400-char title-only catalog, capped at the full-text renderer's
 * default budget with read addresses for overflow entries.
 */
function formatWorldbookCatalog(snapshot: ContinuationWorldbookSnapshot): string {
  if (!snapshot.available || snapshot.entries.length === 0) return '';
  return renderContinuationWorldbookFullText(snapshot);
}

/**
 * Builds the per-turn instruction messages. History goes through the
 * token-budget compactor (`compactAgentHistory`) seeded with the V2 handoff
 * ledger instead of naive last-N / fixed-char truncation.
 */
async function buildTurnInstructionMessages(
  session: ContinuationSessionState,
  stage: StageOutline,
  materialStore: ContinuationMaterialStore,
  buildOptions: TurnInstructionBuildOptions = {},
): Promise<AiChatMessage[]> {
  const materials = materialStore.list(undefined, session.chatId ?? undefined);
  let materialBlock = materials.length > 0
    ? materials
        .map((m) => (m.title.trim() ? `### ${m.title.trim()}\n${m.content.trim()}` : m.content.trim()))
        .filter((s) => s.length > 0)
        .join('\n\n')
    : '';
  const hasContextRules = (buildOptions.contextExtractRules?.length ?? 0) > 0 || (buildOptions.contextExcludeRules?.length ?? 0) > 0;
  const applyRules = (text: string): string => (hasContextRules
    ? applyContinuationContextRules(text, buildOptions.contextExtractRules ?? [], buildOptions.contextExcludeRules ?? [])
    : text);
  if (materialBlock.length > 0 && hasContextRules) {
    materialBlock = applyRules(materialBlock).trim();
  }

  const triggerTokens = buildOptions.historyTokenBudget !== undefined && buildOptions.historyTokenBudget > 0
    ? Math.floor(buildOptions.historyTokenBudget)
    : DEFAULT_HISTORY_TOKEN_BUDGET;
  const conversation = turnLogsToConversationMessages(session.turnLogs);
  let historyBlock = 'None yet.';
  if (conversation.length > 0) {
    const last = conversation[conversation.length - 1]!;
    try {
      const compacted = await compactAgentHistory({
        messages: conversation,
        triggerTokens,
        ...(buildOptions.handoffLedger ? { previousLedger: buildOptions.handoffLedger } : {}),
        preserveTurnKey: last.turnKey,
      });
      const rendered = compacted.messages
        .filter((message) => message.kind !== 'system')
        .map((message) => `- ${message.text.trim()}`)
        .filter((line) => line.length > 2)
        .join('\n');
      const capped = rendered.length > 12_000
        ? `${rendered.slice(0, 4000)}\n…\n${rendered.slice(-8000)}`
        : rendered;
      historyBlock = capped.trim() ? capped : 'None yet.';
    } catch {
      const recent = conversation.slice(-5)
        .map((message) => `- ${truncateText(message.text, 400)}`)
        .join('\n');
      historyBlock = recent.trim() ? recent : 'None yet.';
    }
  }

  // CT-30: context rules also filter story prose/history and worldbook text,
  // not only material blocks.
  if (historyBlock !== 'None yet.' && hasContextRules) {
    historyBlock = applyRules(historyBlock).trim() || 'None yet.';
  }

  const userParts: string[] = [
    `Stage ${stage.stageIndex}: ${stage.title}`,
    `Goal: ${stage.goal}`,
    `Beats:\n${stage.beats.map((b, i) => `${i + 1}. ${b}`).join('\n')}`,
    `Turn in stage: ${session.currentTurnInStage + 1} / ${stage.targetTurns}`,
    `Recent history:\n${historyBlock}`,
  ];
  if (buildOptions.storyTailText && buildOptions.storyTailText.trim().length > 0) {
    userParts.push(`Story tail (real AI floors):\n${buildOptions.storyTailText.trim()}`);
  }
  if (buildOptions.handoffLedger && ledgerHasContent(buildOptions.handoffLedger)) {
    userParts.push(`Handoff ledger (V2):\n${renderHandoffLedgerReport(buildOptions.handoffLedger)}`);
  }
  if (buildOptions.worldbookCatalogText && buildOptions.worldbookCatalogText.trim().length > 0) {
    const worldbookText = hasContextRules ? applyRules(buildOptions.worldbookCatalogText).trim() : buildOptions.worldbookCatalogText.trim();
    if (worldbookText) {
      userParts.push(`Worldbook (read-only snapshot):\n${worldbookText}`);
    }
  }
  if (materialBlock.length > 0) {
    userParts.push(`Materials:\n${materialBlock}`);
  }
  if (buildOptions.webResearchText && buildOptions.webResearchText.trim().length > 0) {
    userParts.push(`Web research:\n${buildOptions.webResearchText.trim()}`);
  }

  const composerPrompt = buildOptions.agentPrompts?.['instructionComposer']?.trim()
    || buildOptions.agentPrompts?.['main']?.trim()
    || DEFAULT_INSTRUCTION_SYSTEM_PROMPT;

  return [
    {
      role: 'system',
      content: composerPrompt,
    },
    {
      role: 'user',
      content: userParts.join('\n\n'),
    },
  ];
}

/** Parses a reviewer/final-reviewer verdict: `APPROVE`, `REVISE: <text>`, or unknown. */
export function parseReviewVerdict(content: string): { verdict: 'approve' | 'revise' | 'unknown'; revised?: string } {
  const trimmed = String(content ?? '').trim();
  if (/^approve\b/i.test(trimmed) || trimmed === '通过') return { verdict: 'approve' };
  const reviseMatch = /^revise\s*[:：]\s*([\s\S]+)$/i.exec(trimmed);
  if (reviseMatch && reviseMatch[1]?.trim()) return { verdict: 'revise', revised: reviseMatch[1].trim() };
  return { verdict: 'unknown' };
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Structural guard for a cached agent-loop resume state (path #2 restore). */
function isAgentResumeState(value: unknown): value is ContinuationAgentMainLoopResumeState {
  if (!isRecordValue(value)) return false;
  return Array.isArray(value['messages'])
    && isRecordValue(value['progress'])
    && typeof value['iterationsUsed'] === 'number'
    && typeof value['delegationsUsed'] === 'number';
}

/** Per-run mutable context shared by the agentic tool ports. */
interface AgenticRunContext {
  readonly sessionId: string;
  readonly chatId: string | null;
  readonly signal: AbortSignal;
  readonly worldbookSnapshot: ContinuationWorldbookSnapshot;
  outline: StageOutline;
  allOutlines: readonly StageOutline[];
  turnLogs: ContinuationSessionState['turnLogs'];
  webResearchEnabled: boolean;
  pageCharLimit: number;
  historyTriggerTokens: number;
  contextTokens: number;
  readonly readGate: AgentReadGate;
  readonly runCache: ContinuationRunCache | undefined;
  promptCacheEnabled: boolean;
  moduleSnapshot: ContinuationModuleSnapshot;
  /** Turn index within the current stage (cursor-key segment; CT-22). */
  turnIndex: number;
  /** All normalized real chat floors resolved this turn (CT-21). */
  chatFloors: ResolvedChatFloor[];
  /** AI floors inside the readable story window (CT-21). */
  windowFloors: ResolvedChatFloor[];
  /** AI floors not yet settled entering this turn (CT-21 `$HISTORY_UNSETTLED`). */
  unsettledFloors: ResolvedChatFloor[];
  /** Real chat floor index of the latest AI floor (CT-25); -1 when none. */
  settledThroughIndex: number;
  /** AI-floor evidence whitelist for chronology writes (CT-25). */
  allowedEvidenceIndexes: ReadonlySet<number> | undefined;
  /** Tables available to `$TABLE`/search this turn (CT-21). */
  tables: ContinuationTableData[];
  /** Live context rules refreshed every turn (CT-09/CT-30). */
  contextExtractRules: readonly ContinuationContextRule[];
  contextExcludeRules: readonly ContinuationContextRule[];
  /** Live agent prompts refreshed every turn (CT-09). */
  agentPrompts: Readonly<Record<string, string>>;
  /** Per-turn web budget (rounds/pages/blocked domains; CT-29). */
  webBudget: ContinuationWebResearchBudget;
  /** Whether handoff summarization may spend AI calls this turn (CT-27). */
  handoffSemantic: boolean;
  /** Subagent tool-round budget for workflow steps (CT-10). */
  maxExtraReads: number;
  /** Trailing AI floors injected in full (CT-10); 0 = none. */
  storyTailFloors: number;
  /** Readable story window size in AI floors; <=0 = no limit (CT-21). */
  storyWindowFloors: number;
}

function strValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function numValue(value: unknown, fallback: number): number {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

/** Full default entry per writable module (missing fields are filled, never invented beyond schema). */
function moduleEntryDefaults(module: WritableModule, settledIndex: number): Record<string, unknown> {
  switch (module) {
    case 'hooks':
      return {
        summary: '', status: 'planted', importance: 'mid',
        plantedIndex: settledIndex, updatedIndex: settledIndex,
        plannedPayoff: '', retired: false, retiredReason: '',
      };
    case 'infoGap':
      return {
        topic: '', objectiveFact: '', readerKnown: '', characterKnowledge: [],
        revealStatus: 'unrevealed', revealIndex: null, retired: false, retiredReason: '',
      };
    case 'constraints':
      return { text: '', reason: '', createdIndex: settledIndex };
    case 'storyArc':
      return {
        scope: 'volume', title: '', direction: '', escalation: '', withheld: '',
        status: 'planned', stageNumbers: [], completionStageNumber: null,
        completionState: '', continuationRationale: '', retired: false, retiredReason: '',
      };
    case 'chronology':
      return {
        anchor: '', elapsed: '', precision: 'unknown', transition: '',
        evidenceIndexes: [], updatedIndex: settledIndex, retired: false, retiredReason: '',
      };
    case 'webRefs':
      return {
        title: '', source: 'web', url: '', query: '', tags: [], brief: '',
        summary: '', sourceStatus: 'ok', fetchedAt: 0, retired: false, retiredReason: '',
      };
  }
}

const HOOK_STATUS_VALUES: readonly string[] = ['planted', 'reinforced', 'misled', 'partially_paid', 'paid', 'abandoned'];
const REVEAL_STATUS_VALUES: readonly string[] = ['unrevealed', 'partial', 'revealed'];
const STORY_ARC_STATUS_VALUES: readonly string[] = ['planned', 'active', 'done'];
const CHRONOLOGY_PRECISION_VALUES: readonly string[] = ['exact', 'approximate', 'unknown'];
const WEB_REF_SOURCE_VALUES: readonly string[] = ['moegirl', 'wikipedia_zh', 'wikipedia_en', 'baidu', 'web'];
const WEB_REF_STATUS_VALUES: readonly string[] = ['ok', 'unavailable', 'blocked'];

/** Coerces a loose JSON record into a typed module entry (defaults + enum clamps). */
function coerceModuleEntry<M extends WritableModule>(
  module: M,
  record: Record<string, unknown>,
  settledIndex: number,
): ModuleEntryMap[M] | null {
  const id = strValue(record['id']).trim();
  if (!id) return null;
  const merged: Record<string, unknown> = {
    ...moduleEntryDefaults(module, settledIndex),
    ...record,
    id,
  };
  if (module === 'hooks') {
    if (!HOOK_STATUS_VALUES.includes(strValue(merged['status']))) merged['status'] = 'planted';
    const importance = strValue(merged['importance']);
    if (importance !== 'high' && importance !== 'mid' && importance !== 'low') merged['importance'] = 'mid';
  } else if (module === 'infoGap') {
    if (!REVEAL_STATUS_VALUES.includes(strValue(merged['revealStatus']))) merged['revealStatus'] = 'unrevealed';
    if (!Array.isArray(merged['characterKnowledge'])) merged['characterKnowledge'] = [];
  } else if (module === 'storyArc') {
    if (!STORY_ARC_STATUS_VALUES.includes(strValue(merged['status']))) merged['status'] = 'planned';
    if (strValue(merged['scope']) !== 'story' && strValue(merged['scope']) !== 'volume') merged['scope'] = 'volume';
    if (!Array.isArray(merged['stageNumbers'])) merged['stageNumbers'] = [];
  } else if (module === 'chronology') {
    if (!CHRONOLOGY_PRECISION_VALUES.includes(strValue(merged['precision']))) merged['precision'] = 'unknown';
    if (!Array.isArray(merged['evidenceIndexes'])) merged['evidenceIndexes'] = [];
  } else if (module === 'webRefs') {
    if (!WEB_REF_SOURCE_VALUES.includes(strValue(merged['source']))) merged['source'] = 'web';
    if (!WEB_REF_STATUS_VALUES.includes(strValue(merged['sourceStatus']))) merged['sourceStatus'] = 'ok';
    if (!Array.isArray(merged['tags'])) merged['tags'] = [];
  }
  return merged as unknown as ModuleEntryMap[M];
}

function parseMaterialJsonRecords(content: string): Record<string, unknown>[] {
  try {
    const parsed: unknown = JSON.parse(content);
    if (Array.isArray(parsed)) {
      return parsed.filter(isRecordValue);
    }
    if (isRecordValue(parsed)) return [parsed];
    return [];
  } catch {
    return [];
  }
}

/** Builds the typed module snapshot the write transaction operates on. */
function buildModuleSnapshot(
  materialStore: ContinuationMaterialStore,
  chatId: string | null,
  settledIndex: number,
  now: number,
  preserve?: ContinuationModuleSnapshot | null,
): ContinuationModuleSnapshot {
  const snapshot = createEmptyModuleSnapshot(now);
  snapshot.settledThroughIndex = settledIndex;
  // CT-25: revisions survive per-turn rebuilds (material-store counters are
  // authoritative across runs; the preserved in-run snapshot can be ahead
  // after transaction commits whose persist raced the rebuild).
  for (const module of WRITABLE_MODULES) {
    const stored = materialStore.getModuleRevision(module, chatId ?? undefined);
    const carried = preserve?.revisions[module] ?? 0;
    snapshot.revisions[module] = Math.max(stored, carried);
  }
  snapshot.revisions.userRequirements = Math.max(
    materialStore.getModuleRevision('userRequirements', chatId ?? undefined),
    preserve?.revisions.userRequirements ?? 0,
  );
  for (const module of WRITABLE_MODULES) {
    const entries: unknown[] = [];
    for (const material of materialStore.list(module, chatId ?? undefined)) {
      for (const record of parseMaterialJsonRecords(material.content)) {
        const entry = coerceModuleEntry(module, record, settledIndex);
        if (entry) entries.push(entry);
      }
    }
    (snapshot as unknown as Record<string, unknown>)[module] = entries;
  }
  // CT-25: userRequirements load/preserve (never reset to [] on rebuild).
  const userReqMaterials = materialStore.list('userRequirements', chatId ?? undefined);
  let userRequirements: string[] = [];
  for (const material of userReqMaterials) {
    try {
      const parsed: unknown = JSON.parse(material.content);
      if (Array.isArray(parsed)) {
        userRequirements = parsed.map((value) => String(value ?? '')).filter((value) => value.trim().length > 0);
      } else if (typeof parsed === 'string' && parsed.trim()) {
        userRequirements = [parsed];
      }
    } catch {
      // Non-JSON legacy record: keep preserved values below.
    }
  }
  snapshot.userRequirements = userRequirements.length > 0 || userReqMaterials.length > 0
    ? userRequirements
    : [...(preserve?.userRequirements ?? [])];
  snapshot.pendingFixes = preserve?.pendingFixes ? [...preserve.pendingFixes] : [];
  return snapshot;
}

// ─── Restricted SQL write-set parser (agent stageWrite port) ─────────────────

/** Blanks string-literal contents so multi-statement / comment guards see structure only. */
function maskSqlStringLiterals(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += '""';
      i += 1;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

type SqlLiteralResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

/** Parses one SQL literal token (string / number / NULL / boolean). */
function parseSqlLiteral(token: string): SqlLiteralResult {
  const trimmed = token.trim();
  if (!trimmed) return { ok: false };
  const first = trimmed[0]!;
  if (first === "'" || first === '"') {
    const quote = first;
    let value = '';
    let i = 1;
    while (i < trimmed.length) {
      const ch = trimmed[i]!;
      if (ch === quote) {
        if (trimmed[i + 1] === quote) {
          value += quote;
          i += 2;
          continue;
        }
        if (trimmed.slice(i + 1).trim().length > 0) return { ok: false };
        return { ok: true, value };
      }
      value += ch;
      i += 1;
    }
    return { ok: false };
  }
  if (/^null$/i.test(trimmed)) return { ok: true, value: null };
  if (/^true$/i.test(trimmed)) return { ok: true, value: true };
  if (/^false$/i.test(trimmed)) return { ok: true, value: false };
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return { ok: true, value: Number(trimmed) };
  return { ok: false };
}

/** Splits a VALUES/SET fragment on top-level commas (string-aware). */
function splitSqlTopLevel(text: string): string[] | null {
  const parts: string[] = [];
  let current = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"') {
      const quote = ch;
      current += ch;
      i += 1;
      let closed = false;
      while (i < text.length) {
        current += text[i]!;
        if (text[i] === quote) {
          if (text[i + 1] === quote) {
            current += text[i + 1]!;
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return null;
      continue;
    }
    if (ch === ',') {
      parts.push(current);
      current = '';
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  parts.push(current);
  return parts;
}

/** Splits a write batch on top-level semicolons (string-aware; CT-25/P0-05). */
function splitSqlStatements(sql: string): string[] {
  const parts: string[] = [];
  let current = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "'" || ch === '"') {
      const quote = ch;
      current += ch;
      i += 1;
      while (i < sql.length) {
        current += sql[i]!;
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            current += sql[i + 1]!;
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === ';') {
      const trimmed = current.trim();
      if (trimmed) parts.push(trimmed);
      current = '';
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  const trimmed = current.trim();
  if (trimmed) parts.push(trimmed);
  return parts;
}

const SQL_TABLE_MODULE_MAP: Readonly<Record<string, WritableModule | 'userRequirements'>> = {
  hooks: 'hooks',
  info_gap: 'infoGap',
  infogap: 'infoGap',
  constraints: 'constraints',
  story_arc: 'storyArc',
  storyarc: 'storyArc',
  chronology: 'chronology',
  web_refs: 'webRefs',
  webrefs: 'webRefs',
  user_requirements: 'userRequirements',
  userrequirements: 'userRequirements',
};

function sqlTableToModule(table: string): WritableModule | 'userRequirements' | null {
  const normalized = table.trim().toLowerCase();
  const bare = normalized.startsWith('mod_') ? normalized.slice(4) : normalized;
  return SQL_TABLE_MODULE_MAP[bare] ?? SQL_TABLE_MODULE_MAP[normalized] ?? null;
}

type ParsedRestrictedWrite =
  | {
      readonly kind: 'upsert' | 'patch' | 'retire';
      readonly module: WritableModule;
      readonly id: string;
      readonly fields: Readonly<Record<string, unknown>>;
      readonly expectedRevision?: number;
    }
  | { readonly kind: 'userRequirements'; readonly values: readonly string[] };

type ParsedWriteResult =
  | { readonly ok: true; readonly write: ParsedRestrictedWrite }
  | { readonly ok: false; readonly message: string };

/**
 * Parses the restricted INSERT/UPDATE/DELETE dialect the agent prompts teach
 * into a typed write op. Anything outside the grammar is rejected with a
 * correction hint (multi-statement, DDL, subqueries, unknown tables).
 */
function parseRestrictedWriteSql(sql: string, reason?: string): ParsedWriteResult {
  const reject = (message: string): ParsedWriteResult => ({ ok: false, message });
  const text = (sql ?? '').trim();
  if (!text) return reject('SQL 为空：请提供一条受限 INSERT/UPDATE/DELETE 语句。');
  const masked = maskSqlStringLiterals(text);
  if (/--|\/\*/.test(masked)) return reject('SQL 含注释，已拒绝：请只提交一条纯写语句。');
  const withoutTrailingSemi = masked.trim().replace(/;+\s*$/, '');
  if (withoutTrailingSemi.includes(';')) {
    return reject('SQL 含多条语句，已拒绝：一批只允许一条受限写语句。');
  }

  const idLiteral = String.raw`('(?:[^']|'')*'|"(?:[^"]*)")`;
  const insertMatch = /^insert\s+into\s+([A-Za-z_][\w]*)\s*(?:\(([^)]*)\))?\s*values\s*\(([\s\S]*)\)\s*;?\s*$/i.exec(text);
  if (insertMatch) {
    const table = insertMatch[1]!;
    const module = sqlTableToModule(table);
    if (!module) return reject(`未知表「${table}」：只允许 hooks、info_gap、constraints、story_arc、chronology、web_refs、user_requirements。`);
    const colsRaw = insertMatch[2];
    const valuesRaw = insertMatch[3]!;
    const valueParts = splitSqlTopLevel(valuesRaw);
    if (!valueParts) return reject('VALUES 字面量不完整（引号未闭合）。');
    const values: unknown[] = [];
    for (const part of valueParts) {
      const lit = parseSqlLiteral(part);
      if (!lit.ok) return reject(`VALUES 含无法解析的字面量：${part.trim().slice(0, 40)}`);
      values.push(lit.value);
    }
    let cols: string[];
    if (colsRaw && colsRaw.trim()) {
      cols = colsRaw.split(',').map((c) => c.trim().toLowerCase());
    } else if (values.length === 2) {
      cols = ['id', 'payload'];
    } else {
      return reject('INSERT 缺少列名列表：请写明列名，如 INSERT INTO hooks (id, summary) VALUES (\'H001\', \'...\')。');
    }
    if (cols.length !== values.length) return reject('INSERT 列数与 VALUES 个数不一致。');
    const record: Record<string, unknown> = {};
    cols.forEach((col, idx) => {
      record[col] = values[idx];
    });
    let fields: Record<string, unknown> = record;
    const payload = record['payload'];
    if (typeof payload === 'string') {
      try {
        const parsedPayload: unknown = JSON.parse(payload);
        if (isRecordValue(parsedPayload)) {
          // The id column stays authoritative when the payload omits it.
          fields = { ...parsedPayload, ...(record['id'] !== undefined ? { id: record['id'] } : {}) };
        }
      } catch {
        return reject('payload 列必须是 JSON 对象字符串。');
      }
    }
    if (module === 'userRequirements') {
      const listRaw: unknown = fields['payload'] ?? fields['values'];
      let list: string[] = [];
      if (Array.isArray(listRaw)) {
        list = listRaw.map((v) => String(v ?? '')).filter((v) => v.trim().length > 0);
      } else if (typeof payload === 'string') {
        try {
          const parsedList: unknown = JSON.parse(payload);
          if (Array.isArray(parsedList)) list = parsedList.map((v) => String(v ?? '')).filter((v) => v.trim().length > 0);
        } catch {
          return reject('user_requirements 的 payload 必须是字符串 JSON 数组。');
        }
      }
      return { ok: true, write: { kind: 'userRequirements', values: list } };
    }
    const id = strValue(fields['id']).trim();
    if (!id) return reject('INSERT 缺少非空 id。');
    let expectedRevision: number | undefined;
    const expectedRaw = fields['expected_revision'] ?? fields['expectedRevision'];
    if (typeof expectedRaw === 'number' && Number.isFinite(expectedRaw)) {
      expectedRevision = Math.floor(expectedRaw);
    }
    delete fields['expected_revision'];
    delete fields['expectedRevision'];
    return {
      ok: true,
      write: {
        kind: 'upsert',
        module,
        id,
        fields,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      },
    };
  }

  const updateMatch = new RegExp(
    String.raw`^update\s+([A-Za-z_][\w]*)\s+set\s+([\s\S]+?)\s+where\s+id\s*=\s*${idLiteral}(?:\s+and\s+expected_revision\s*=\s*(\d+))?\s*;?\s*$`,
    'i',
  ).exec(text);
  if (updateMatch) {
    const table = updateMatch[1]!;
    const module = sqlTableToModule(table);
    if (!module || module === 'userRequirements') {
      return reject(`表「${table}」不支持 UPDATE：只允许对条目型模块按 id 更新。`);
    }
    const idLit = parseSqlLiteral(updateMatch[3]!);
    if (!idLit.ok || typeof idLit.value !== 'string' || !idLit.value.trim()) {
      return reject('UPDATE 的 WHERE id 必须是字符串字面量。');
    }
    const setParts = splitSqlTopLevel(updateMatch[2]!);
    if (!setParts) return reject('SET 子句字面量不完整（引号未闭合）。');
    const fields: Record<string, unknown> = {};
    for (const part of setParts) {
      const eq = part.indexOf('=');
      if (eq < 0) return reject(`SET 片段缺少等号：${part.trim().slice(0, 40)}`);
      const col = part.slice(0, eq).trim().toLowerCase();
      if (!/^[a-z_][\w]*$/.test(col)) return reject(`SET 列名非法：${col}`);
      const lit = parseSqlLiteral(part.slice(eq + 1));
      if (!lit.ok) return reject(`SET ${col} 的值无法解析。`);
      fields[col] = lit.value;
    }
    let expectedRevision: number | undefined;
    const expectedRaw = fields['expected_revision'];
    if (typeof expectedRaw === 'number' && Number.isFinite(expectedRaw)) {
      expectedRevision = Math.floor(expectedRaw);
      delete fields['expected_revision'];
    }
    if (typeof updateMatch[4] === 'string' && updateMatch[4]) {
      expectedRevision = Number.parseInt(updateMatch[4], 10);
    }
    if (Object.keys(fields).length === 0) return reject('UPDATE 的 SET 为空。');
    return {
      ok: true,
      write: {
        kind: 'patch',
        module,
        id: idLit.value.trim(),
        fields,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        ...(reason ? {} : {}),
      },
    };
  }

  const deleteMatch = new RegExp(
    String.raw`^delete\s+from\s+([A-Za-z_][\w]*)\s+where\s+id\s*=\s*${idLiteral}\s*;?\s*$`,
    'i',
  ).exec(text);
  if (deleteMatch) {
    const table = deleteMatch[1]!;
    const module = sqlTableToModule(table);
    if (!module || module === 'userRequirements') {
      return reject(`表「${table}」不支持 DELETE：只允许删除条目型模块条目。`);
    }
    const idLit = parseSqlLiteral(deleteMatch[2]!);
    if (!idLit.ok || typeof idLit.value !== 'string' || !idLit.value.trim()) {
      return reject('DELETE 的 WHERE id 必须是字符串字面量。');
    }
    return {
      ok: true,
      write: { kind: 'retire', module, id: idLit.value.trim(), fields: {} },
    };
  }

  return reject('只允许单条受限 INSERT INTO <表>(列) VALUES(字面量) / UPDATE <表> SET 列=字面量 WHERE id=\'...\' / DELETE FROM <表> WHERE id=\'...\'。');
}

function abortErrorLike(): Error {
  const error: Error = new Error('Continuation agent port aborted');
  error.name = 'AbortError';
  return error;
}

const MODULE_READ_ADDRESS_MAP: Readonly<Record<string, WritableModule | 'userRequirements'>> = {
  hooks: 'hooks',
  hooks_ledger: 'hooks',
  infogap: 'infoGap',
  info_gap: 'infoGap',
  constraints: 'constraints',
  storyarc: 'storyArc',
  story_arc: 'storyArc',
  chronology: 'chronology',
  webrefs: 'webRefs',
  web_refs: 'webRefs',
  userrequirements: 'userRequirements',
  user_requirements: 'userRequirements',
};

/** Parses `$MODULE` / `$MODULE:ID` read addresses. */
function parseModuleReadAddress(
  label: string,
): { readonly module: WritableModule | 'userRequirements'; readonly id?: string } | null {
  const match = /^\$([A-Za-z_]+)(?:\s*[:：]\s*(.+))?$/.exec(label.trim());
  if (!match) return null;
  const key = match[1]!.toLowerCase();
  const module = MODULE_READ_ADDRESS_MAP[key];
  if (!module) return null;
  const idRaw = match[2]?.trim();
  return idRaw ? { module, id: idRaw } : { module };
}

function mapSearchScopes(
  scopes: readonly AgentSearchScope[],
): readonly ('materials' | 'tables' | 'chat' | 'modules' | 'story' | 'outline' | 'worldbook')[] {
  const valid: ReadonlySet<string> = new Set(['materials', 'tables', 'chat', 'modules', 'story', 'outline', 'worldbook']);
  const out: ('materials' | 'tables' | 'chat' | 'modules' | 'story' | 'outline' | 'worldbook')[] = [];
  for (const scope of scopes) {
    if (valid.has(scope) && !out.includes(scope as 'story')) out.push(scope as 'story');
  }
  return out.length > 0 ? out : ['materials', 'tables', 'chat', 'modules', 'story', 'outline', 'worldbook'];
}

function aiRoleKind(role: string): AgentConversationMessage['kind'] {
  if (role === 'system') return 'system';
  if (role === 'user') return 'user';
  if (role === 'assistant') return 'agent';
  return 'runtime';
}

/** Maps loop transcript messages to compactor messages grouped by user turn. */
function aiMessagesToConversation(messages: readonly AiChatMessage[]): AgentConversationMessage[] {
  let turn = 0;
  return messages.map((message, index) => {
    if (message.role === 'user') turn += 1;
    return {
      id: index + 1,
      kind: aiRoleKind(message.role),
      text: message.content,
      digest: truncateText(message.content, 160),
      turnKey: `iter-${turn}`,
      at: 0,
    };
  });
}

function aiMessagesToHandoffSource(messages: readonly AiChatMessage[]): HandoffSourceMessage[] {
  let turn = 0;
  return messages.map((message) => {
    if (message.role === 'user') turn += 1;
    return {
      kind: aiRoleKind(message.role),
      text: message.content,
      digest: truncateText(message.content, 160),
      turnKey: `iter-${turn}`,
    };
  });
}

function webToolQuery(tool: AgentWebToolCall): string {
  switch (tool.kind) {
    case 'encyclopedia_search':
    case 'web_search':
      return tool.query.trim();
    case 'encyclopedia_read':
      return tool.title.trim();
    case 'web_read':
      return tool.url.trim();
  }
}

/**
 * Stateful runner coordinating active continuation session loops.
 */
export class ContinuationRunner {
  private readonly aiGateway: IAiGateway;
  private readonly materialStore: ContinuationMaterialStore;
  private readonly epochGuard: EpochGuard | undefined;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly maxRetriesPerTurn: number;
  private readonly maxTurnLogs: number;
  private readonly internalAiRetryLimit: number;
  private readonly agentPrompts: Readonly<Record<string, string>>;
  private readonly finalReview: ContinuationFinalReviewConfig;
  private readonly workflow: ContinuationWorkflowConfig;
  private readonly historyTokenBudget: number;
  private readonly maxConsecutivePressureTurns: number;
  private readonly contextExtractRules: readonly ContinuationContextRule[];
  private readonly contextExcludeRules: readonly ContinuationContextRule[];
  private readonly webResearchProvider: ((query: string) => Promise<string>) | undefined;
  private readonly host: IHostGateway | undefined;
  private readonly agenticModeDefault: boolean;
  private readonly promptCacheDefault: boolean;
  private runCacheInstance: ContinuationRunCache | undefined;
  private readonly sqlWriteExecutor: SqlWriteExecutor | undefined;
  private readonly webResearchPageCharLimit: number;
  private readonly handoffSemantic: boolean;
  private readonly agentReadTokenBudget: number | string;
  private readonly agentReadFallbackTokens: number;
  private readonly driftDetector = new ContinuationPromptDriftDetector();
  private readonly activeRuns = new Map<string, ActiveRunControl>();
  private readonly worldbookBySession = new Map<string, ContinuationWorldbookSnapshot>();
  private readonly handoffBySession = new Map<string, ContinuationHandoffLedgerV2>();
  private readonly driftBySession = new Map<string, ContinuationPromptDriftReport>();
  private readonly getSettingsProvider: ContinuationRunnerOptions['getSettings'];
  private readonly getChatFloorsProvider: ContinuationRunnerOptions['getChatFloors'];
  private readonly getTablesProvider: ContinuationRunnerOptions['getTables'];
  private readonly staticTables: readonly ContinuationTableData[];
  private readonly onRequestNextStageDefault: ContinuationNextStageCallback | undefined;
  private readonly onEventDefault: ((event: AgentMainLoopEvent) => void) | undefined;
  private readonly autoNextStageDefault: boolean;
  private readonly constructorLive: ContinuationLiveSettings;
  private readonly openingWorkflowDefault: boolean;
  /** Read gates survive run() boundaries per session so budgets resume (CT-22). */
  private readonly readGateBySession = new Map<string, AgentReadGate>();
  /** Session-stream agent events, capped (CT-23). */
  private readonly eventLogBySession = new Map<string, AgentMainLoopEvent[]>();

  constructor(options: ContinuationRunnerOptions) {
    this.aiGateway = options.aiGateway;
    this.materialStore = options.materialStore;
    this.epochGuard = options.epochGuard;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.maxRetriesPerTurn = Math.max(
      0,
      Math.floor(options.maxRetriesPerTurn ?? DEFAULT_MAX_RETRIES_PER_TURN),
    );
    this.maxTurnLogs = Math.max(1, Math.floor(options.maxTurnLogs ?? DEFAULT_MAX_TURN_LOGS));
    this.internalAiRetryLimit = Math.max(
      0,
      Math.floor(options.internalAiRetryLimit ?? DEFAULT_INTERNAL_AI_RETRY_LIMIT),
    );
    this.agentPrompts = options.agentPrompts ?? {};
    this.finalReview = options.finalReview ?? {};
    this.workflow = options.workflow ?? {};
    this.historyTokenBudget = Math.max(0, Math.floor(options.historyTokenBudget ?? 0));
    this.maxConsecutivePressureTurns = Math.max(0, Math.floor(options.maxConsecutivePressureTurns ?? 0));
    this.contextExtractRules = options.contextExtractRules ?? [];
    this.contextExcludeRules = options.contextExcludeRules ?? [];
    this.webResearchProvider = options.webResearchProvider;
    this.host = options.host;
    this.agenticModeDefault = options.agenticMode === true;
    this.promptCacheDefault = options.promptCacheEnabled === true;
    this.runCacheInstance = options.runCache;
    this.sqlWriteExecutor = options.sqlWriteExecutor;
    this.webResearchPageCharLimit = Math.max(
      0,
      Math.floor(options.webResearchPageCharLimit ?? 4000),
    );
    this.handoffSemantic = options.handoffSemantic === true;
    this.agentReadTokenBudget = options.agentReadTokenBudget ?? 0;
    this.agentReadFallbackTokens = Math.max(0, Math.floor(options.agentReadFallbackTokens ?? 0));
    this.getSettingsProvider = options.getSettings;
    this.getChatFloorsProvider = options.getChatFloors;
    this.getTablesProvider = options.getTables;
    this.staticTables = options.tables ?? [];
    this.onRequestNextStageDefault = options.onRequestNextStage;
    this.onEventDefault = options.onEvent;
    this.autoNextStageDefault = options.autoNextStage !== false;
    this.openingWorkflowDefault = options.openingWorkflowEnabled !== false;
    this.constructorLive = {
      ...(options.storyWindowFloors !== undefined ? { storyWindowFloors: options.storyWindowFloors } : {}),
      ...(options.storyTailFloors !== undefined ? { storyTailFloors: options.storyTailFloors } : {}),
      ...(options.loopDelaySeconds !== undefined ? { loopDelaySeconds: options.loopDelaySeconds } : {}),
      ...(options.webResearch ? { webResearch: options.webResearch } : {}),
      ...(options.totalDurationMs !== undefined ? { totalDurationMs: options.totalDurationMs } : {}),
      ...(options.autoNextStage !== undefined ? { autoNextStage: options.autoNextStage } : {}),
      ...(options.worldbookSourceMode !== undefined ? { worldbookSourceMode: options.worldbookSourceMode } : {}),
      ...(options.worldbookManualBookNames !== undefined ? { worldbookManualBookNames: options.worldbookManualBookNames } : {}),
      ...(options.worldbookEnabledEntriesByBook !== undefined ? { worldbookEnabledEntriesByBook: options.worldbookEnabledEntriesByBook } : {}),
      ...(options.worldbookConfig !== undefined ? { worldbookConfig: options.worldbookConfig } : {}),
      ...(options.handoffSemantic !== undefined ? { handoffSemantic: options.handoffSemantic } : {}),
    };
  }

  /** Session-stream agent events recorded for a session (CT-23), capped. */
  getSessionEventLog(sessionId: string): readonly AgentMainLoopEvent[] {
    return [...(this.eventLogBySession.get(sessionId) ?? [])];
  }

  private recordSessionEvent(sessionId: string, event: AgentMainLoopEvent): void {
    let log = this.eventLogBySession.get(sessionId);
    if (!log) {
      log = [];
      this.eventLogBySession.set(sessionId, log);
    }
    log.push(event);
    if (log.length > 1000) log.splice(0, log.length - 1000);
  }

  /** Run cache in use (created lazily when prompt cache is enabled). */
  getRunCache(): ContinuationRunCache | undefined {
    return this.runCacheInstance;
  }

  /** Last worldbook snapshot captured for a session (per-run, read-only). */
  getLastWorldbookSnapshot(sessionId: string): ContinuationWorldbookSnapshot | undefined {
    const snapshot = this.worldbookBySession.get(sessionId);
    return snapshot ? { ...snapshot, entries: snapshot.entries.slice() } : undefined;
  }

  /** Structured V2 handoff ledger carried across stages for a session. */
  getHandoffLedger(sessionId: string): ContinuationHandoffLedgerV2 | null {
    const ledger = this.handoffBySession.get(sessionId);
    return ledger ? cloneHandoffLedgerV2(ledger) : null;
  }

  /** Last prompt prefix-drift report observed for a session. */
  getLastPromptDriftReport(sessionId: string): ContinuationPromptDriftReport | undefined {
    return this.driftBySession.get(sessionId);
  }

  /** Synchronous in-memory run-cache load (iteration resume diagnostics). */
  getCachedRunState(chatId: string, sessionId: string): ContinuationRunResumeState | null {
    return this.runCacheInstance?.load(chatId, sessionId) ?? null;
  }

  private ensureRunCache(): ContinuationRunCache {
    // The constructor-injected cache wins; otherwise a runner-local
    // in-memory cache backs iteration checkpoints for this instance.
    if (!this.runCacheInstance) {
      this.runCacheInstance = createContinuationRunCache({
        clock: this.clock,
        logger: this.logger,
      });
    }
    return this.runCacheInstance;
  }

  /**
   * Records one outbound prompt sequence with the prefix-drift detector.
   * Composer and main-loop prompts use distinct scopes (CT-31) so alternating
   * families never read as drift on every turn.
   */
  private observeDrift(sessionId: string, messages: readonly AiChatMessage[], scope: string = 'composer'): void {
    const report = this.driftDetector.observe(
      `cont-${sessionId}:${scope}`,
      messages.map((message) => ({
        role: message.role,
        content: message.content,
        cachePrefix: message.role === 'system',
      })),
    );
    this.driftBySession.set(sessionId, report);
  }

  /** Re-summarizes the V2 handoff ledger from turn logs (AI-backed when opted in via settings; CT-27). */
  private async refreshHandoffLedger(
    sessionId: string,
    turnLogs: ContinuationSessionState['turnLogs'],
    signal?: AbortSignal,
    aiEnabled?: boolean,
  ): Promise<void> {
    const previous = this.handoffBySession.get(sessionId) ?? null;
    const useAi = aiEnabled ?? this.handoffSemantic;
    const result = await summarizeStageHandoffV2(
      useAi ? this.aiGateway : null,
      {
        previous,
        messages: turnLogsToHandoffMessages(turnLogs),
        ...(signal ? { signal } : {}),
        now: (): number => this.clock.now(),
      },
    );
    this.handoffBySession.set(sessionId, result.state);
    // CT-27: persist the ledger into the run cache (separate '__handoff__'
    // chat slot so it never clobbers the turn checkpoint) so a recreated
    // runner can restore it on resume instead of rebuilding from text only.
    const cache = this.runCacheInstance;
    if (cache) {
      void cache.save({
        chatId: '__handoff__',
        sessionId,
        cursorKey: `${sessionId}#handoff`,
        checkpoint: { handoffLedger: result.state },
      }).catch((): void => undefined);
    }
  }

  isRunning(sessionId: string): boolean {
    return this.activeRuns.has(sessionId);
  }

  pause(sessionId: string): boolean {
    const control = this.activeRuns.get(sessionId);
    if (!control) {
      return false;
    }
    control.stopMode = 'immediate';
    control.controller.abort(new Error('Continuation paused manually'));
    return true;
  }

  stopAfterInflight(sessionId: string): boolean {
    const control = this.activeRuns.get(sessionId);
    if (!control) {
      return false;
    }
    if (control.stopMode === 'none') {
      control.stopMode = 'after_inflight';
    }
    return true;
  }

  abortAll(): void {
    for (const control of this.activeRuns.values()) {
      control.stopMode = 'immediate';
      control.controller.abort(new Error('Continuation runner disposed'));
    }
    this.activeRuns.clear();
  }

  /** Applies live context extract/exclude rules to one text block (CT-30). */
  private applyContextRules(ctx: AgenticRunContext, text: string): string {
    if ((ctx.contextExtractRules?.length ?? 0) === 0 && (ctx.contextExcludeRules?.length ?? 0) === 0) return text;
    return applyContinuationContextRules(text, ctx.contextExtractRules ?? [], ctx.contextExcludeRules ?? []);
  }

  private renderOutlineWindow(ctx: AgenticRunContext): string {
    const outlines = ctx.allOutlines.length > 0 ? ctx.allOutlines : [ctx.outline];
    const lines = outlines.map((outline, position) => {
      const marker = position === outlines.findIndex((o) => o.stageIndex === ctx.outline.stageIndex) ? '← 当前阶段' : '';
      const beats = outline.beats.map((beat, i) => `    ${i + 1}. ${beat}`).join('\n');
      return `第 ${outline.stageIndex} 阶段「${outline.title}」[${outline.status}] 目标：${outline.goal || '（无）'}（目标 ${outline.targetTurns} 轮${marker}）\n${beats}`;
    });
    return `大纲窗口（共 ${outlines.length} 个阶段，当前第 ${ctx.outline.stageIndex} 阶段「${ctx.outline.title}」第 ${ctx.turnIndex + 1}/${ctx.outline.targetTurns} 轮）：\n${lines.join('\n')}`;
  }

  private renderStoryCatalog(ctx: AgenticRunContext): string {
    if (ctx.windowFloors.length === 0 && ctx.chatFloors.length === 0) {
      return ctx.turnLogs.length > 0
        ? ctx.turnLogs.map((log) => `- 轮次 ${log.turnIndex}｜${truncateText(log.generatedSummary ?? log.instruction, 60)}`).join('\n')
        : '（尚无可读的正文楼层：未注入宿主聊天楼层）';
    }
    const hidden = ctx.chatFloors.filter((f) => f.isAi).length - ctx.windowFloors.length;
    const head = hidden > 0 ? `更早的 ${hidden} 个 AI 楼层不在可读窗口内；需要时用 $TABLE 或事件概览回溯。\n` : '';
    const lines = ctx.windowFloors.map((floor) => `- 楼层 ${floor.index}｜约 ${floor.text.length} 字｜开头：${truncateText(floor.text, 40)}｜读取地址 $STORY_RANGE:${floor.index}-${floor.index}`);
    return `${head}可读窗口内的 AI 正文楼层索引：\n${lines.join('\n')}`;
  }

  private resolveTableAddress(ctx: AgenticRunContext, label: string): string | null {
    const aliases: Readonly<Record<string, string>> = {
      $TABLE_GLOBAL: '全局',
      $TABLE_CHARACTERS: '角色',
      $TABLE_CHRONICLES: '纪要',
    };
    const upper = label.toUpperCase();
    let tableName = '';
    let range: { from: number; to: number } | undefined;
    const aliasHit = aliases[upper];
    const tableMatch = /^\$TABLE\s*[:：]\s*(.+)$/i.exec(label);
    if (aliasHit) {
      tableName = aliasHit;
    } else if (tableMatch) {
      const body = tableMatch[1]!.trim();
      const lastColon = body.lastIndexOf(':');
      const rangeMatch = lastColon >= 0 ? /^(\d+)\s*[-~至]\s*(\d+)$/.exec(body.slice(lastColon + 1).trim()) : null;
      const fullColon = lastColon >= 0 ? body.lastIndexOf('：') : -1;
      const rangeMatchFull = fullColon >= 0 ? /^(\d+)\s*[-~至]\s*(\d+)$/.exec(body.slice(fullColon + 1).trim()) : null;
      const matched = rangeMatch ?? rangeMatchFull;
      const cut = rangeMatch ? lastColon : rangeMatchFull ? fullColon : -1;
      if (matched && cut >= 0) {
        tableName = body.slice(0, cut).trim();
        range = { from: Number.parseInt(matched[1]!, 10), to: Number.parseInt(matched[2]!, 10) };
      } else {
        tableName = body;
      }
    } else {
      return null;
    }
    if (ctx.tables.length === 0) {
      return '（未注入表格数据：宿主未提供 getTables/表格读取通道，无法读取 $TABLE）';
    }
    const table = ctx.tables.find((candidate) => {
      const name = tableNameOf(candidate);
      return name === tableName || name.toLowerCase() === tableName.toLowerCase() || (tableName && name.includes(tableName));
    }) ?? (aliasHit ? ctx.tables.find((candidate) => tableNameOf(candidate).includes(tableName)) : undefined);
    if (!table) {
      return `（表格「${tableName}」不存在。可用表格：${ctx.tables.map(tableNameOf).filter(Boolean).join('、') || '（无）'}）`;
    }
    return renderTableData(table, range);
  }

  /** Resolves one agent read address to body text (materials / modules / worldbook / story / tables). */
  private resolveReadAddress(
    ctx: AgenticRunContext,
    address: string,
  ): { readonly label: string; readonly text: string; readonly module?: WritableModule; readonly id?: string } {
    const label = address.trim();

    const worldbookMatch = /^\$WORLDBOOK\s*[:：]\s*([^:：]+)\s*[:：]\s*(.+)$/i.exec(label);
    if (worldbookMatch) {
      const entry = readWorldbookSnapshotEntry(ctx.worldbookSnapshot, worldbookMatch[1]!.trim(), worldbookMatch[2]!.trim());
      return {
        label,
        text: entry
          ? `《${entry.bookName}》${entry.title}\n${this.applyContextRules(ctx, entry.content)}`
          : '（世界书条目不存在或未启用：请先用 worldbook_search 定位）',
      };
    }

    const materialMatch = /^\$MATERIAL\s*[:：]\s*(.+)$/i.exec(label);
    if (materialMatch) {
      const material = this.materialStore.get(materialMatch[1]!.trim(), ctx.chatId ?? undefined);
      return { label, text: material ? material.content : '（资料不存在）' };
    }

    // CT-21: table reads against real table data.
    const tableText = this.resolveTableAddress(ctx, label);
    if (tableText !== null) {
      return { label, text: tableText };
    }

    // CT-21: unsettled real history + outline window.
    if (/^\$HISTORY_UNSETTLED$/i.test(label)) {
      return {
        label,
        text: ctx.unsettledFloors.length > 0
          ? ctx.unsettledFloors.map((floor) => `【楼层 ${floor.index}】\n${this.applyContextRules(ctx, floor.text)}`).join('\n\n')
          : '（没有尚未结算的正文：当前窗口内 AI 楼层均已结算到楼层 ' + ctx.settledThroughIndex + '）',
      };
    }
    if (/^\$OUTLINE_WINDOW$/i.test(label)) {
      return { label, text: this.renderOutlineWindow(ctx) };
    }
    if (/^\$STORY_CATALOG$/i.test(label)) {
      return { label, text: this.renderStoryCatalog(ctx) };
    }
    if (/^\$STORY_TAIL$/i.test(label)) {
      const tailCount = Math.max(0, Math.floor(ctx.storyTailFloors));
      const tail = tailCount > 0 ? ctx.windowFloors.slice(-tailCount) : [];
      return {
        label,
        text: tail.length > 0
          ? tail.map((floor) => `【楼层 ${floor.index}】\n${this.applyContextRules(ctx, floor.text)}`).join('\n\n')
          : '（未注入正文尾部全文：storyTailFloors 未设置或窗口为空）',
      };
    }

    const moduleAddress = parseModuleReadAddress(label);
    if (moduleAddress) {
      const { module, id } = moduleAddress;
      if (module === 'userRequirements') {
        return { label, text: JSON.stringify(ctx.moduleSnapshot.userRequirements, null, 2) };
      }
      const entries = ctx.moduleSnapshot[module];
      if (id) {
        const entry = entries.find((item) => item.id === id);
        return {
          label,
          text: entry ? JSON.stringify(entry, null, 2) : '（该条目不存在）',
          module,
          id,
        };
      }
      return { label, text: JSON.stringify(entries, null, 2), module };
    }

    // CT-21: $STORY_RANGE against REAL host AI floors (window-limited),
    // falling back to turn logs only when no chat floors are available.
    const storyMatch = /^\$STORY(?:_RANGE)?\s*[:：]?\s*(\d+)\s*[-~至]\s*(\d+)$/i.exec(label);
    if (storyMatch) {
      const from = Number.parseInt(storyMatch[1]!, 10);
      const to = Number.parseInt(storyMatch[2]!, 10);
      if (ctx.chatFloors.length > 0) {
        const slice = ctx.windowFloors.filter((floor) => floor.index >= from && floor.index <= to);
        return {
          label,
          text: slice.length > 0
            ? slice.map((floor) => `【楼层 ${floor.index}】\n${this.applyContextRules(ctx, floor.text)}`).join('\n\n')
            : `（区间 ${from}-${to} 内没有可读窗口内的 AI 楼层）`,
        };
      }
      const slice = ctx.turnLogs.filter((log) => log.turnIndex >= from && log.turnIndex <= to);
      return {
        label,
        text: slice.length > 0
          ? slice.map((log) => `#${log.turnIndex} ${log.instruction}${log.generatedSummary ? `\n-> ${log.generatedSummary}` : ''}`).join('\n\n')
          : '（该剧情范围尚无记录）',
      };
    }

    if (/^\$STORY(?:_TEXT)?$/i.test(label)) {
      if (ctx.windowFloors.length > 0) {
        return {
          label,
          text: ctx.windowFloors.map((floor) => `【楼层 ${floor.index}】\n${this.applyContextRules(ctx, floor.text)}`).join('\n\n'),
        };
      }
      return {
        label,
        text: ctx.turnLogs.length > 0
          ? ctx.turnLogs.map((log) => `#${log.turnIndex} ${log.instruction}`).join('\n')
          : '（尚无剧情记录）',
      };
    }

    const hits = this.materialStore.searchMaterials(label.replace(/^\$/, ''), ctx.chatId ?? undefined, { maxResults: 5 });
    const hitText = hits.hits.map((hit) => `[${hit.scope}] ${hit.label}\n${hit.snippet}`).join('\n\n');
    return { label, text: hitText || '（无法解析的读取地址，请使用 $模块 / $模块:ID / $WORLDBOOK:书名:uid / $MATERIAL:id / $STORY_RANGE:a-b / $TABLE:表名 / $HISTORY_UNSETTLED / $OUTLINE_WINDOW）' };
  }

  /** Corpus for `searchContinuationCorpus` over materials/modules/worldbook/outline/story/tables/chat. */
  private buildCorpus(ctx: AgenticRunContext): ContinuationCorpus {
    const snapshot = ctx.moduleSnapshot;
    const hasFloors = ctx.chatFloors.length > 0;
    return {
      materials: this.materialStore.toCorpusMaterials(ctx.chatId ?? undefined),
      modules: {
        hooks: snapshot.hooks,
        infoGap: snapshot.infoGap,
        constraints: snapshot.constraints,
        storyArc: snapshot.storyArc,
        chronology: snapshot.chronology,
        webRefs: snapshot.webRefs,
      },
      worldbook: ctx.worldbookSnapshot.entries.map((entry) => ({
        bookName: entry.bookName,
        uid: entry.uid,
        title: entry.title,
        keys: entry.keys,
        content: this.applyContextRules(ctx, entry.content),
      })),
      outline: {
        title: ctx.outline.title,
        goal: ctx.outline.goal,
        beats: ctx.outline.beats,
      },
      tables: ctx.tables.map((table) => ({
        name: tableNameOf(table),
        content: [tableHeadersOf(table), ...tableRowsOf(table).map((row) =>
          Array.isArray(row) ? row : tableHeadersOf(table).map((header) => (row as Readonly<Record<string, unknown>>)[header]),
        )],
      })),
      chatHistory: hasFloors
        ? ctx.chatFloors.map((floor) => ({ index: floor.index, text: this.applyContextRules(ctx, floor.text) }))
        : undefined,
      storyFloors: hasFloors
        ? ctx.windowFloors.map((floor) => ({
            index: floor.index,
            text: this.applyContextRules(ctx, floor.text),
          }))
        : ctx.turnLogs.map((log) => ({
            index: log.turnIndex,
            text: `${log.instruction}${log.generatedSummary ? `\n-> ${log.generatedSummary}` : ''}`,
          })),
    };
  }

  /** Persists committed module entries back into the material store (canonical records). */
  private persistAppliedModules(ctx: AgenticRunContext, appliedModules: readonly string[]): void {
    for (const module of appliedModules) {
      if (WRITABLE_MODULES.includes(module as WritableModule)) {
        const writable = module as WritableModule;
        const entries = ctx.moduleSnapshot[writable];
        this.materialStore.replaceModuleMaterials({
          id: `module:${writable}`,
          moduleKey: writable,
          title: `${writable}（agent 写入）`,
          content: JSON.stringify(entries, null, 2),
          updatedAt: this.clock.now(),
        }, ctx.chatId ?? undefined);
      } else if (module === 'userRequirements') {
        this.materialStore.replaceModuleMaterials({
          id: 'module:userRequirements',
          moduleKey: 'userRequirements',
          title: 'userRequirements（agent 写入）',
          content: JSON.stringify(ctx.moduleSnapshot.userRequirements, null, 2),
          updatedAt: this.clock.now(),
        }, ctx.chatId ?? undefined);
      }
    }
  }

  /**
   * Applies stage writes through `AgentWriteTransaction` (CT-25/P0-05):
   * `finalize.constraints` registers via the constraint helper, a bare
   * `correct_materials` settlement pairs with a real floor settlement index,
   * multi-statement batches apply statement-by-statement, and every commit
   * passes the real settled index + AI-floor evidence whitelist.
   */
  private async applyStageWrite(
    ctx: AgenticRunContext,
    request: AgentStageWriteRequest,
  ): Promise<AgentStageWriteResult> {
    const settledIndex = typeof request.settlementStartIndex === 'number' && Number.isFinite(request.settlementStartIndex)
      ? Math.max(0, Math.floor(request.settlementStartIndex))
      : ctx.moduleSnapshot.settledThroughIndex;

    // finalize.constraints (main-loop `finalize` action path).
    if (request.constraints && (request.constraints.add.length > 0 || request.constraints.retire.length > 0)) {
      try {
        const result = applyConstraintRegistration(ctx.moduleSnapshot, request.constraints.add, request.constraints.retire, settledIndex, {
          now: this.clock.now(),
        });
        ctx.moduleSnapshot = result.snapshot;
        if (settledIndex !== result.snapshot.settledThroughIndex) {
          ctx.moduleSnapshot = { ...result.snapshot, settledThroughIndex: settledIndex };
        }
        this.persistAppliedModules(ctx, result.appliedModules.length > 0 ? result.appliedModules : ['constraints']);
        return {
          status: 'committed',
          message: `约束已登记（新增 ${request.constraints.add.length} 条，废除 ${request.constraints.retire.length} 条）。`,
          receipt: result.sqlStatements.map((s) => s.sql).join(';\n'),
        };
      } catch (error) {
        return { status: 'rejected', message: formatErrorMessage(error) };
      }
    }

    const sqlText = (request.sql ?? '').trim();
    if (!sqlText) {
      // Bare settlement rebase from `correct_materials` (real floor index, CT-25).
      if (request.source === 'correct_materials' && typeof request.settlementStartIndex === 'number') {
        ctx.moduleSnapshot = { ...ctx.moduleSnapshot, settledThroughIndex: settledIndex };
        ctx.settledThroughIndex = settledIndex;
        return { status: 'committed', message: `结算起点已更新为楼层 ${settledIndex}。` };
      }
      return { status: 'rejected', message: 'SQL 为空：请提供一条受限写语句，或在 correct_materials 中给出 settlementStartIndex。' };
    }

    const statements = splitSqlStatements(sqlText);
    if (statements.length <= 1) {
      return this.applySingleStageWrite(ctx, { ...request, sql: statements[0] ?? sqlText }, settledIndex);
    }
    const receipts: string[] = [];
    const applied: string[] = [];
    for (const statement of statements) {
      const single = await this.applySingleStageWrite(ctx, { ...request, sql: statement }, settledIndex);
      if (single.status === 'rejected') {
        return {
          status: 'rejected',
          message: `批量写入在第 ${receipts.length + 1} 条被拒：${single.message}${receipts.length ? `；已提交：${receipts.join('；')}` : ''}`,
          ...(receipts.length ? { receipt: receipts.join('\n') } : {}),
        };
      }
      receipts.push(single.message);
      if (single.receipt) applied.push(single.receipt);
    }
    return {
      status: 'committed',
      message: `批量写入已提交 ${statements.length} 条。`,
      receipt: applied.join(';\n') || receipts.join('\n'),
    };
  }

  /** Applies ONE restricted SQL write through `AgentWriteTransaction` (atomic). */
  private async applySingleStageWrite(
    ctx: AgenticRunContext,
    request: AgentStageWriteRequest,
    settledIndex: number,
  ): Promise<AgentStageWriteResult> {
    const parsed = parseRestrictedWriteSql(request.sql, request.reason);
    if ('message' in parsed) {
      return { status: 'rejected', message: parsed.message };
    }
    const write = parsed.write;
    const tx = new AgentWriteTransaction(ctx.moduleSnapshot, {
      readGate: ctx.readGate,
      // userRequirements is a main-agent-owned singleton (whole-list replace,
      // like constraint registration): no read-before-write gate applies.
      requireReadBeforeWrite: write.kind !== 'userRequirements',
      agentName: request.role,
      now: (): number => this.clock.now(),
      settledIndex,
      ...(ctx.allowedEvidenceIndexes ? { allowedEvidenceIndexes: ctx.allowedEvidenceIndexes } : {}),
      ...(write.kind !== 'userRequirements' && write.expectedRevision !== undefined
        ? { expectedRevisions: { [write.module]: write.expectedRevision } }
        : {}),
      ...(this.sqlWriteExecutor ? { sqlExecutor: this.sqlWriteExecutor } : {}),
    });
    if (write.kind === 'userRequirements') {
      tx.stageUserRequirements(write.values);
    } else if (write.kind === 'upsert') {
      const entry = {
        ...moduleEntryDefaults(write.module, settledIndex),
        ...write.fields,
        id: write.id,
      };
      tx.stageUpsert(write.module, entry as never);
    } else if (write.kind === 'patch') {
      tx.stagePatch(write.module, { ...write.fields, id: write.id } as never);
    } else {
      tx.stageRetire(write.module, write.id, request.reason?.trim() || 'agent 删除');
    }
    const dry = tx.dryRun();
    if (!dry.valid) {
      return {
        status: 'rejected',
        message: dry.errors.map((e) => `${e.module} ${e.path}: ${e.message}`).join('；') || '写入校验未通过。',
      };
    }
    const result = this.sqlWriteExecutor ? await tx.commit() : tx.commitSync();
    ctx.moduleSnapshot = result.snapshot;
    if (settledIndex !== result.snapshot.settledThroughIndex) {
      ctx.moduleSnapshot = { ...result.snapshot, settledThroughIndex: settledIndex };
    }
    this.persistAppliedModules(ctx, result.appliedModules);
    return {
      status: 'committed',
      message: `写入已提交（${result.appliedModules.join(', ') || '无模块'}）。`,
      receipt: result.sqlStatements.map((s) => s.sql).join(';\n'),
    };
  }

  /** Records one web result into the module snapshot `webRefs` and persists it (CT-29). */
  private recordWebRef(
    ctx: AgenticRunContext,
    ref: {
      readonly title: string;
      readonly source: string;
      readonly url: string;
      readonly query: string;
      readonly brief: string;
      readonly status: 'ok' | 'unavailable' | 'blocked';
    },
  ): void {
    const title = ref.title.trim();
    const url = ref.url.trim();
    if (!title || !url) return;
    const id = nextWebRefId(ctx.moduleSnapshot.webRefs);
    const brief = truncateText(ref.brief || title, 160);
    ctx.moduleSnapshot = {
      ...ctx.moduleSnapshot,
      webRefs: [...ctx.moduleSnapshot.webRefs, {
        id,
        title,
        source: (['moegirl', 'wikipedia_zh', 'wikipedia_en', 'baidu', 'web'].includes(ref.source) ? ref.source : 'web') as never,
        url,
        query: ref.query,
        tags: [],
        brief,
        summary: brief,
        sourceStatus: ref.status,
        fetchedAt: this.clock.now(),
        retired: false,
        retiredReason: '',
      }],
    };
    this.persistAppliedModules(ctx, ['webRefs']);
  }

  /** Wires every Wave 8A subsystem into the agent tool ports for one turn. */
  private buildAgentPorts(ctx: AgenticRunContext): AgentToolRuntimePorts {
    // CT-22: the read gate guards EVERY read family (read/search/worldbook/web)
    // and contextTokens grows by the gated batch size after each batch.
    const gateToolText = async (label: string, text: string): Promise<{ readonly allowed: boolean; readonly text: string }> => {
      const decision = await ctx.readGate.gateBatch([{ label, text }], ctx.contextTokens);
      if (!decision.allowed) return { allowed: false, text: decision.report };
      ctx.contextTokens += decision.batchTokens;
      return { allowed: true, text };
    };
    return {
      readMaterial: async (request) => {
        if (ctx.signal.aborted) throw abortErrorLike();
        const resolved = request.reads.map((addr) => this.resolveReadAddress(ctx, addr));
        const decision = await ctx.readGate.gateBatch(
          resolved.map((r) => ({ label: r.label, text: r.text })),
          ctx.contextTokens,
        );
        if (!decision.allowed) return decision.report;
        ctx.contextTokens += decision.batchTokens;
        for (const item of resolved) {
          ctx.readGate.recordRead(item.label);
          if (item.module && item.id) ctx.readGate.markRead(item.module, item.id);
          if (item.module && !item.id) {
            for (const entry of ctx.moduleSnapshot[item.module]) {
              ctx.readGate.markRead(item.module, entry.id);
            }
          }
        }
        return resolved.map((r) => `【${r.label}】\n${r.text}`).join('\n\n');
      },
      searchCorpus: async (request) => {
        if (request.signal?.aborted || ctx.signal.aborted) throw abortErrorLike();
        const result = searchContinuationCorpus(this.buildCorpus(ctx), request.query, {
          isRegex: request.isRegex,
          maxResults: request.maxResults,
          scopes: mapSearchScopes(request.scope),
        });
        if (result.rejected) return `【检索被拒】${result.rejected.code}：${result.rejected.message}`;
        if (result.hits.length === 0) return '（无命中）';
        const text = result.hits
          .map((hit) => `[${hit.scope}] ${hit.label} @${hit.address} (score=${hit.score})\n${hit.snippet}`)
          .join('\n\n');
        const gated = await gateToolText(`search:${request.query}`, text);
        return gated.text;
      },
      searchWorldbook: async (request) => {
        if (!ctx.worldbookSnapshot.available) {
          return '（世界书快照不可用：宿主未提供世界书读取通道）';
        }
        const hits = searchWorldbookSnapshot(ctx.worldbookSnapshot, request.query, {
          limit: request.maxResults,
        });
        if (hits.length === 0) return '（世界书无命中）';
        const text = hits
          .map((hit) => `《${hit.bookName}》${hit.title} (uid=${hit.uid}, ~${hit.tokens} tok, matched=${hit.matchedIn})\n${this.applyContextRules(ctx, hit.snippet)}`)
          .join('\n\n');
        const gated = await gateToolText(`worldbook_search:${request.query}`, text);
        return gated.text;
      },
      webResearch: async (request) => {
        if (!ctx.webResearchEnabled || !this.webResearchProvider) {
          return '【网页检索未启用】当前运行未通过 TT 渠道守卫（仅 SearXNG 且须填写实例地址）或未装配检索端口。';
        }
        // CT-29: accurate per-tool routing (sources/source/url honored).
        const route = resolveContinuationWebToolRoute(request.tool);
        if (!route.query) return '【网页检索】工具调用缺少查询文本。';
        if (!ctx.webBudget.tryConsumeRound()) {
          return `【网页检索已达上限】本轮网页工具轮次已用尽（maxToolRounds=${ctx.webBudget.limits.maxToolRounds}），本次未执行，请基于已有证据交付。`;
        }
        const encyclopediaUrl = (source: string, title: string): string => {
          const encoded = encodeURIComponent(title.split(' ').join('_'));
          switch (source.trim().toLowerCase()) {
            case 'zhwiki':
            case 'wikipedia_zh':
              return `https://zh.wikipedia.org/wiki/${encoded}`;
            case 'enwiki':
            case 'wikipedia_en':
              return `https://en.wikipedia.org/wiki/${encoded}`;
            case 'baidu':
              return `https://baike.baidu.com/item/${encodeURIComponent(title)}`;
            case 'moegirl':
            default:
              return `https://zh.moegirl.org.cn/${encoded}`;
          }
        };
        const webRefSourceFor = (source: string): string => {
          switch (source.trim().toLowerCase()) {
            case 'moegirl': return 'moegirl';
            case 'zhwiki':
            case 'wikipedia_zh': return 'wikipedia_zh';
            case 'enwiki':
            case 'wikipedia_en': return 'wikipedia_en';
            case 'baidu': return 'baidu';
            default: return 'web';
          }
        };
        if (route.kind === 'web_read' && ctx.webBudget.isBlockedUrl(route.url)) {
          this.recordWebRef(ctx, {
            title: route.url, source: 'web', url: route.url, query: route.query,
            brief: '域名在黑名单内，已阻止抓取', status: 'blocked',
          });
          return `【网页读取被阻止】域名在黑名单内（blockedDomains）：${route.url}`;
        }
        if (route.kind === 'encyclopedia_read') {
          const pageUrl = encyclopediaUrl(route.source, route.query);
          if (ctx.webBudget.isBlockedUrl(pageUrl)) {
            this.recordWebRef(ctx, {
              title: route.query, source: webRefSourceFor(route.source), url: pageUrl, query: route.query,
              brief: '域名在黑名单内，已阻止读取', status: 'blocked',
            });
            return `【百科读取被阻止】来源域名在黑名单内：${pageUrl}`;
          }
        }
        // Page budget is consumed only by reads that actually fetch (CT-29):
        // blocked/round-limited attempts above never reach the provider.
        if (route.isPageRead && !ctx.webBudget.tryConsumePage()) {
          return `【读取页数已达上限】本轮读取页数已用尽（maxPages=${ctx.webBudget.limits.maxPages}），本次未执行，请基于已有证据交付。`;
        }
        if (request.signal?.aborted || ctx.signal.aborted) throw abortErrorLike();
        try {
          const raw = await this.webResearchProvider(route.query);
          const text = truncateWebText(raw ?? '', ctx.pageCharLimit);
          const trimmed = text.trim();
          if (!trimmed) return '（检索无结果）';
          // Record into webRefs (CT-29).
          const firstUrl = /https?:\/\/[^\s"'<>）)]+/.exec(trimmed)?.[0] ?? '';
          if (route.kind === 'web_read') {
            this.recordWebRef(ctx, { title: route.url, source: 'web', url: route.url, query: route.query, brief: trimmed, status: 'ok' });
          } else if (route.kind === 'encyclopedia_read') {
            this.recordWebRef(ctx, {
              title: route.query,
              source: webRefSourceFor(route.source),
              url: firstUrl || encyclopediaUrl(route.source, route.query),
              query: route.query,
              brief: trimmed,
              status: 'ok',
            });
          } else if (firstUrl) {
            const refSource = route.kind === 'encyclopedia_search' && route.sources.length > 0
              ? webRefSourceFor(route.sources[0]!)
              : 'web';
            this.recordWebRef(ctx, { title: route.query, source: refSource, url: firstUrl, query: route.query, brief: trimmed, status: 'ok' });
          }
          const gated = await gateToolText(`web:${route.kind}:${route.query}`, text);
          return gated.text;
        } catch (error) {
          if (ctx.signal.aborted) throw abortErrorLike();
          return `【网页检索失败】${formatErrorMessage(error)}`;
        }
      },
      stageWrite: async (request) => this.applyStageWrite(ctx, request),
      runOpeningWorkflow: async (request) => this.runOpeningWorkflow(ctx, request),
      compactHistory: async (request): Promise<AgentCompactHistoryResult> => {
        const messages = aiMessagesToConversation(request.messages);
        const last = messages[messages.length - 1];
        const result = await compactAgentHistory({
          messages,
          triggerTokens: ctx.historyTriggerTokens,
          previousLedger: this.handoffBySession.get(ctx.sessionId) ?? null,
          ...(last ? { preserveTurnKey: last.turnKey } : {}),
          ...(request.signal ? { signal: request.signal } : {}),
        });
        if (result.mark) {
          this.handoffBySession.set(ctx.sessionId, result.mark.summaryState);
        }
        return {
          compacted: result.status.startsWith('compacted'),
          ...(result.mark ? { summary: result.mark.report } : {}),
          droppedCount: result.droppedMessages,
        };
      },
      recordRunCache: async (request) => {
        if (!ctx.promptCacheEnabled || !ctx.runCache) return;
        // CT-22: cursorKey = stageIndex + turnIndex (was stageIndex twice).
        const cursorKey = buildContinuationRunCursorKey(ctx.sessionId, ctx.outline.stageIndex, ctx.turnIndex);
        await ctx.runCache.save({
          chatId: ctx.chatId ?? '__default__',
          sessionId: ctx.sessionId,
          cursorKey,
          nextIteration: request.iteration + 1,
          lastCompletedIteration: request.iteration,
          checkpoint: {
            kind: request.kind,
            progressDelta: request.progressDelta ?? null,
            detail: request.detail ?? null,
          },
        }).catch((error: unknown) => {
          this.logger.warn(`Continuation ${ctx.sessionId} iteration cache save failed: ${formatErrorMessage(error)}`);
        });
      },
      checkPromptDrift: async (request) => {
        if (!ctx.promptCacheEnabled) {
          return { drifted: false, detail: 'prompt cache disabled' };
        }
        // CT-31: main-loop prompts observe under their own scope, never the
        // composer scope, so alternating families cannot false-drift.
        const scope = request.scope?.trim() || 'main';
        const report = this.driftDetector.observe(`cont-${ctx.sessionId}:${scope}`, [
          { role: 'system', content: request.systemPrompt, cachePrefix: true },
        ]);
        this.driftBySession.set(ctx.sessionId, report);
        return {
          drifted: report.headDrift || report.systemDrift,
          detail: report.diagnostics.join('; ') || 'no drift',
        };
      },
      summarizeHandoff: async (request) => {
        const messages = aiMessagesToHandoffSource(request.messages);
        const previous = this.handoffBySession.get(ctx.sessionId) ?? null;
        try {
          const result = await summarizeStageHandoffV2(
            ctx.handoffSemantic ? this.aiGateway : null,
            {
              previous,
              messages,
              ...(request.signal ?? ctx.signal ? { signal: request.signal ?? ctx.signal } : {}),
              now: (): number => this.clock.now(),
            },
          );
          this.handoffBySession.set(ctx.sessionId, result.state);
          return result.report;
        } catch (error) {
          if (ctx.signal.aborted) throw error;
          this.logger.warn(`Continuation ${ctx.sessionId} handoff port failed (deterministic fallback): ${formatErrorMessage(error)}`);
          const fallback = await summarizeStageHandoffV2(null, {
            previous,
            messages,
            now: (): number => this.clock.now(),
          });
          this.handoffBySession.set(ctx.sessionId, fallback.state);
          return fallback.report;
        }
      },
    };
  }

  /**
   * Fixed opening workflow executed on `open_round` (P0-05, master
   * `agent-workflow.ts` parity): context maintenance over unsettled floors →
   * story-arc architect → mainline/beat planning → instruction composition →
   * final review, plus the web researcher when dispatched. Material-writer
   * roles commit sql/delta write sets through `stageWrite`; every step is
   * fail-soft — a failed step is recorded and the flow continues, with the
   * bare focus as the last-resort instruction.
   */
  private async runOpeningWorkflow(
    ctx: AgenticRunContext,
    request: {
      readonly focus: string;
      readonly summary: string;
      readonly dispatchWebResearcher: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<AgentOpeningWorkflowResult> {
    const steps: AgentOpeningWorkflowStep[] = [];
    const signal = request.signal ?? ctx.signal;
    const modelCall = modelCallerFromGateway(this.aiGateway, { namespace: `cont-${ctx.sessionId}` });
    const ports = this.buildAgentPorts(ctx);
    const promptFor = (key: string): string | undefined => {
      const configured = ctx.agentPrompts[key]?.trim();
      if (configured) return configured;
      const defaults = AGENT_DEFAULT_PROMPTS_V39 as Readonly<Record<string, string>>;
      return defaults[key];
    };
    const runStep = async (
      agentName: string,
      promptKey: string,
      prompt: string,
      reads: readonly string[],
      writable: boolean,
    ): Promise<{ readonly ok: boolean; readonly summary: string; readonly detail: string }> => {
      if (signal.aborted) {
        steps.push({ agentName, status: 'failed', summary: '运行已取消，跳过' });
        return { ok: false, summary: '', detail: '' };
      }
      try {
        const result = await runContinuationSubagent({
          agentName,
          prompt,
          reads,
          systemPrompt: promptFor(promptKey),
          modelCall,
          ports,
          signal,
          maxToolRounds: ctx.maxExtraReads > 0 ? ctx.maxExtraReads : 3,
          ...(writable && isSubagentWritableAgent(agentName) ? { allowWrites: true } : {}),
        });
        steps.push({
          agentName,
          status: result.ok ? 'ok' : 'failed',
          summary: result.summary || result.outcome,
        });
        return { ok: result.ok, summary: result.summary, detail: result.detail };
      } catch (error) {
        steps.push({ agentName, status: 'failed', summary: formatErrorMessage(error) });
        return { ok: false, summary: '', detail: '' };
      }
    };

    // 1) Context maintenance over unsettled real floors (CT-21/CT-25).
    if (ctx.unsettledFloors.length > 0) {
      const unsettledText = ctx.unsettledFloors
        .map((floor) => `【楼层 ${floor.index}】\n${this.applyContextRules(ctx, floor.text)}`)
        .join('\n\n');
      await runStep(
        'hook-cognition-maintainer',
        'maintainer',
        [
          `本轮焦点：${request.focus}`,
          `只逐楼结算以下尚未结算的 AI 正文（对应 $HISTORY_UNSETTLED），写入 hooks/infoGap/chronology（write_sql 或最终 JSON 的 sql/delta 写集）；没有新事实时不要调用写入，在 summary 写明 no_change 与逐项核对结果。当前结算水位：楼层 ${ctx.settledThroughIndex}。`,
          unsettledText,
        ].join('\n\n'),
        ['$HISTORY_UNSETTLED'],
        true,
      );
    } else {
      steps.push({ agentName: 'hook-cognition-maintainer', status: 'skipped', summary: '没有尚未结算的正文' });
    }

    // 2) Story-arc architect (writable storyArc).
    const arcResult = await runStep(
      'arc-architect',
      'arcArchitect',
      [
        `本轮焦点：${request.focus}`,
        '核对当前大纲窗口与 storyArc 卷契约：卷级 scope 只能在无活跃卷时登记，stageNumbers 必须引用真实阶段序号；需要时用 write_sql/delta 写入 storyArc，其余情况在 summary 说明核对结果。',
        this.renderOutlineWindow(ctx),
      ].join('\n\n'),
      ['$OUTLINE_WINDOW', '$STORY_ARC'],
      true,
    );

    // 3) Planning: mainline then beat.
    const mainlineResult = await runStep(
      'mainline-planner',
      'mainlinePlanner',
      [
        `本轮焦点：${request.focus}`,
        `故事总纲核对结果：${arcResult.summary || '（无）'}`,
        '给出本轮主线推进判断（只读调阅 $OUTLINE_WINDOW / $STORY_ARC / $HISTORY_UNSETTLED 后交付结论）。',
      ].join('\n\n'),
      ['$OUTLINE_WINDOW', '$STORY_ARC', '$HISTORY_UNSETTLED'],
      false,
    );
    const beatResult = await runStep(
      'beat-planner',
      'beatPlanner',
      [
        `本轮焦点：${request.focus}`,
        `主线判断：${mainlineResult.summary || mainlineResult.detail || '（无）'}`,
        '给出本轮节拍安排（只读调阅后交付结论，不要写资料）。',
      ].join('\n\n'),
      ['$OUTLINE_WINDOW'],
      false,
    );

    // 4) Web researcher only when dispatched and web research is enabled.
    if (request.dispatchWebResearcher && ctx.webResearchEnabled && this.webResearchProvider) {
      await runStep(
        'web-researcher',
        'webResearcher',
        [
          `本轮焦点：${request.focus}`,
          '按需调用 web_search / encyclopedia_search / encyclopedia_read / web_read 取证，并把可引用的来源写成 webRefs 写集（sql/delta，source 与 url 必须真实来自工具结果）。',
        ].join('\n\n'),
        [],
        true,
      );
    } else {
      steps.push({ agentName: 'web-researcher', status: 'skipped', summary: '未派工网页检索' });
    }

    // 5) Instruction composition.
    const composerResult = await runStep(
      'instruction-composer',
      'instructionComposer',
      [
        `本轮焦点：${request.focus}`,
        `主 Agent 摘要：${request.summary}`,
        `上下文维护：${steps.find((s) => s.agentName === 'hook-cognition-maintainer')?.summary ?? ''}`,
        `故事总纲：${arcResult.summary || arcResult.detail || '（无）'}`,
        `主线判断：${mainlineResult.summary || mainlineResult.detail || '（无）'}`,
        `节拍安排：${beatResult.summary || beatResult.detail || '（无）'}`,
        this.renderOutlineWindow(ctx),
        '输出最终 JSON {"instruction":"可直接发送给宿主生成本轮正文的续写指令","summary":"一句话说明"}。不要输出正文，不要复述大纲。',
      ].join('\n\n'),
      [],
      false,
    );
    let instruction = '';
    const detailText = composerResult.detail.trim();
    if (composerResult.ok && detailText) {
      try {
        const parsed: unknown = JSON.parse(detailText);
        if (isRecordValue(parsed) && typeof parsed['instruction'] === 'string' && parsed['instruction'].trim()) {
          instruction = parsed['instruction'].trim();
        }
      } catch {
        instruction = detailText;
      }
    }
    if (!instruction || instruction === request.focus) {
      // Composer produced nothing usable: keep the focused fallback but do
      // not disguise it as composed output.
      instruction = request.focus;
    }

    // 6) Final review (direct gateway call; REVISE replaces the candidate).
    if (instruction && instruction !== request.focus && !signal.aborted) {
      try {
        const reviewPrompt = promptFor('finalReviewer') || '你是发送前终审器。只回复 APPROVE 或 REVISE: <修正后的指令>。';
        const review = await this.aiGateway.complete({
          namespace: `cont-${ctx.sessionId}`,
          role: 'continuation',
          messages: [
            { role: 'system', content: reviewPrompt },
            { role: 'user', content: `本轮焦点：${request.focus}\n待终审指令：${instruction}` },
          ],
          signal,
        });
        const verdict = parseReviewVerdict(review.content);
        if (verdict.verdict === 'revise' && verdict.revised) {
          instruction = verdict.revised;
          steps.push({ agentName: 'final-reviewer', status: 'ok', summary: '终审要求修正，已采纳修订指令' });
        } else {
          steps.push({ agentName: 'final-reviewer', status: 'ok', summary: '终审通过（APPROVE）' });
        }
      } catch (error) {
        steps.push({ agentName: 'final-reviewer', status: 'failed', summary: formatErrorMessage(error) });
      }
    } else {
      steps.push({ agentName: 'final-reviewer', status: 'skipped', summary: '无可终审的编排指令' });
    }

    return { instruction, summary: request.summary, steps, constraints: null };
  }

  async run(options: RunContinuationSessionOptions): Promise<ContinuationSessionState> {
    const { turnExecutor, signal: externalSignal, onStateChange } = options;
    let state = options.session;
    const sessionId = state.sessionId;

    if (this.activeRuns.has(sessionId)) {
      throw new Error(`Continuation session "${sessionId}" is already running`);
    }

    const emitState = (next: ContinuationSessionState): ContinuationSessionState => {
      state = next;
      onStateChange?.(next);
      return next;
    };

    const stopWith = (
      status: ContinuationSessionState['status'],
      stopReason: ContinuationStopReason,
      lastError?: string,
    ): ContinuationSessionState => {
      const next: ContinuationSessionState = {
        sessionId: state.sessionId,
        chatId: state.chatId,
        status,
        stopReason,
        currentStageIndex: state.currentStageIndex,
        currentTurnInStage: state.currentTurnInStage,
        totalTurnsCompleted: state.totalTurnsCompleted,
        maxStages: state.maxStages,
        maxDurationMs: state.maxDurationMs,
        startedAt: state.startedAt,
        outlines: state.outlines,
        turnLogs: state.turnLogs,
        ...(lastError !== undefined ? { lastError } : {}),
      };
      return emitState(next);
    };

    if (externalSignal?.aborted) {
      return stopWith('paused', 'manual');
    }

    const controller = new AbortController();
    const control: ActiveRunControl = {
      controller,
      stopMode: 'none',
    };
    this.activeRuns.set(sessionId, control);

    const onExternalAbort = (): void => {
      control.stopMode = 'immediate';
      controller.abort(externalSignal?.reason ?? new Error('Continuation aborted'));
    };
    if (externalSignal) {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const getStopMode = (): StopMode => control.stopMode;
    const isImmediateStop = (): boolean => getStopMode() === 'immediate' || Boolean(externalSignal?.aborted);
    const isAnyStopRequested = (): boolean => getStopMode() !== 'none' || Boolean(externalSignal?.aborted);

    const startEpoch = this.epochGuard ? this.epochGuard.current() : undefined;
    const hasEpochDrifted = (): boolean =>
      this.epochGuard !== undefined &&
      startEpoch !== undefined &&
      !this.epochGuard.isCurrent(startEpoch);

    // ── Live settings (CT-09): resolved per turn, refreshed via getSettings().
    let live: ContinuationLiveSettings = {
      ...this.constructorLive,
      ...(options.maxAutomaticStages !== undefined ? { maxAutomaticStages: options.maxAutomaticStages } : {}),
      ...(options.autoNextStage !== undefined ? { autoNextStage: options.autoNextStage } : {}),
      ...(options.storyWindowFloors !== undefined ? { storyWindowFloors: options.storyWindowFloors } : {}),
      ...(options.storyTailFloors !== undefined ? { storyTailFloors: options.storyTailFloors } : {}),
      ...(options.loopDelaySeconds !== undefined ? { loopDelaySeconds: options.loopDelaySeconds } : {}),
      ...(options.totalDurationMs !== undefined ? { totalDurationMs: options.totalDurationMs } : {}),
      ...(options.webResearch ? { webResearch: options.webResearch } : {}),
      ...(options.webResearchEnabled !== undefined ? { webResearchEnabled: options.webResearchEnabled } : {}),
      ...(options.worldbookSourceMode !== undefined ? { worldbookSourceMode: options.worldbookSourceMode } : {}),
      ...(options.worldbookManualBookNames !== undefined ? { worldbookManualBookNames: options.worldbookManualBookNames } : {}),
      ...(options.worldbookEnabledEntriesByBook !== undefined ? { worldbookEnabledEntriesByBook: options.worldbookEnabledEntriesByBook } : {}),
      ...(options.worldbookConfig !== undefined ? { worldbookConfig: options.worldbookConfig } : {}),
    };
    let runMaxRetries = Math.max(0, Math.floor(options.maxRetriesPerTurn ?? this.maxRetriesPerTurn));
    let runInternalRetries = Math.max(0, Math.floor(options.internalAiRetryLimit ?? this.internalAiRetryLimit));
    let runAgentPrompts = options.agentPrompts ?? this.agentPrompts;
    let runFinalReview: ContinuationFinalReviewConfig = options.finalReview ?? this.finalReview;
    let runWorkflow = { ...this.workflow, ...(options.workflow ?? {}) };
    let runHistoryBudget = options.historyTokenBudget ?? this.historyTokenBudget;
    let runPressureLimit = Math.max(0, Math.floor(options.maxConsecutivePressureTurns ?? this.maxConsecutivePressureTurns));
    let runMaxAutomaticStages = options.maxAutomaticStages !== undefined
      ? Math.max(0, Math.floor(options.maxAutomaticStages))
      : 0;
    let stagesCompletedThisRun = 0;
    let consecutivePressureTurns = 0;
    let webResearchText: string | undefined;
    let webResearchFetched = false;

    let runAgenticMode = options.agenticMode ?? this.agenticModeDefault;
    let runPromptCache = options.promptCacheEnabled ?? this.promptCacheDefault;
    let runCache: ContinuationRunCache | undefined = runPromptCache
      ? this.ensureRunCache()
      : this.runCacheInstance;
    let runPageCharLimit = options.webResearchPageCharLimit !== undefined
      ? Math.max(0, Math.floor(options.webResearchPageCharLimit))
      : this.webResearchPageCharLimit;
    let liveAgentRunBudget: ContinuationLiveAgentRunBudget = { ...(options.agentRunBudget ?? {}) };
    let liveReadTokenBudget: number | string = options.agentReadTokenBudget ?? this.agentReadTokenBudget;
    let liveReadFallbackTokens = Math.max(0, Math.floor(options.agentReadFallbackTokens ?? this.agentReadFallbackTokens));
    let liveHandoffSemantic = this.handoffSemantic;
    const chatScopeKey = state.chatId ?? '__default__';
    let pendingResumeState: ContinuationAgentMainLoopResumeState | undefined;
    let pendingHostReply: string | undefined;

    const applyLiveSettings = (freshSettings: ContinuationLiveSettings): void => {
      live = {
        ...live,
        ...freshSettings,
        finalReview: { ...(live.finalReview ?? {}), ...(freshSettings.finalReview ?? {}) },
        workflow: { ...(live.workflow ?? {}), ...(freshSettings.workflow ?? {}) },
        webResearch: { ...(live.webResearch ?? {}), ...(freshSettings.webResearch ?? {}) },
        agentRunBudget: { ...(live.agentRunBudget ?? {}), ...(freshSettings.agentRunBudget ?? {}) },
      };
      if (freshSettings.maxRetriesPerTurn !== undefined || freshSettings.generationRetryLimit !== undefined) {
        runMaxRetries = Math.max(0, Math.floor(freshSettings.maxRetriesPerTurn ?? freshSettings.generationRetryLimit ?? runMaxRetries));
      }
      if (freshSettings.internalAiRetryLimit !== undefined) {
        runInternalRetries = Math.max(0, Math.floor(freshSettings.internalAiRetryLimit));
      }
      if (freshSettings.agentPrompts) runAgentPrompts = freshSettings.agentPrompts;
      if (freshSettings.finalReview) {
        runFinalReview = {
          ...runFinalReview,
          ...freshSettings.finalReview,
          ...(freshSettings.reviewerMaxExtraReads !== undefined && freshSettings.finalReview.maxExtraReads === undefined
            ? { maxExtraReads: freshSettings.reviewerMaxExtraReads }
            : {}),
          ...(freshSettings.reviewerReadTokenBudget !== undefined && freshSettings.finalReview.readTokenBudget === undefined
            ? { readTokenBudget: freshSettings.reviewerReadTokenBudget }
            : {}),
        };
      }
      if (freshSettings.workflow || freshSettings.repairMaxExtraReads !== undefined) {
        runWorkflow = {
          ...runWorkflow,
          ...(freshSettings.workflow ?? {}),
          ...(freshSettings.repairMaxExtraReads !== undefined ? { repairMaxExtraReads: freshSettings.repairMaxExtraReads } : {}),
        };
      }
      const historyBudget = freshSettings.historyTokenBudget ?? freshSettings.agentHistoryTokenBudget;
      if (historyBudget !== undefined) runHistoryBudget = Math.max(0, Math.floor(historyBudget));
      if (freshSettings.maxConsecutivePressureTurns !== undefined) {
        runPressureLimit = Math.max(0, Math.floor(freshSettings.maxConsecutivePressureTurns));
      }
      if (freshSettings.maxAutomaticStages !== undefined) {
        runMaxAutomaticStages = Math.max(0, Math.floor(freshSettings.maxAutomaticStages));
      }
      if (freshSettings.agenticMode !== undefined) runAgenticMode = freshSettings.agenticMode === true;
      if (freshSettings.promptCacheEnabled !== undefined) {
        runPromptCache = freshSettings.promptCacheEnabled === true;
        runCache = runPromptCache ? this.ensureRunCache() : this.runCacheInstance;
      }
      if (freshSettings.webResearchPageCharLimit !== undefined) {
        runPageCharLimit = Math.max(0, Math.floor(freshSettings.webResearchPageCharLimit));
      } else if (freshSettings.webResearch?.pageCharLimit !== undefined) {
        runPageCharLimit = Math.max(0, Math.floor(freshSettings.webResearch.pageCharLimit));
      }
      if (freshSettings.agentRunBudget) liveAgentRunBudget = { ...liveAgentRunBudget, ...freshSettings.agentRunBudget };
      if (freshSettings.agentReadTokenBudget !== undefined) liveReadTokenBudget = freshSettings.agentReadTokenBudget;
      if (freshSettings.agentReadFallbackTokens !== undefined) {
        liveReadFallbackTokens = Math.max(0, Math.floor(freshSettings.agentReadFallbackTokens));
      }
      if (freshSettings.handoffSemantic !== undefined) liveHandoffSemantic = freshSettings.handoffSemantic === true;
    };

    const getSettingsProvider = options.getSettings ?? this.getSettingsProvider;
    const refreshLiveSettings = async (): Promise<void> => {
      if (!getSettingsProvider) return;
      try {
        const freshSettings = await getSettingsProvider();
        if (freshSettings && typeof freshSettings === 'object') applyLiveSettings(freshSettings);
      } catch (error) {
        this.logger.warn(`Continuation ${sessionId} getSettings failed (continuing with previous settings): ${formatErrorMessage(error)}`);
      }
    };
    await refreshLiveSettings();

    const liveWebEnabled = (): boolean => {
      if (typeof live.webResearchEnabled === 'boolean') return live.webResearchEnabled;
      if (typeof live.webResearch?.enabled === 'boolean') return live.webResearch.enabled;
      return options.webResearchEnabled === true;
    };
    const liveContextRules = (): {
      readonly extract: readonly ContinuationContextRule[];
      readonly exclude: readonly ContinuationContextRule[];
    } => ({
      extract: live.contextExtractRules ?? options.contextExtractRules ?? this.contextExtractRules,
      exclude: live.contextExcludeRules ?? options.contextExcludeRules ?? this.contextExcludeRules,
    });

    // ── Total-duration watchdog (CT-05): a live timer aborts the run's
    // AbortController the moment the deadline passes, mid-turn included.
    let durationReached = false;
    let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
    const runStartedAtMs = state.startedAt ?? this.clock.now();
    const resolveDurationMs = (): number => {
      const fromLive = live.totalDurationMs ?? live.maxDurationMs
        ?? (typeof live.totalDurationMinutes === 'number' ? live.totalDurationMinutes * 60_000 : undefined);
      return fromLive !== undefined ? Math.max(0, Math.floor(fromLive)) : Math.max(0, Math.floor(state.maxDurationMs));
    };
    const armWatchdog = (): void => {
      if (watchdogTimer !== undefined) {
        clearTimeout(watchdogTimer);
        watchdogTimer = undefined;
      }
      const durationMs = resolveDurationMs();
      if (durationMs <= 0 || durationReached) return;
      const remaining = durationMs - (this.clock.now() - runStartedAtMs);
      if (remaining <= 0) {
        durationReached = true;
        controller.abort(new Error('Continuation total duration reached'));
        return;
      }
      watchdogTimer = setTimeout((): void => {
        durationReached = true;
        controller.abort(new Error('Continuation total duration reached'));
      }, remaining);
    };
    armWatchdog();

    // ── Real chat floors / tables providers (CT-21).
    const getChatFloors = options.getChatFloors ?? this.getChatFloorsProvider;
    const getTables = options.getTables ?? this.getTablesProvider;
    const resolveChatFloors = async (): Promise<ResolvedChatFloor[]> => {
      if (getChatFloors) {
        try {
          const raw = await getChatFloors();
          if (Array.isArray(raw) && raw.length > 0) return normalizeChatFloors(raw);
        } catch (error) {
          this.logger.warn(`Continuation ${sessionId} getChatFloors failed (falling back to host chat): ${formatErrorMessage(error)}`);
        }
      }
      if (this.host) {
        try {
          const chat = this.host.getChat();
          if (Array.isArray(chat) && chat.length > 0) {
            return normalizeChatFloors(chat as ContinuationChatFloor[]);
          }
        } catch {
          // Host chat unavailable: story reads fall back to turn logs.
        }
      }
      return [];
    };
    const resolveTables = async (): Promise<ContinuationTableData[]> => {
      if (getTables) {
        try {
          return normalizeTables(await getTables());
        } catch (error) {
          this.logger.warn(`Continuation ${sessionId} getTables failed (continuing without tables): ${formatErrorMessage(error)}`);
        }
      }
      return normalizeTables(options.tables ?? this.staticTables);
    };
    const applyRulesToText = (text: string): string => {
      const rules = liveContextRules();
      if (rules.extract.length === 0 && rules.exclude.length === 0) return text;
      return applyContinuationContextRules(text, rules.extract, rules.exclude);
    };

    // Read-only worldbook snapshot frozen once per run (job #18). Capture
    // failures degrade to an unavailable snapshot — never fail the run.
    let worldbookSnapshot: ContinuationWorldbookSnapshot = buildEmptyContinuationWorldbookSnapshot(false);
    if (this.host) {
      try {
        worldbookSnapshot = await captureContinuationWorldbookSnapshot(this.host, {
          logger: this.logger,
          signal: controller.signal,
          ...(live.worldbookConfig ? { worldbookConfig: live.worldbookConfig } : {}),
          ...(live.worldbookSourceMode !== undefined ? { sourceMode: live.worldbookSourceMode } : {}),
          ...(live.worldbookManualBookNames ? { manualBookNames: live.worldbookManualBookNames } : {}),
          ...(live.worldbookEnabledEntriesByBook ? { enabledEntriesByBook: live.worldbookEnabledEntriesByBook } : {}),
        });
      } catch {
        worldbookSnapshot = buildEmptyContinuationWorldbookSnapshot(false);
      }
      this.worldbookBySession.set(sessionId, worldbookSnapshot);
    }

    // Seed the V2 handoff ledger: run-cache copy first (CT-27), then turn logs.
    {
      const cacheForLedger = runCache ?? this.runCacheInstance;
      const savedLedger = cacheForLedger?.load('__handoff__', sessionId);
      const lockedCheckpoint: unknown = savedLedger?.checkpoint;
      if (isRecordValue(lockedCheckpoint) && isContinuationHandoffLedgerV2(lockedCheckpoint['handoffLedger'])) {
        this.handoffBySession.set(sessionId, lockedCheckpoint['handoffLedger']);
      }
    }
    if (!this.handoffBySession.has(sessionId) && state.turnLogs.length > 0) {
      await this.refreshHandoffLedger(sessionId, state.turnLogs, controller.signal, liveHandoffSemantic)
        .catch((error: unknown) => {
          this.logger.warn(
            `Continuation ${sessionId} handoff seed failed (continuing without it): ${formatErrorMessage(error)}`,
          );
        });
    }

    // Iteration-level resume: restore the agent loop state cached for the
    // exact cursor when prompt cache is enabled (job #19).
    if (runCache) {
      const cursorKey = buildContinuationRunCursorKey(sessionId, state.currentStageIndex, state.currentTurnInStage);
      const cached = runCache.load(chatScopeKey, sessionId, { cursorKey });
      const checkpoint: unknown = cached?.checkpoint;
      if (isRecordValue(checkpoint)) {
        const resumeRaw: unknown = checkpoint['resumeState'];
        if (isAgentResumeState(resumeRaw)) pendingResumeState = resumeRaw;
        const replyRaw: unknown = checkpoint['hostReply'];
        if (typeof replyRaw === 'string' && replyRaw.trim()) pendingHostReply = replyRaw;
      }
    }

    // Agentic context is built lazily so a mid-run agenticMode flip (CT-09)
    // can switch paths; the read gate is preserved per session across runs
    // so budget counters resume instead of resetting (CT-22).
    let agenticCtx: AgenticRunContext | undefined;
    const ensureAgenticCtx = (): AgenticRunContext => {
      if (agenticCtx) return agenticCtx;
      let gate = this.readGateBySession.get(sessionId);
      if (!gate) {
        gate = new AgentReadGate({
          historyTokenBudget: runHistoryBudget > 0 ? Math.floor(runHistoryBudget) : DEFAULT_HISTORY_TOKEN_BUDGET,
          readTokenBudget: liveReadTokenBudget,
          fallbackTokens: liveReadFallbackTokens,
        });
        this.readGateBySession.set(sessionId, gate);
      }
      agenticCtx = {
        sessionId,
        chatId: state.chatId,
        signal: controller.signal,
        worldbookSnapshot,
        outline: state.outlines[state.currentStageIndex] ?? ({} as StageOutline),
        allOutlines: state.outlines,
        turnLogs: state.turnLogs,
        webResearchEnabled: liveWebEnabled(),
        pageCharLimit: runPageCharLimit,
        historyTriggerTokens: runHistoryBudget > 0 ? Math.floor(runHistoryBudget) : DEFAULT_HISTORY_TOKEN_BUDGET,
        contextTokens: 1000,
        readGate: gate,
        runCache,
        promptCacheEnabled: runPromptCache,
        moduleSnapshot: buildModuleSnapshot(
          this.materialStore,
          state.chatId,
          -1,
          this.clock.now(),
        ),
        turnIndex: state.currentTurnInStage,
        chatFloors: [],
        windowFloors: [],
        unsettledFloors: [],
        settledThroughIndex: -1,
        allowedEvidenceIndexes: undefined,
        tables: [],
        contextExtractRules: liveContextRules().extract,
        contextExcludeRules: liveContextRules().exclude,
        agentPrompts: runAgentPrompts,
        webBudget: new ContinuationWebResearchBudget(live.webResearch ?? {}),
        handoffSemantic: liveHandoffSemantic,
        maxExtraReads: liveAgentRunBudget.maxExtraReads !== undefined && liveAgentRunBudget.maxExtraReads > 0
          ? Math.floor(liveAgentRunBudget.maxExtraReads)
          : 3,
        storyTailFloors: Math.max(0, Math.floor(live.storyTailFloors ?? 0)),
        storyWindowFloors: Math.max(0, Math.floor(live.storyWindowFloors ?? 0)),
      };
      return agenticCtx;
    };
    const refreshAgenticContext = async (
      stage: StageOutline,
      turnIndexInStage: number,
      floors: readonly ResolvedChatFloor[],
    ): Promise<AgenticRunContext> => {
      const ctx = ensureAgenticCtx();
      ctx.outline = stage;
      ctx.allOutlines = state.outlines;
      ctx.turnLogs = state.turnLogs;
      ctx.turnIndex = turnIndexInStage;
      ctx.webResearchEnabled = liveWebEnabled();
      ctx.pageCharLimit = runPageCharLimit;
      ctx.promptCacheEnabled = runPromptCache;
      ctx.agentPrompts = runAgentPrompts;
      ctx.contextExtractRules = liveContextRules().extract;
      ctx.contextExcludeRules = liveContextRules().exclude;
      ctx.handoffSemantic = liveHandoffSemantic;
      ctx.historyTriggerTokens = runHistoryBudget > 0 ? Math.floor(runHistoryBudget) : DEFAULT_HISTORY_TOKEN_BUDGET;
      ctx.maxExtraReads = liveAgentRunBudget.maxExtraReads !== undefined && liveAgentRunBudget.maxExtraReads > 0
        ? Math.floor(liveAgentRunBudget.maxExtraReads)
        : 3;
      ctx.storyTailFloors = Math.max(0, Math.floor(live.storyTailFloors ?? 0));
      ctx.storyWindowFloors = Math.max(0, Math.floor(live.storyWindowFloors ?? 0));
      ctx.webBudget = new ContinuationWebResearchBudget({
        ...(live.webResearch?.maxToolRounds !== undefined ? { maxToolRounds: live.webResearch.maxToolRounds } : {}),
        ...(live.webResearch?.maxPages !== undefined ? { maxPages: live.webResearch.maxPages } : {}),
        ...(live.webResearch?.blockedDomains !== undefined ? { blockedDomains: live.webResearch.blockedDomains } : {}),
      });
      ctx.readGate.updateConfig({
        historyTokenBudget: runHistoryBudget > 0 ? Math.floor(runHistoryBudget) : DEFAULT_HISTORY_TOKEN_BUDGET,
        readTokenBudget: liveReadTokenBudget,
        fallbackTokens: liveReadFallbackTokens,
      });
      const aiFloors = floors.filter((floor) => floor.isAi);
      const windowFloors = ctx.storyWindowFloors > 0 ? aiFloors.slice(-ctx.storyWindowFloors) : aiFloors;
      const previousWatermark = ctx.moduleSnapshot.settledThroughIndex;
      const settledIndex = aiFloors.length > 0 ? aiFloors[aiFloors.length - 1]!.index : state.totalTurnsCompleted;
      ctx.chatFloors = [...floors];
      ctx.windowFloors = windowFloors;
      ctx.unsettledFloors = windowFloors.filter((floor) => floor.index > previousWatermark);
      ctx.settledThroughIndex = settledIndex;
      ctx.allowedEvidenceIndexes = aiFloors.length > 0 ? new Set(aiFloors.map((floor) => floor.index)) : undefined;
      // CT-25: rebuild the module snapshot per turn against the REAL settled
      // floor index, preserving revisions/userRequirements/pending fixes.
      ctx.moduleSnapshot = buildModuleSnapshot(this.materialStore, state.chatId, settledIndex, this.clock.now(), ctx.moduleSnapshot);
      ctx.tables = await resolveTables();
      return ctx;
    };

    /**
     * Automatic next-stage planning (P0-06): when the final planned stage has
     * completed and `autoNextStage`/`maxAutomaticStages` still permits another
     * stage, ask `onRequestNextStage` to plan it instead of completing.
     */
    const tryRequestNextStage = async (): Promise<boolean> => {
      const callback = options.onRequestNextStage ?? this.onRequestNextStageDefault;
      if (!callback) return false;
      const autoNextStage = live.autoNextStage ?? options.autoNextStage ?? this.autoNextStageDefault;
      if (autoNextStage === false) return false;
      if (runMaxAutomaticStages > 0 && stagesCompletedThisRun >= runMaxAutomaticStages) return false;
      if (controller.signal.aborted || hasEpochDrifted()) return false;
      let planned: ContinuationNextStageResult;
      try {
        planned = await callback({
          session: state,
          sessionId,
          stageIndex: state.currentStageIndex,
          nextStageIndex: state.outlines.length,
          stagesCompletedThisRun,
          maxAutomaticStages: runMaxAutomaticStages,
          autoNextStage: true,
          signal: controller.signal,
        });
      } catch (error) {
        this.logger.warn(`Continuation ${sessionId} onRequestNextStage failed (completing): ${formatErrorMessage(error)}`);
        return false;
      }
      const outlines = normalizeNextStageResult(planned, state.outlines.length);
      if (outlines.length === 0) return false;
      emitState({
        ...state,
        status: 'running',
        outlines: [...state.outlines, ...outlines],
        currentStageIndex: state.outlines.length,
        currentTurnInStage: 0,
      });
      return true;
    };

    try {
      const startedAt = state.startedAt ?? this.clock.now();
      emitState({
        sessionId: state.sessionId,
        chatId: state.chatId,
        status: 'running',
        currentStageIndex: state.currentStageIndex,
        currentTurnInStage: state.currentTurnInStage,
        totalTurnsCompleted: state.totalTurnsCompleted,
        maxStages: state.maxStages,
        maxDurationMs: state.maxDurationMs,
        startedAt,
        outlines: state.outlines,
        turnLogs: state.turnLogs,
      });

      while (true) {
        // CT-09: fresh settings take effect from the very next turn.
        await refreshLiveSettings();
        armWatchdog();

        if (hasEpochDrifted()) {
          this.logger.warn(`Continuation ${sessionId} halted: chat epoch changed`);
          return stopWith('paused', 'chat_changed');
        }

        if (durationReached) {
          return stopWith('paused', 'duration_reached');
        }

        if (isAnyStopRequested()) {
          return stopWith('paused', 'manual');
        }

        if (state.currentStageIndex >= state.outlines.length) {
          if (await tryRequestNextStage()) {
            continue;
          }
          return stopWith('completed', 'completed');
        }

        if (state.maxStages > 0 && state.currentStageIndex >= state.maxStages) {
          return stopWith('paused', 'stage_limit_reached');
        }

        // Automatic-stage cap is per-run, not a total-stage cap: reaching it
        // pauses for user confirmation; approving/continuing starts a new run.
        if (
          runMaxAutomaticStages > 0 &&
          stagesCompletedThisRun >= runMaxAutomaticStages &&
          state.currentStageIndex < state.outlines.length
        ) {
          return stopWith('paused', 'stage_limit_reached');
        }

        {
          const durationMs = resolveDurationMs();
          if (durationMs > 0) {
            const elapsed = this.clock.now() - runStartedAtMs;
            if (elapsed >= durationMs) {
              return stopWith('paused', 'duration_reached');
            }
          }
        }

        const currentStage = state.outlines[state.currentStageIndex];
        if (!currentStage) {
          return stopWith('paused', 'state_invalid', 'Current stage outline is missing');
        }

        if (state.currentTurnInStage >= currentStage.targetTurns) {
          stagesCompletedThisRun += 1;
          const completedOutlines = updateOutlineStatus(
            state.outlines,
            state.currentStageIndex,
            'completed',
          );
          emitState({
            ...state,
            outlines: completedOutlines,
            currentStageIndex: state.currentStageIndex + 1,
            currentTurnInStage: 0,
          });
          await this.refreshHandoffLedger(sessionId, state.turnLogs, controller.signal, liveHandoffSemantic)
            .catch((error: unknown) => {
              this.logger.warn(
                `Continuation ${sessionId} stage handoff failed (continuing without it): ${formatErrorMessage(error)}`,
              );
            });
          continue;
        }

        if (currentStage.status !== 'running') {
          emitState({
            ...state,
            outlines: updateOutlineStatus(state.outlines, state.currentStageIndex, 'running'),
          });
        }

        const activeStage = state.outlines[state.currentStageIndex]!;

        // CT-21/CT-10: resolve real chat floors once per turn; the settled
        // index before this turn anchors generated-prose capture (CT-26).
        const turnFloors = await resolveChatFloors();
        const turnAiFloors = turnFloors.filter((floor) => floor.isAi);
        const settledBeforeTurn = turnAiFloors.length > 0 ? turnAiFloors[turnAiFloors.length - 1]!.index : -1;
        const storyWindowFloorsNow = Math.max(0, Math.floor(live.storyWindowFloors ?? 0));
        const turnWindowFloors = storyWindowFloorsNow > 0 ? turnAiFloors.slice(-storyWindowFloorsNow) : turnAiFloors;
        const storyTailCount = Math.max(0, Math.floor(live.storyTailFloors ?? 0));
        const storyTailText = storyTailCount > 0 && turnWindowFloors.length > 0
          ? turnWindowFloors.slice(-storyTailCount)
              .map((floor) => `【楼层 ${floor.index}】\n${applyRulesToText(floor.text)}`)
              .join('\n\n')
          : undefined;
        const worldbookCatalogText = formatWorldbookCatalog(worldbookSnapshot);

        // Web research runs at most once per run, and only through the TT
        // channel guard (`webResearchEnabled` is set by the domain solely
        // when SearXNG-with-URL is the configured channel).
        if (!webResearchFetched && liveWebEnabled() && this.webResearchProvider) {
          webResearchFetched = true;
          try {
            const queryParts = [
              activeStage.title,
              activeStage.goal,
              ...activeStage.beats,
            ].filter((part) => part && part.trim().length > 0);
            const query = truncateText(queryParts.join(' '), 500);
            const raw = await this.webResearchProvider(query);
            const truncated = truncateWebText(raw ?? '', runPageCharLimit);
            webResearchText = truncated.trim() ? truncated : undefined;
            if (webResearchText && runAgenticMode) {
              const firstUrl = /https?:\/\/[^\s"'<>）)]+/.exec(webResearchText)?.[0] ?? '';
              if (firstUrl) {
                this.recordWebRef(ensureAgenticCtx(), {
                  title: activeStage.title || query,
                  source: 'web',
                  url: firstUrl,
                  query,
                  brief: webResearchText,
                  status: 'ok',
                });
              }
            }
          } catch (error) {
            this.logger.warn(`Continuation ${sessionId} web research failed (continuing without it): ${formatErrorMessage(error)}`);
            webResearchText = undefined;
          }
        }

        let instruction = '';
        let pressureThisTurn = false;
        let agenticStageCompleted = false;
        if (runAgenticMode) {
          // Multi-turn agent mode: the main loop reads materials, searches the
          // frozen worldbook snapshot + corpus, may research the web and stage
          // SQL writes, then finalizes or yields an open_round instruction
          // (through the fixed opening workflow when wired; P0-05).
          const ctx = await refreshAgenticContext(activeStage, state.currentTurnInStage, turnFloors);
          const rulesNow = liveContextRules();
          const focusMessages = await buildTurnInstructionMessages(state, activeStage, this.materialStore, {
            agentPrompts: runAgentPrompts,
            historyTokenBudget: runHistoryBudget,
            contextExtractRules: rulesNow.extract,
            contextExcludeRules: rulesNow.exclude,
            webResearchText,
            worldbookCatalogText,
            storyTailText,
            handoffLedger: this.handoffBySession.get(sessionId) ?? null,
          });
          if (runPromptCache) this.observeDrift(sessionId, focusMessages, 'composer');
          ctx.contextTokens = Math.floor(
            focusMessages.reduce((sum, m) => sum + m.content.length, 0) / 4,
          ) + 1000;
          const resumeFrom = pendingResumeState;
          pendingResumeState = undefined;
          const hostReply = pendingHostReply;
          pendingHostReply = undefined;
          // CT-23: budget summary + agent/module catalogs + outline state +
          // story floor directory ride along in the main-loop prompt.
          const budgetResolution = ctx.readGate.getBudget();
          const contextSections = [
            `【运行预算】read 单批上限 ${budgetResolution.effectiveMaxReadTokens} tok（${budgetResolution.basis}），精读兜底 ${budgetResolution.effectiveFallbackTokens} tok，已授出 ${ctx.readGate.grantedTokens} tok；当前上下文约 ${ctx.contextTokens} tok；故事窗口 ${ctx.storyWindowFloors > 0 ? `最近 ${ctx.storyWindowFloors} 个 AI 楼层` : '全部 AI 楼层'}，尾部全文 ${ctx.storyTailFloors} 层，结算水位楼层 ${ctx.settledThroughIndex}。`,
            renderAgentSubagentCatalog(),
            `【资料模块目录】可写模块：${WRITABLE_MODULES.join('、')}（读取地址 $模块 或 $模块:ID，如 $HOOKS_LEDGER:H001），另有 userRequirements（$USER_REQUIREMENTS）。模块修订：${WRITABLE_MODULES.map((m) => `${m}=${ctx.moduleSnapshot.revisions[m]}`).join('，')}，userRequirements=${ctx.moduleSnapshot.revisions.userRequirements}。`,
            `【大纲状态】${state.outlines.map((o, i) => `${i === state.currentStageIndex ? '←' : ' '}第${o.stageIndex}阶段「${o.title}」[${o.status}]（目标 ${o.targetTurns} 轮）`).join('；')}`,
            ctx.windowFloors.length > 0
              ? `【正文楼层目录】${ctx.windowFloors.map((f) => `楼层 ${f.index}（约 ${f.text.length} 字，$STORY_RANGE:${f.index}-${f.index}）`).join('、')}`
              : '',
          ].filter(Boolean).join('\n');
          const ports = this.buildAgentPorts(ctx);
          const openingWorkflowEnabled = options.openingWorkflowEnabled ?? this.openingWorkflowDefault;
          const effectivePorts: AgentToolRuntimePorts = openingWorkflowEnabled
            ? ports
            : { ...ports, runOpeningWorkflow: undefined };
          const budgetOverride = Object.values(liveAgentRunBudget).some((v) => v !== undefined && v > 0)
            ? liveAgentRunBudget
            : undefined;
          const onEventSink = options.onEvent ?? this.onEventDefault;
          const loopResult = await runContinuationAgentMainLoop({
            modelCall: modelCallerFromGateway(this.aiGateway, { namespace: `cont-${sessionId}` }),
            ports: effectivePorts,
            ...(runAgentPrompts['main']?.trim() ? { systemPrompt: runAgentPrompts['main']!.trim() } : {}),
            userPrompt: focusMessages[1]?.content ?? '',
            contextText: contextSections,
            allowSubagentWrites: true,
            onEvent: (event) => {
              this.recordSessionEvent(sessionId, event);
              try {
                onEventSink?.(event);
              } catch {
                // Session-stream sinks must never break the run.
              }
            },
            ...(resumeFrom ? { resumeFrom } : {}),
            ...(hostReply ? { hostReply } : {}),
            signal: controller.signal,
            ...(budgetOverride ? { budget: budgetOverride } : {}),
          });
          const saveResumeCheckpoint = async (resumeState: ContinuationAgentMainLoopResumeState, status: string): Promise<void> => {
            if (!runCache) return;
            await runCache.save({
              chatId: chatScopeKey,
              sessionId,
              cursorKey: buildContinuationRunCursorKey(sessionId, state.currentStageIndex, state.currentTurnInStage),
              checkpoint: { resumeState, status },
            }).catch((error: unknown) => {
              this.logger.warn(`Continuation ${sessionId} agent cache save failed: ${formatErrorMessage(error)}`);
            });
          };
          agenticStageCompleted = loopResult.progress.stageCompleted === true;
          if (loopResult.status === 'finalized') {
            instruction = loopResult.instruction.trim();
            if (loopResult.protocolRejections > 0) pressureThisTurn = true;
          } else if (loopResult.status === 'open_round_yield') {
            instruction = loopResult.turnInstruction.instruction.trim();
            pendingResumeState = loopResult.resumeState;
            await saveResumeCheckpoint(loopResult.resumeState, loopResult.status);
          } else if (loopResult.status === 'blocked') {
            await saveResumeCheckpoint(loopResult.resumeState, loopResult.status);
            return stopWith(
              'paused',
              'manual',
              loopResult.unresolved.length > 0
                ? `${loopResult.reason}（未决：${loopResult.unresolved.join('；')}）`
                : loopResult.reason,
            );
          } else {
            await saveResumeCheckpoint(loopResult.resumeState, loopResult.status);
            if (hasEpochDrifted()) {
              return stopWith('paused', 'chat_changed');
            }
            if (durationReached) {
              return stopWith('paused', 'duration_reached');
            }
            return stopWith('paused', 'manual', loopResult.reason);
          }
          if (!instruction) {
            this.logger.error(`Continuation ${sessionId} agent loop returned an empty instruction`);
            return stopWith('failed', 'internal_ai_retry_exhausted', 'Agent loop returned an empty instruction');
          }
        } else {
          const totalAiAttempts = 1 + runInternalRetries;
          let lastAiError = '';
          let generated = false;
          for (let aiAttempt = 1; aiAttempt <= totalAiAttempts; aiAttempt += 1) {
            try {
              const rulesNow = liveContextRules();
              const messages = await buildTurnInstructionMessages(state, activeStage, this.materialStore, {
                agentPrompts: runAgentPrompts,
                historyTokenBudget: runHistoryBudget,
                contextExtractRules: rulesNow.extract,
                contextExcludeRules: rulesNow.exclude,
                webResearchText,
                worldbookCatalogText,
                storyTailText,
                handoffLedger: this.handoffBySession.get(sessionId) ?? null,
              });
              if (runPromptCache) this.observeDrift(sessionId, messages, 'composer');
              const aiResult = await this.aiGateway.complete({
                namespace: `cont-${state.sessionId}`,
                role: 'continuation',
                messages,
                signal: controller.signal,
              });
              instruction = aiResult.content.trim();
              generated = instruction.length > 0;
              if (aiAttempt > 1) pressureThisTurn = true;
              break;
            } catch (error) {
              if (hasEpochDrifted()) {
                return stopWith('paused', 'chat_changed');
              }
              if (durationReached) {
                return stopWith('paused', 'duration_reached');
              }
              if (isImmediateStop() || controller.signal.aborted) {
                return stopWith('paused', 'manual');
              }
              lastAiError = formatErrorMessage(error);
              pressureThisTurn = true;
              this.logger.warn(
                `Continuation ${sessionId} AI instruction attempt ${aiAttempt}/${totalAiAttempts} failed: ${lastAiError}`,
              );
            }
          }
          if (!generated) {
            this.logger.error(`Continuation ${sessionId} AI instruction failed: ${lastAiError}`);
            return stopWith('failed', 'internal_ai_retry_exhausted', lastAiError || 'Internal AI returned an empty instruction');
          }
        }

        // Reviewer pass (only when a reviewer prompt is configured; unknown
        // verdicts keep the draft, `REVISE:` replaces it — the fixer step).
        const reviewerPrompt = runAgentPrompts['reviewer']?.trim();
        if (reviewerPrompt && runWorkflow.autoFixEnabled !== false) {
          // CT-10: repairMaxExtraReads adds repair attempts when configured.
          const repairExtra = runWorkflow.repairMaxExtraReads !== undefined && runWorkflow.repairMaxExtraReads > 0
            ? Math.floor(runWorkflow.repairMaxExtraReads)
            : 0;
          const fixAttempts = Math.max(0, Math.floor(runWorkflow.autoFixMaxAttempts ?? runWorkflow.reviseLimit ?? 2)) + repairExtra;
          for (let fixRound = 0; fixRound < fixAttempts; fixRound += 1) {
            try {
              const review = await this.aiGateway.complete({
                namespace: `cont-${state.sessionId}`,
                role: 'continuation',
                messages: [
                  { role: 'system', content: reviewerPrompt },
                  { role: 'user', content: `请审查下一轮续写指令；通过请只回复 APPROVE，需要修正请回复 REVISE: <修正后的指令>。\n\n阶段目标：${activeStage.goal}\n待审指令：${instruction}` },
                ],
                signal: controller.signal,
              });
              const verdict = parseReviewVerdict(review.content);
              if (verdict.verdict === 'revise' && verdict.revised) {
                instruction = verdict.revised;
                pressureThisTurn = true;
                continue;
              }
              break;
            } catch {
              break; // Review failure is non-fatal: keep the draft instruction.
            }
          }
        }

        // Pre-send final review gate.
        if (runFinalReview.enabled === true) {
          const finalPrompt = runAgentPrompts['finalReviewer']?.trim()
            || '你是发送前终审器。只回复 APPROVE 或 REVISE: <修正后的指令>。';
          // CT-10: final-review extra reads add revise rounds when configured.
          const finalExtra = runFinalReview.maxExtraReads !== undefined && runFinalReview.maxExtraReads > 0
            ? Math.floor(runFinalReview.maxExtraReads)
            : 0;
          const reviseLimit = Math.max(0, Math.floor(runFinalReview.reviseLimit ?? runWorkflow.reviseLimit ?? 2)) + finalExtra;
          for (let reviseRound = 0; reviseRound < reviseLimit; reviseRound += 1) {
            try {
              const review = await this.aiGateway.complete({
                namespace: `cont-${state.sessionId}`,
                role: 'continuation',
                messages: [
                  { role: 'system', content: finalPrompt },
                  { role: 'user', content: `待终审指令：${instruction}` },
                ],
                signal: controller.signal,
              });
              const verdict = parseReviewVerdict(review.content);
              if (verdict.verdict === 'revise' && verdict.revised) {
                instruction = verdict.revised;
                pressureThisTurn = true;
                continue;
              }
              break;
            } catch {
              break;
            }
          }
        }

        if (hasEpochDrifted()) {
          return stopWith('paused', 'chat_changed');
        }

        if (durationReached) {
          return stopWith('paused', 'duration_reached');
        }

        if (isImmediateStop()) {
          return stopWith('paused', 'manual');
        }

        const totalAttempts = 1 + runMaxRetries;
        let turnSucceeded = false;
        let turnOutput: string | undefined;
        let lastTurnError = 'Turn execution failed';

        for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
          if (hasEpochDrifted()) {
            return stopWith('paused', 'chat_changed');
          }
          if (isImmediateStop()) {
            return stopWith('paused', 'manual');
          }

          try {
            const execResult = await turnExecutor(instruction, controller.signal);
            if (hasEpochDrifted()) {
              return stopWith('paused', 'chat_changed');
            }
            if (durationReached) {
              return stopWith('paused', 'duration_reached');
            }
            if (isImmediateStop()) {
              return stopWith('paused', 'manual');
            }

            if (execResult.ok) {
              turnSucceeded = true;
              turnOutput = execResult.output;
              if (attempt > 1) pressureThisTurn = true;
              break;
            }
            lastTurnError = execResult.error ?? 'Turn executor returned ok: false';
            if (execResult.nonRetryable === true || execResult.exhausted === true) {
              // Bridge/host already spent its retry budget; never resend here.
              break;
            }
            if (attempt > 1 || attempt < totalAttempts) pressureThisTurn = true;
          } catch (error) {
            if (hasEpochDrifted()) {
              return stopWith('paused', 'chat_changed');
            }
            if (durationReached) {
              return stopWith('paused', 'duration_reached');
            }
            if (isImmediateStop() || controller.signal.aborted) {
              return stopWith('paused', 'manual');
            }
            lastTurnError = formatErrorMessage(error);
            pressureThisTurn = true;
          }

          this.logger.warn(
            `Continuation ${sessionId} turn attempt ${attempt}/${totalAttempts} failed: ${lastTurnError}`,
          );
        }

        if (!turnSucceeded) {
          return stopWith('paused', 'generation_retry_exhausted', lastTurnError);
        }

        // CT-26: capture the actual generated host prose into the turn log.
        // Executors that only return `{ok:true}` leave `output` empty; the
        // real prose is the newest AI chat floor beyond the settled index.
        if (!turnOutput?.trim()) {
          const afterFloors = await resolveChatFloors().catch((): ResolvedChatFloor[] => []);
          const freshFloors = afterFloors.filter((floor) => floor.isAi && floor.index > settledBeforeTurn);
          const freshest = freshFloors[freshFloors.length - 1];
          if (freshest && freshest.text.trim()) {
            turnOutput = freshest.text;
          }
        }

        const nextTotalTurns = state.totalTurnsCompleted + 1;
        const nextTurnInStage = state.currentTurnInStage + 1;
        const newLogEntry: ContinuationSessionState['turnLogs'][number] = {
          turnIndex: nextTotalTurns,
          stageIndex: state.currentStageIndex,
          instruction,
          ...(turnOutput !== undefined ? { generatedSummary: turnOutput } : {}),
          timestamp: this.clock.now(),
        };
        const compactedLogs = compactTurnHistory(
          [...state.turnLogs, newLogEntry],
          this.maxTurnLogs,
        );

        let nextOutlines = state.outlines;
        let nextStageIndex = state.currentStageIndex;
        let resolvedTurnInStage = nextTurnInStage;

        // calibrate_progress completion (P0-05) also closes the stage.
        if (nextTurnInStage >= activeStage.targetTurns || agenticStageCompleted) {
          nextOutlines = updateOutlineStatus(state.outlines, state.currentStageIndex, 'completed');
          nextStageIndex = state.currentStageIndex + 1;
          resolvedTurnInStage = 0;
          stagesCompletedThisRun += 1;
          await this.refreshHandoffLedger(sessionId, [...state.turnLogs, newLogEntry], controller.signal, liveHandoffSemantic)
            .catch((error: unknown) => {
              this.logger.warn(
                `Continuation ${sessionId} stage handoff failed (continuing without it): ${formatErrorMessage(error)}`,
              );
            });
        }

        consecutivePressureTurns = pressureThisTurn ? consecutivePressureTurns + 1 : 0;

        state = {
          sessionId: state.sessionId,
          chatId: state.chatId,
          status: getStopMode() === 'after_inflight' ? 'stopping_after_inflight' : 'running',
          currentStageIndex: nextStageIndex,
          currentTurnInStage: resolvedTurnInStage,
          totalTurnsCompleted: nextTotalTurns,
          maxStages: state.maxStages,
          maxDurationMs: state.maxDurationMs,
          startedAt: state.startedAt,
          outlines: nextOutlines,
          turnLogs: compactedLogs,
        };

        if (pendingResumeState) {
          pendingHostReply = turnOutput;
        }
        if (runCache) {
          await runCache.save({
            chatId: chatScopeKey,
            sessionId,
            cursorKey: buildContinuationRunCursorKey(sessionId, nextStageIndex, resolvedTurnInStage),
            nextIteration: nextTotalTurns + 1,
            lastCompletedIteration: nextTotalTurns,
            checkpoint: {
              stageIndex: nextStageIndex,
              turnInStage: resolvedTurnInStage,
              instruction,
              outputSummary: turnOutput ? turnOutput.slice(0, 500) : null,
              ...(pendingResumeState ? { resumeState: pendingResumeState, hostReply: pendingHostReply ?? null } : {}),
            },
          }).catch((error: unknown) => {
            this.logger.warn(`Continuation ${sessionId} turn cache save failed: ${formatErrorMessage(error)}`);
          });
        }

        if (nextStageIndex >= nextOutlines.length) {
          // P0-06: plan another stage instead of completing when permitted.
          const appended = await tryRequestNextStage();
          if (!appended) {
            emitState(state);
            return stopWith('completed', 'completed');
          }
        }

        if (isAnyStopRequested()) {
          return stopWith('paused', 'manual');
        }

        if (durationReached) {
          return stopWith('paused', 'duration_reached');
        }

        if (runPressureLimit > 0 && consecutivePressureTurns >= runPressureLimit) {
          return stopWith(
            'paused',
            'manual',
            `Consecutive pressure turns (${consecutivePressureTurns}) reached the configured limit (${runPressureLimit}); paused for review`,
          );
        }

        emitState(state);

        // CT-10: inter-turn loop delay (abortable; watchdog still applies).
        const loopDelaySeconds = Math.max(0, live.loopDelaySeconds ?? 0);
        if (loopDelaySeconds > 0 && !controller.signal.aborted) {
          const abortedByDelay = await sleepAbortable(Math.floor(loopDelaySeconds * 1000), controller.signal);
          if (abortedByDelay) {
            if (durationReached) {
              return stopWith('paused', 'duration_reached');
            }
            return stopWith('paused', 'manual');
          }
        }
      }
    } finally {
      if (watchdogTimer !== undefined) {
        clearTimeout(watchdogTimer);
        watchdogTimer = undefined;
      }
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      if (this.activeRuns.get(sessionId) === control) {
        this.activeRuns.delete(sessionId);
      }
    }
  }
}
