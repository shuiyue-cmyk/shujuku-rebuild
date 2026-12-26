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
  readWorldbookSnapshotEntry,
  searchWorldbookSnapshot,
  type ContinuationWorldbookSnapshot,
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
  ContinuationPromptDriftDetector,
  createContinuationRunCache,
  type ContinuationPromptDriftReport,
  type ContinuationRunCache,
  type ContinuationRunResumeState,
} from './agent/run-cache-and-drift';
import {
  runContinuationAgentMainLoop,
  type ContinuationAgentMainLoopResumeState,
} from './agent/agent-main-loop';
import { modelCallerFromGateway } from './agent/agent-subagent-runtime';
import type {
  AgentCompactHistoryResult,
  AgentSearchScope,
  AgentStageWriteRequest,
  AgentStageWriteResult,
  AgentToolRuntimePorts,
  AgentWebToolCall,
} from './agent/agent-protocol';
import {
  AgentReadGate,
  AgentWriteTransaction,
  createEmptyModuleSnapshot,
  searchContinuationCorpus,
  type ContinuationCorpus,
  type ContinuationModuleSnapshot,
  type ModuleEntryMap,
  type SqlWriteExecutor,
  type WritableModule,
  WRITABLE_MODULES,
} from './agent/sql-write-transaction';
import { truncateWebText } from './agent/web-research-client';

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
}

export interface ContinuationWorkflowConfig {
  readonly autoFixEnabled?: boolean;
  readonly autoFixMaxAttempts?: number;
  readonly reviseLimit?: number;
}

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

/** Compact one-line-per-entry worldbook catalog for prompt injection (capped). */
function formatWorldbookCatalog(snapshot: ContinuationWorldbookSnapshot): string {
  if (!snapshot.available || snapshot.entries.length === 0) return '';
  const lines: string[] = [];
  let chars = 0;
  for (const entry of snapshot.entries) {
    const keys = entry.keys.length > 0 ? ` keys=[${entry.keys.join(', ')}]` : '';
    const line = `- 《${entry.bookName}》${entry.title} (uid=${entry.uid}, ~${entry.tokens} tok)${keys}`;
    chars += line.length + 1;
    if (chars > 2400) break;
    lines.push(line);
  }
  return lines.length > 0 ? lines.join('\n') : '';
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
  if (materialBlock.length > 0 && ((buildOptions.contextExtractRules?.length ?? 0) > 0 || (buildOptions.contextExcludeRules?.length ?? 0) > 0)) {
    materialBlock = applyContinuationContextRules(
      materialBlock,
      buildOptions.contextExtractRules ?? [],
      buildOptions.contextExcludeRules ?? [],
    ).trim();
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

  const userParts: string[] = [
    `Stage ${stage.stageIndex}: ${stage.title}`,
    `Goal: ${stage.goal}`,
    `Beats:\n${stage.beats.map((b, i) => `${i + 1}. ${b}`).join('\n')}`,
    `Turn in stage: ${session.currentTurnInStage + 1} / ${stage.targetTurns}`,
    `Recent history:\n${historyBlock}`,
  ];
  if (buildOptions.handoffLedger && ledgerHasContent(buildOptions.handoffLedger)) {
    userParts.push(`Handoff ledger (V2):\n${renderHandoffLedgerReport(buildOptions.handoffLedger)}`);
  }
  if (buildOptions.worldbookCatalogText && buildOptions.worldbookCatalogText.trim().length > 0) {
    userParts.push(`Worldbook (read-only snapshot):\n${buildOptions.worldbookCatalogText.trim()}`);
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
  turnLogs: ContinuationSessionState['turnLogs'];
  readonly webResearchEnabled: boolean;
  readonly pageCharLimit: number;
  readonly historyTriggerTokens: number;
  contextTokens: number;
  readonly readGate: AgentReadGate;
  readonly runCache: ContinuationRunCache | undefined;
  readonly promptCacheEnabled: boolean;
  moduleSnapshot: ContinuationModuleSnapshot;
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
): ContinuationModuleSnapshot {
  const snapshot = createEmptyModuleSnapshot(now);
  snapshot.settledThroughIndex = settledIndex;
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
  return snapshot;
};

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
        if (isRecordValue(parsedPayload)) fields = { ...parsedPayload };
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
  return out.length > 0 ? out : ['materials', 'modules', 'story', 'outline', 'worldbook'];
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

  /** Records one outbound prompt sequence with the prefix-drift detector. */
  private observeDrift(sessionId: string, messages: readonly AiChatMessage[]): void {
    const report = this.driftDetector.observe(
      `cont-${sessionId}`,
      messages.map((message) => ({
        role: message.role,
        content: message.content,
        cachePrefix: message.role === 'system',
      })),
    );
    this.driftBySession.set(sessionId, report);
  }

  /** Re-summarizes the V2 handoff ledger from turn logs (deterministic unless opted in). */
  private async refreshHandoffLedger(
    sessionId: string,
    turnLogs: ContinuationSessionState['turnLogs'],
    signal?: AbortSignal,
  ): Promise<void> {
    const previous = this.handoffBySession.get(sessionId) ?? null;
    const result = await summarizeStageHandoffV2(
      this.handoffSemantic ? this.aiGateway : null,
      {
        previous,
        messages: turnLogsToHandoffMessages(turnLogs),
        ...(signal ? { signal } : {}),
        now: (): number => this.clock.now(),
      },
    );
    this.handoffBySession.set(sessionId, result.state);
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

  /** Resolves one agent read address to body text (materials / modules / worldbook / story). */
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
          ? `《${entry.bookName}》${entry.title}\n${entry.content}`
          : '（世界书条目不存在或未启用：请先用 worldbook_search 定位）',
      };
    }

    const materialMatch = /^\$MATERIAL\s*[:：]\s*(.+)$/i.exec(label);
    if (materialMatch) {
      const material = this.materialStore.get(materialMatch[1]!.trim(), ctx.chatId ?? undefined);
      return { label, text: material ? material.content : '（资料不存在）' };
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

    const storyMatch = /^\$STORY(?:_RANGE)?\s*[:：]?\s*(\d+)\s*[-~至]\s*(\d+)$/i.exec(label);
    if (storyMatch) {
      const from = Number.parseInt(storyMatch[1]!, 10);
      const to = Number.parseInt(storyMatch[2]!, 10);
      const slice = ctx.turnLogs.filter((log) => log.turnIndex >= from && log.turnIndex <= to);
      return {
        label,
        text: slice.length > 0
          ? slice.map((log) => `#${log.turnIndex} ${log.instruction}${log.generatedSummary ? `\n-> ${log.generatedSummary}` : ''}`).join('\n\n')
          : '（该剧情范围尚无记录）',
      };
    }

    if (/^\$STORY/i.test(label)) {
      return {
        label,
        text: ctx.turnLogs.length > 0
          ? ctx.turnLogs.map((log) => `#${log.turnIndex} ${log.instruction}`).join('\n')
          : '（尚无剧情记录）',
      };
    }

    const hits = this.materialStore.searchMaterials(label.replace(/^\$/, ''), ctx.chatId ?? undefined, { maxResults: 5 });
    const hitText = hits.hits.map((hit) => `[${hit.scope}] ${hit.label}\n${hit.snippet}`).join('\n\n');
    return { label, text: hitText || '（无法解析的读取地址，请使用 $模块 / $模块:ID / $WORLDBOOK:书名:uid / $MATERIAL:id / $STORY_RANGE:a-b）' };
  }

  /** Corpus for `searchContinuationCorpus` over materials/modules/worldbook/outline/story. */
  private buildCorpus(ctx: AgenticRunContext): ContinuationCorpus {
    const snapshot = ctx.moduleSnapshot;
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
        content: entry.content,
      })),
      outline: {
        title: ctx.outline.title,
        goal: ctx.outline.goal,
        beats: ctx.outline.beats,
      },
      storyFloors: ctx.turnLogs.map((log) => ({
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

  /** Applies one restricted SQL write through `AgentWriteTransaction` (atomic). */
  private async applyStageWrite(
    ctx: AgenticRunContext,
    request: AgentStageWriteRequest,
  ): Promise<AgentStageWriteResult> {
    const parsed = parseRestrictedWriteSql(request.sql, request.reason);
    if ('message' in parsed) {
      return { status: 'rejected', message: parsed.message };
    }
    const write = parsed.write;
    const tx = new AgentWriteTransaction(ctx.moduleSnapshot, {
      readGate: ctx.readGate,
      requireReadBeforeWrite: true,
      agentName: request.role,
      now: (): number => this.clock.now(),
      ...(write.kind !== 'userRequirements' && write.expectedRevision !== undefined
        ? { expectedRevisions: { [write.module]: write.expectedRevision } }
        : {}),
      ...(this.sqlWriteExecutor ? { sqlExecutor: this.sqlWriteExecutor } : {}),
    });
    if (write.kind === 'userRequirements') {
      tx.stageUserRequirements(write.values);
    } else if (write.kind === 'upsert') {
      const entry = {
        ...moduleEntryDefaults(write.module, ctx.moduleSnapshot.settledThroughIndex),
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
    this.persistAppliedModules(ctx, result.appliedModules);
    return {
      status: 'committed',
      message: `写入已提交（${result.appliedModules.join(', ') || '无模块'}）。`,
      receipt: result.sqlStatements.map((s) => s.sql).join(';\n'),
    };
  }

  /** Wires every Wave 8A subsystem into the agent tool ports for one turn. */
  private buildAgentPorts(ctx: AgenticRunContext): AgentToolRuntimePorts {
    return {
      readMaterial: async (request) => {
        if (ctx.signal.aborted) throw abortErrorLike();
        const resolved = request.reads.map((addr) => this.resolveReadAddress(ctx, addr));
        const decision = await ctx.readGate.gateBatch(
          resolved.map((r) => ({ label: r.label, text: r.text })),
          ctx.contextTokens,
        );
        if (!decision.allowed) return decision.report;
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
        return result.hits
          .map((hit) => `[${hit.scope}] ${hit.label} @${hit.address} (score=${hit.score})\n${hit.snippet}`)
          .join('\n\n');
      },
      searchWorldbook: async (request) => {
        if (!ctx.worldbookSnapshot.available) {
          return '（世界书快照不可用：宿主未提供世界书读取通道）';
        }
        const hits = searchWorldbookSnapshot(ctx.worldbookSnapshot, request.query, {
          limit: request.maxResults,
        });
        if (hits.length === 0) return '（世界书无命中）';
        return hits
          .map((hit) => `《${hit.bookName}》${hit.title} (uid=${hit.uid}, ~${hit.tokens} tok, matched=${hit.matchedIn})\n${hit.snippet}`)
          .join('\n\n');
      },
      webResearch: async (request) => {
        if (!ctx.webResearchEnabled || !this.webResearchProvider) {
          return '【网页检索未启用】当前运行未通过 TT 渠道守卫（仅 SearXNG 且须填写实例地址）或未装配检索端口。';
        }
        const query = webToolQuery(request.tool);
        if (!query) return '【网页检索】工具调用缺少查询文本。';
        try {
          const raw = await this.webResearchProvider(query);
          const text = truncateWebText(raw ?? '', ctx.pageCharLimit);
          return text.trim() ? text : '（检索无结果）';
        } catch (error) {
          return `【网页检索失败】${formatErrorMessage(error)}`;
        }
      },
      stageWrite: async (request) => this.applyStageWrite(ctx, request),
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
        const cursorKey = `${ctx.sessionId}#${ctx.outline.stageIndex}#${ctx.outline.stageIndex}`;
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
        const report = this.driftDetector.observe(`cont-${ctx.sessionId}`, [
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
            this.handoffSemantic ? this.aiGateway : null,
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

    // Per-run settings snapshot (fresh per startOrResume call).
    const runMaxRetries = Math.max(0, Math.floor(options.maxRetriesPerTurn ?? this.maxRetriesPerTurn));
    const runInternalRetries = Math.max(0, Math.floor(options.internalAiRetryLimit ?? this.internalAiRetryLimit));
    const runAgentPrompts = options.agentPrompts ?? this.agentPrompts;
    const runFinalReview = options.finalReview ?? this.finalReview;
    const runWorkflow = { ...this.workflow, ...(options.workflow ?? {}) };
    const runHistoryBudget = options.historyTokenBudget ?? this.historyTokenBudget;
    const runPressureLimit = Math.max(0, Math.floor(options.maxConsecutivePressureTurns ?? this.maxConsecutivePressureTurns));
    const runMaxAutomaticStages = options.maxAutomaticStages !== undefined
      ? Math.max(0, Math.floor(options.maxAutomaticStages))
      : 0;
    let stagesCompletedThisRun = 0;
    let consecutivePressureTurns = 0;
    let webResearchText: string | undefined;
    let webResearchFetched = false;

    const runAgenticMode = options.agenticMode ?? this.agenticModeDefault;
    const runPromptCache = options.promptCacheEnabled ?? this.promptCacheDefault;
    const runCache: ContinuationRunCache | undefined = runPromptCache
      ? this.ensureRunCache()
      : this.runCacheInstance;
    const runPageCharLimit = options.webResearchPageCharLimit !== undefined
      ? Math.max(0, Math.floor(options.webResearchPageCharLimit))
      : this.webResearchPageCharLimit;
    const chatScopeKey = state.chatId ?? '__default__';
    let pendingResumeState: ContinuationAgentMainLoopResumeState | undefined;
    let pendingHostReply: string | undefined;

    // Read-only worldbook snapshot frozen once per run (job #18). Capture
    // failures degrade to an unavailable snapshot — never fail the run.
    let worldbookSnapshot: ContinuationWorldbookSnapshot = buildEmptyContinuationWorldbookSnapshot(false);
    if (this.host) {
      try {
        worldbookSnapshot = await captureContinuationWorldbookSnapshot(this.host, {
          logger: this.logger,
          signal: controller.signal,
        });
      } catch {
        worldbookSnapshot = buildEmptyContinuationWorldbookSnapshot(false);
      }
      this.worldbookBySession.set(sessionId, worldbookSnapshot);
    }
    const worldbookCatalogText = formatWorldbookCatalog(worldbookSnapshot);

    // Seed the V2 handoff ledger from already-persisted turn logs (job #17).
    if (!this.handoffBySession.has(sessionId) && state.turnLogs.length > 0) {
      await this.refreshHandoffLedger(sessionId, state.turnLogs, controller.signal)
        .catch((error: unknown) => {
          this.logger.warn(
            `Continuation ${sessionId} handoff seed failed (continuing without it): ${formatErrorMessage(error)}`,
          );
        });
    }

    // Iteration-level resume: restore the agent loop state cached for the
    // exact cursor when prompt cache is enabled (job #19).
    if (runCache) {
      const cursorKey = `${sessionId}#${state.currentStageIndex}#${state.currentTurnInStage}`;
      const cached = runCache.load(chatScopeKey, sessionId, { cursorKey });
      const checkpoint: unknown = cached?.checkpoint;
      if (isRecordValue(checkpoint)) {
        const resumeRaw: unknown = checkpoint['resumeState'];
        if (isAgentResumeState(resumeRaw)) pendingResumeState = resumeRaw;
        const replyRaw: unknown = checkpoint['hostReply'];
        if (typeof replyRaw === 'string' && replyRaw.trim()) pendingHostReply = replyRaw;
      }
    }

    const agenticCtx: AgenticRunContext | undefined = runAgenticMode
      ? {
          sessionId,
          chatId: state.chatId,
          signal: controller.signal,
          worldbookSnapshot,
          outline: state.outlines[state.currentStageIndex] ?? ({} as StageOutline),
          turnLogs: state.turnLogs,
          webResearchEnabled: options.webResearchEnabled === true,
          pageCharLimit: runPageCharLimit,
          historyTriggerTokens: runHistoryBudget > 0 ? Math.floor(runHistoryBudget) : DEFAULT_HISTORY_TOKEN_BUDGET,
          contextTokens: 1000,
          readGate: new AgentReadGate({
            historyTokenBudget: runHistoryBudget > 0 ? Math.floor(runHistoryBudget) : DEFAULT_HISTORY_TOKEN_BUDGET,
            readTokenBudget: options.agentReadTokenBudget ?? this.agentReadTokenBudget,
            fallbackTokens: options.agentReadFallbackTokens ?? this.agentReadFallbackTokens,
          }),
          runCache,
          promptCacheEnabled: runPromptCache,
          moduleSnapshot: buildModuleSnapshot(
            this.materialStore,
            state.chatId,
            state.totalTurnsCompleted,
            this.clock.now(),
          ),
        }
      : undefined;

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
        if (hasEpochDrifted()) {
          this.logger.warn(`Continuation ${sessionId} halted: chat epoch changed`);
          return stopWith('paused', 'chat_changed');
        }

        if (isAnyStopRequested()) {
          return stopWith('paused', 'manual');
        }

        if (state.currentStageIndex >= state.outlines.length) {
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

        if (state.maxDurationMs > 0 && state.startedAt !== null) {
          const elapsed = this.clock.now() - state.startedAt;
          if (elapsed >= state.maxDurationMs) {
            return stopWith('paused', 'duration_reached');
          }
        }

        const currentStage = state.outlines[state.currentStageIndex];
        if (!currentStage) {
          return stopWith('paused', 'state_invalid', 'Current stage outline is missing');
        }

        if (state.currentTurnInStage >= currentStage.targetTurns) {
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
          await this.refreshHandoffLedger(sessionId, state.turnLogs, controller.signal)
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

        // Web research runs at most once per run, and only through the TT
        // channel guard (`webResearchEnabled` is set by the domain solely
        // when SearXNG-with-URL is the configured channel).
        if (!webResearchFetched && options.webResearchEnabled === true && this.webResearchProvider) {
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
          } catch (error) {
            this.logger.warn(`Continuation ${sessionId} web research failed (continuing without it): ${formatErrorMessage(error)}`);
            webResearchText = undefined;
          }
        }

        let instruction = '';
        let pressureThisTurn = false;
        if (runAgenticMode && agenticCtx) {
          // Multi-turn agent mode: the main loop reads materials, searches the
          // frozen worldbook snapshot + corpus, may research the web and stage
          // SQL writes, then finalizes or yields an open_round instruction.
          agenticCtx.outline = activeStage;
          agenticCtx.turnLogs = state.turnLogs;
          const focusMessages = await buildTurnInstructionMessages(state, activeStage, this.materialStore, {
            agentPrompts: runAgentPrompts,
            historyTokenBudget: runHistoryBudget,
            contextExtractRules: options.contextExtractRules ?? this.contextExtractRules,
            contextExcludeRules: options.contextExcludeRules ?? this.contextExcludeRules,
            webResearchText,
            worldbookCatalogText,
            handoffLedger: this.handoffBySession.get(sessionId) ?? null,
          });
          if (runPromptCache) this.observeDrift(sessionId, focusMessages);
          agenticCtx.contextTokens = Math.floor(
            focusMessages.reduce((sum, m) => sum + m.content.length, 0) / 4,
          ) + 1000;
          const resumeFrom = pendingResumeState;
          pendingResumeState = undefined;
          const hostReply = pendingHostReply;
          pendingHostReply = undefined;
          const loopResult = await runContinuationAgentMainLoop({
            modelCall: modelCallerFromGateway(this.aiGateway, { namespace: `cont-${sessionId}` }),
            ports: this.buildAgentPorts(agenticCtx),
            ...(runAgentPrompts['main']?.trim() ? { systemPrompt: runAgentPrompts['main']!.trim() } : {}),
            userPrompt: focusMessages[1]?.content ?? '',
            ...(resumeFrom ? { resumeFrom } : {}),
            ...(hostReply ? { hostReply } : {}),
            signal: controller.signal,
            ...(options.agentRunBudget ? { budget: options.agentRunBudget } : {}),
          });
          const saveResumeCheckpoint = async (resumeState: ContinuationAgentMainLoopResumeState, status: string): Promise<void> => {
            if (!runCache) return;
            await runCache.save({
              chatId: chatScopeKey,
              sessionId,
              cursorKey: `${sessionId}#${state.currentStageIndex}#${state.currentTurnInStage}`,
              checkpoint: { resumeState, status },
            }).catch((error: unknown) => {
              this.logger.warn(`Continuation ${sessionId} agent cache save failed: ${formatErrorMessage(error)}`);
            });
          };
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
              const messages = await buildTurnInstructionMessages(state, activeStage, this.materialStore, {
                agentPrompts: runAgentPrompts,
                historyTokenBudget: runHistoryBudget,
                contextExtractRules: options.contextExtractRules ?? this.contextExtractRules,
                contextExcludeRules: options.contextExcludeRules ?? this.contextExcludeRules,
                webResearchText,
                worldbookCatalogText,
                handoffLedger: this.handoffBySession.get(sessionId) ?? null,
              });
              if (runPromptCache) this.observeDrift(sessionId, messages);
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
          const fixAttempts = Math.max(0, Math.floor(runWorkflow.autoFixMaxAttempts ?? runWorkflow.reviseLimit ?? 2));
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
          const reviseLimit = Math.max(0, Math.floor(runFinalReview.reviseLimit ?? runWorkflow.reviseLimit ?? 2));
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

        if (nextTurnInStage >= activeStage.targetTurns) {
          nextOutlines = updateOutlineStatus(state.outlines, state.currentStageIndex, 'completed');
          nextStageIndex = state.currentStageIndex + 1;
          resolvedTurnInStage = 0;
          stagesCompletedThisRun += 1;
          await this.refreshHandoffLedger(sessionId, [...state.turnLogs, newLogEntry], controller.signal)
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
            cursorKey: `${sessionId}#${nextStageIndex}#${resolvedTurnInStage}`,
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
          return stopWith('completed', 'completed');
        }

        if (isAnyStopRequested()) {
          return stopWith('paused', 'manual');
        }

        if (runPressureLimit > 0 && consecutivePressureTurns >= runPressureLimit) {
          return stopWith(
            'paused',
            'manual',
            `Consecutive pressure turns (${consecutivePressureTurns}) reached the configured limit (${runPressureLimit}); paused for review`,
          );
        }

        emitState(state);
      }
    } finally {
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      if (this.activeRuns.get(sessionId) === control) {
        this.activeRuns.delete(sessionId);
      }
    }
  }
}
