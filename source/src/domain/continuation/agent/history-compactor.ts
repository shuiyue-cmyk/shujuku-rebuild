/**
 * domain/continuation/agent/history-compactor.ts — token-budget history
 * compaction (Wave 8A-2, port of upstream `agent-history-compactor.ts` +
 * `agent-token-budget.ts` @ d681465c).
 *
 * Long multi-turn continuation histories are compacted by *token budget*
 * (real injected `TokenCounter`, CJK/ASCII-accurate fallback estimator):
 * whole oldest turns are dropped and folded into a structured handoff
 * report + V2 ledger seeded from `handoff-summarizer.ts`. System-prompt
 * messages and the active-stage anchor turn are always preserved verbatim,
 * as are the most recent turns; older tool traces survive only as digests /
 * read keys inside the handoff report. This replaces any naive item-count /
 * char-count truncation.
 *
 * Timing mirrors upstream: crossing the trigger only *registers* compaction;
 * mid-turn overruns defer to the turn boundary unless they exceed
 * `HISTORY_EMERGENCY_FACTOR` × budget (`resolveCompactionTiming`).
 *
 * Zero global mutable state, zero `any`, zero `replaceAll`. Token counting
 * and handoff summarization are injected (DI); nothing touches host globals.
 */

import {
  countTokensWithFallback,
  createEmptyHandoffLedgerV2,
  estimateTokensFallback,
  summarizeAgentHandoff,
  type ContinuationHandoffLedgerV2,
  type HandoffSemanticSummaryAdapter,
  type TokenCounter,
} from './handoff-summarizer';

export { estimateTokensFallback, countTokensWithFallback };
export type { TokenCounter };

/** Re-exported for callers that prefer the upstream-flavored name. */
export type AgentTokenCounter = TokenCounter;

// ─── Conversation model ─────────────────────────────────────────────────────

export type AgentConversationMessageKind =
  | 'system'
  | 'user'
  | 'agent'
  | 'tool'
  | 'turn'
  | 'runtime'
  | 'handoff';

/** One message in an agent conversation history. */
export interface AgentConversationMessage {
  readonly id: number;
  readonly kind: AgentConversationMessageKind;
  readonly text: string;
  readonly digest: string;
  /** Stage/turn fingerprint (stageId#revision#turnId); consecutive equal keys form one turn group. */
  readonly turnKey: string;
  readonly at: number;
  /** Tool messages: the read address carried by this message (e.g. `$STORY_RANGE:12-15`). */
  readonly readKey?: string;
}

/** Immutable conversation snapshot handed to / returned by the compactor. */
export interface AgentConversationSnapshot {
  readonly schemaVersion: 1;
  readonly nextId: number;
  readonly updatedAt: number;
  readonly messages: readonly AgentConversationMessage[];
}

/** V1 compaction mark (legacy; upgraded to V2 on the next successful compaction). */
export interface AgentConversationCompactionMarkV1 {
  readonly schemaVersion?: undefined;
  readonly compactedThroughId: number;
  readonly report: string;
  readonly at: number;
}

/** Metrics recorded with a V2 compaction mark. */
export interface AgentConversationCompactionMetricsV2 {
  readonly sourceFromId: number;
  readonly sourceThroughId: number;
  readonly beforeTokens: number;
  readonly afterTokens: number;
  readonly fixedPromptTokens: number;
  readonly reportTokens: number;
  readonly targetTokens: number;
  readonly triggerTokens: number;
  readonly droppedMessages: number;
  readonly droppedTurns: number;
  readonly degraded: boolean;
  readonly degradationReason?: string;
}

/** V2 compaction mark: non-destructive — dropping the carrying floor undoes compaction. */
export interface AgentConversationCompactionMarkV2 {
  readonly schemaVersion: 2;
  readonly compactedThroughId: number;
  readonly report: string;
  readonly summaryState: ContinuationHandoffLedgerV2;
  readonly at: number;
  readonly metrics: AgentConversationCompactionMetricsV2;
}

export type AgentConversationCompactionMark =
  | AgentConversationCompactionMarkV1
  | AgentConversationCompactionMarkV2;

// ─── Token counting ─────────────────────────────────────────────────────────

/**
 * Wraps a token counter with per-instance memoization and fallback:
 * a throwing/invalid counter degrades to the CJK/ASCII estimator instead of
 * failing compaction. Same text is counted once per created counter.
 */
export function createTokenCounter(primary?: TokenCounter): TokenCounter {
  const cache = new Map<string, number>();
  const counter: TokenCounter = async (text: string): Promise<number> => {
    const key = String(text ?? '');
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    let counted: number;
    if (primary) {
      try {
        const raw = await primary(key);
        counted = Number.isFinite(raw) && raw >= 0 ? Math.ceil(raw) : estimateTokensFallback(key);
      } catch {
        counted = estimateTokensFallback(key);
      }
    } else {
      counted = estimateTokensFallback(key);
    }
    cache.set(key, counted);
    return counted;
  };
  return counter;
}

/** Sums tokens over message texts with the given counter. */
export async function measureConversationTokens(
  messages: readonly AgentConversationMessage[],
  countTokens: TokenCounter = countTokensWithFallback,
): Promise<number> {
  let total = 0;
  for (const message of messages) {
    total += await countTokens(message.text);
  }
  return total;
}

/** Sums tokens over rendered `{role, content}` prompt messages. */
export async function measurePromptTokens(
  messages: ReadonlyArray<{ readonly role: string; readonly content: string }>,
  countTokens: TokenCounter = countTokensWithFallback,
): Promise<number> {
  let total = 0;
  for (const message of messages) {
    total += await countTokens(message.content);
  }
  return total;
}

/** Mid-turn overrun beyond this factor of the budget compacts immediately. */
export const HISTORY_EMERGENCY_FACTOR = 2;

/** Default history token budget (upstream `AGENT_HISTORY_TOKEN_BUDGET_DEFAULT`). */
export const DEFAULT_HISTORY_TOKEN_BUDGET = 120000;

export interface CompactionTiming {
  /** `compact` now; `defer` over budget but wait for the turn boundary; `skip` under budget/unlimited. */
  readonly action: 'compact' | 'defer' | 'skip';
  readonly totalTokens: number;
  readonly emergency: boolean;
}

export interface ResolveCompactionTimingInput {
  readonly messages: readonly AgentConversationMessage[];
  /** Budget ceiling; <= 0 means unlimited. */
  readonly budgetTokens: number;
  /** True when this run continues the same turn as the last announced one. */
  readonly continuingSameTurn?: boolean;
  /** Tokens spent outside the conversation (prompt skeleton, extracts, catalogs…). */
  readonly overheadTokens?: number;
  readonly countTokens?: TokenCounter;
}

/**
 * Decides compaction timing. Compaction reshapes the model's visible history,
 * so crossing the budget mid-turn only registers (`defer`); execution happens
 * at the turn boundary — unless the overrun is emergency-sized (>2× budget).
 */
export async function resolveCompactionTiming(input: ResolveCompactionTimingInput): Promise<CompactionTiming> {
  const overhead = Math.max(0, Math.floor(input.overheadTokens ?? 0));
  if (!Number.isFinite(input.budgetTokens) || input.budgetTokens <= 0) {
    return { action: 'skip', totalTokens: 0, emergency: false };
  }
  if (input.messages.length === 0) {
    return { action: 'skip', totalTokens: overhead, emergency: false };
  }
  const totalTokens = overhead + await measureConversationTokens(input.messages, input.countTokens);
  if (totalTokens <= input.budgetTokens) return { action: 'skip', totalTokens, emergency: false };
  if (!input.continuingSameTurn) return { action: 'compact', totalTokens, emergency: false };
  const emergency = totalTokens > input.budgetTokens * HISTORY_EMERGENCY_FACTOR;
  return { action: emergency ? 'compact' : 'defer', totalTokens, emergency };
}

// ─── Deterministic folded-trace report ──────────────────────────────────────

/** Per-instruction quote cap inside the folded report (upstream: 160 chars). */
export const HANDOFF_QUOTE_LIMIT = 160;

function quoteText(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= HANDOFF_QUOTE_LIMIT ? flat : `${flat.slice(0, HANDOFF_QUOTE_LIMIT)}…`;
}

/** Groups consecutive messages sharing one `turnKey` (order-preserving). */
export function groupMessagesByTurn(
  messages: readonly AgentConversationMessage[],
): AgentConversationMessage[][] {
  const groups: AgentConversationMessage[][] = [];
  for (const message of messages) {
    const tail = groups[groups.length - 1];
    if (tail && tail[0]?.turnKey === message.turnKey) {
      tail.push(message);
    } else {
      groups.push([message]);
    }
  }
  return groups;
}

/**
 * Folds dropped messages into a human-readable handoff report: per turn it
 * keeps the user instruction, action digests (`→`-joined), tool results and
 * runtime snapshots; previously generated handoff reports are inherited
 * verbatim at the front and every read address is listed for re-reading.
 * Older tool traces therefore survive as digests/addresses, not raw text.
 */
export function buildHandoffReport(messages: readonly AgentConversationMessage[]): string {
  if (messages.length === 0) return '';
  const inherited = messages
    .filter((message): boolean => message.kind === 'handoff')
    .map((message): string => message.text.trim())
    .filter((text): boolean => text.length > 0);
  const sections: string[] = [];
  for (const group of groupMessagesByTurn(messages.filter((m): boolean => m.kind !== 'handoff'))) {
    const lines: string[] = [];
    const announcements = group
      .filter((m): boolean => m.kind === 'turn')
      .map((m): string => quoteText(m.digest || m.text));
    const instructions = group
      .filter((m): boolean => m.kind === 'user')
      .map((m): string => quoteText(m.text));
    const actions = group
      .filter((m): boolean => m.kind === 'agent')
      .map((m): string => m.digest || '（未标注动作）');
    const results = group
      .filter((m): boolean => m.kind === 'tool')
      .map((m): string => m.digest)
      .filter((text): boolean => text.length > 0);
    const snapshots = group
      .filter((m): boolean => m.kind === 'runtime')
      .map((m): string => m.digest)
      .filter((text): boolean => text.length > 0);
    if (announcements.length) lines.push(`  轮次：${announcements.join('；')}`);
    if (instructions.length) lines.push(`  用户要求：${instructions.join('；')}`);
    if (actions.length) lines.push(`  我的动作：${actions.join(' → ')}`);
    if (results.length) lines.push(`  运行时结果：${results.join('；')}`);
    if (snapshots.length) lines.push(`  运行时快照：${snapshots.join('；')}`);
    if (lines.length === 0) continue;
    const label = group[0]?.turnKey || '未编号轮次';
    sections.push(`- ${label}\n${lines.join('\n')}`);
  }
  if (sections.length === 0 && inherited.length === 0) return '';
  const head = '以下是更早会话的浓缩记录（原始消息已因 token 预算被移出上下文）。这些是已经发生的过程，不要重复执行：';
  const readKeys = Array.from(new Set(
    messages
      .filter((m): boolean => m.kind === 'tool' && typeof m.readKey === 'string' && m.readKey.length > 0)
      .map((m): string => m.readKey ?? ''),
  ));
  const readsLine = readKeys.length
    ? `\n曾调阅过的资料地址（内容已移出上下文，需要时用 read 重新调阅）：${readKeys.join('、')}`
    : '';
  return [...inherited, `${head}\n${sections.join('\n')}${readsLine}`].join('\n\n');
}

/** Upstream-flavored alias for `buildHandoffReport`. */
export const buildAgentHandoffReport = buildHandoffReport;

// ─── Compaction ─────────────────────────────────────────────────────────────

export type HistoryCompactionStatus =
  | 'compacted'
  | 'compacted_above_target'
  | 'not_needed'
  | 'no_progress'
  | 'incompressible'
  | 'summary_failed';

export interface CompactAgentHistoryInput {
  readonly messages: readonly AgentConversationMessage[];
  /** Token trigger: compaction runs when fixed + message tokens exceed this. */
  readonly triggerTokens: number;
  /** Tokens of the fixed prompt skeleton outside `messages` (default 0). */
  readonly fixedPromptTokens?: number;
  /** Real token counter; defaults to the resilient CJK/ASCII estimator counter. */
  readonly countTokens?: TokenCounter;
  /** Previous compaction mark (V1 is upgraded, V2 seeds the ledger). */
  readonly activeMark?: AgentConversationCompactionMark | null;
  /** Previous V2 ledger; takes precedence over `activeMark.summaryState`. */
  readonly previousLedger?: ContinuationHandoffLedgerV2 | null;
  /** Optional AI semantic adapter forwarded to the handoff summarizer. */
  readonly semanticAdapter?: HandoffSemanticSummaryAdapter;
  /** Active-stage anchor turn key: that turn group is never dropped. */
  readonly preserveTurnKey?: string;
  /** Explicit handoff-report budget; defaults to the upstream 8%-of-trigger rule (clamped). */
  readonly maxHandoffTokens?: number;
  /** Explicit reserve held back from the trigger; defaults to 20% (capped at 24k). */
  readonly reserveTokens?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

export interface CompactAgentHistoryResult {
  readonly status: HistoryCompactionStatus;
  /** Compacted messages (system + handoff + preserved/recent turns, original order). */
  readonly messages: readonly AgentConversationMessage[];
  /** Convenience snapshot wrapping `messages`. */
  readonly snapshot: AgentConversationSnapshot;
  readonly mark: AgentConversationCompactionMarkV2 | null;
  readonly beforeTokens: number;
  readonly afterTokens: number;
  readonly targetTokens: number;
  readonly droppedMessages: number;
  readonly droppedTurns: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function makeAbortError(): Error {
  const error = new Error('history compaction aborted');
  error.name = 'AbortError';
  return error;
}

function toSnapshot(messages: readonly AgentConversationMessage[], updatedAt: number): AgentConversationSnapshot {
  const maxId = messages.reduce((max, m): number => Math.max(max, m.id), 0);
  return { schemaVersion: 1, nextId: maxId + 1, updatedAt, messages };
}

/**
 * Compacts a conversation history down to its token target.
 *
 * Whole oldest turn-groups are folded into one handoff message (structured
 * V2 ledger + rendered report) placed after the preserved system messages;
 * the pinned active-stage turn (`preserveTurnKey`) and all system messages
 * are never dropped, and at least the newest turn always survives verbatim.
 * Returns `not_needed` / `incompressible` / `no_progress` / `summary_failed`
 * with the input untouched (`messages` === input slice) when compaction
 * cannot or should not proceed. Caller cancellation (`signal.aborted`)
 * propagates as an `AbortError`.
 */
export async function compactAgentHistory(input: CompactAgentHistoryInput): Promise<CompactAgentHistoryResult> {
  const nowFn = input.now ?? Date.now;
  const unchanged = (
    status: HistoryCompactionStatus,
    beforeTokens: number,
    targetTokens: number,
  ): CompactAgentHistoryResult => {
    const snapshot = toSnapshot(input.messages, nowFn());
    return {
      status,
      messages: input.messages,
      snapshot,
      mark: null,
      beforeTokens,
      afterTokens: beforeTokens,
      targetTokens,
      droppedMessages: 0,
      droppedTurns: 0,
    };
  };
  if (input.signal?.aborted) throw makeAbortError();
  const trigger = Math.floor(input.triggerTokens);
  if (!Number.isFinite(trigger) || trigger <= 0) return unchanged('not_needed', 0, 0);
  // Upstream reserve: 20% of trigger clamped to [8k, 24k]. The 8k floor is
  // relaxed for small triggers so tiny budgets still get a proportional reserve.
  const reserve = input.reserveTokens !== undefined
    ? Math.max(0, Math.floor(input.reserveTokens))
    : Math.min(clamp(Math.floor(trigger * 0.2), Math.min(8000, Math.floor(trigger * 0.2)), 24000), Math.floor(trigger * 0.2));
  const targetTokens = trigger - reserve;
  const fixedPromptTokens = Math.max(0, Math.floor(input.fixedPromptTokens ?? 0));
  const countTokens: TokenCounter = input.countTokens ?? createTokenCounter();

  const measure = async (msgs: readonly AgentConversationMessage[]): Promise<number> =>
    fixedPromptTokens + (await measureConversationTokens(msgs, countTokens));

  const beforeTokens = await measure(input.messages);
  if (beforeTokens <= trigger) return unchanged('not_needed', beforeTokens, targetTokens);

  const systemMessages = input.messages.filter((m): boolean => m.kind === 'system');
  const inheritedHandoffs = input.messages.filter((m): boolean => m.kind === 'handoff');
  const bodyMessages = input.messages.filter((m): boolean => m.kind !== 'system' && m.kind !== 'handoff');
  const groups = groupMessagesByTurn(bodyMessages);
  if (groups.length < 2) return unchanged('incompressible', beforeTokens, targetTokens);

  // The pinned active-stage turn (if any) bounds how much may be dropped:
  // only whole groups strictly before it are droppable.
  let droppableLimit = groups.length - 1; // always keep at least the newest turn
  if (input.preserveTurnKey) {
    const pinnedIndex = groups.findIndex((g): boolean => g[0]?.turnKey === input.preserveTurnKey);
    if (pinnedIndex >= 0) droppableLimit = Math.min(droppableLimit, pinnedIndex);
  }
  if (droppableLimit < 1) return unchanged('incompressible', beforeTokens, targetTokens);

  // Upstream handoff budget: 8% of trigger clamped to [2k, 8k]; the 2k floor
  // is relaxed proportionally for small triggers (explicit override wins).
  const maxHandoffTokens = input.maxHandoffTokens !== undefined
    ? Math.max(0, Math.floor(input.maxHandoffTokens))
    : clamp(Math.floor(trigger * 0.08), Math.min(2000, Math.max(256, Math.floor(trigger * 0.08))), 8000);

  let droppedTurns = 1;
  while (droppedTurns < droppableLimit) {
    const candidate = [...systemMessages, ...groups.slice(droppedTurns).flat()];
    if ((await measure(candidate)) + maxHandoffTokens <= targetTokens) break;
    droppedTurns += 1;
  }
  const dropped = groups.slice(0, droppedTurns).flat();
  const compactedThroughId = dropped.reduce((max, m): number => Math.max(max, m.id), 0);
  if (compactedThroughId <= (input.activeMark?.compactedThroughId ?? 0)) {
    return unchanged('no_progress', beforeTokens, targetTokens);
  }

  // Previous ledger: explicit > V2 mark > V1 mark report seeded as continuity.
  let previous: ContinuationHandoffLedgerV2 | null = input.previousLedger ?? null;
  if (!previous && input.activeMark && 'summaryState' in input.activeMark && input.activeMark.summaryState) {
    previous = input.activeMark.summaryState;
  } else if (!previous && input.activeMark) {
    previous = {
      ...createEmptyHandoffLedgerV2(input.activeMark.at),
      continuityFacts: input.activeMark.report ? [input.activeMark.report] : [],
    };
  }
  if (!previous && inheritedHandoffs.length > 0) {
    previous = {
      ...createEmptyHandoffLedgerV2(),
      continuityFacts: inheritedHandoffs.map((m): string => m.text.trim()).filter((t): boolean => t.length > 0),
    };
  }

  let summary: Awaited<ReturnType<typeof summarizeAgentHandoff>>;
  try {
    if (input.signal?.aborted) throw makeAbortError();
    summary = await summarizeAgentHandoff({
      previous,
      messages: [...inheritedHandoffs, ...dropped],
      maxTokens: maxHandoffTokens,
      countTokens,
      ...(input.semanticAdapter ? { semanticAdapter: input.semanticAdapter } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      now: nowFn,
    });
  } catch (error) {
    if (input.signal?.aborted) throw makeAbortError();
    void error;
    return unchanged('summary_failed', beforeTokens, targetTokens);
  }

  const at = nowFn();
  const handoff: AgentConversationMessage = {
    id: compactedThroughId,
    kind: 'handoff',
    text: summary.report,
    digest: `交接报告（浓缩 ${droppedTurns} 个轮次）`,
    turnKey: '',
    at,
  };
  // Rebuild in original order: system messages first (verbatim), then the
  // new handoff, then every surviving message (pinned anchor + recent turns).
  const droppedIds = new Set(dropped.map((m): number => m.id));
  const rebuilt: AgentConversationMessage[] = [];
  let insertedHandoff = false;
  for (const message of input.messages) {
    if (message.kind === 'handoff') continue; // superseded by the new handoff
    if (droppedIds.has(message.id)) continue;
    rebuilt.push(message);
    if (!insertedHandoff && message.kind === 'system') {
      const isLastSystem = !input.messages.some(
        (other): boolean => other.kind === 'system' && other.id > message.id && !droppedIds.has(other.id),
      );
      if (isLastSystem) {
        rebuilt.push(handoff);
        insertedHandoff = true;
      }
    }
  }
  if (!insertedHandoff) rebuilt.unshift(handoff);

  const afterTokens = await measure(rebuilt);
  if (afterTokens >= beforeTokens) return unchanged('no_progress', beforeTokens, targetTokens);

  const mark: AgentConversationCompactionMarkV2 = {
    schemaVersion: 2,
    compactedThroughId,
    report: summary.report,
    summaryState: summary.state,
    at,
    metrics: {
      sourceFromId: dropped[0]?.id ?? 0,
      sourceThroughId: compactedThroughId,
      beforeTokens,
      afterTokens,
      fixedPromptTokens,
      reportTokens: summary.reportTokens,
      targetTokens,
      triggerTokens: trigger,
      droppedMessages: dropped.length,
      droppedTurns,
      degraded: summary.degraded,
      ...(summary.degradationReason ? { degradationReason: summary.degradationReason } : {}),
    },
  };
  return {
    status: afterTokens <= targetTokens ? 'compacted' : 'compacted_above_target',
    messages: rebuilt,
    snapshot: toSnapshot(rebuilt, at),
    mark,
    beforeTokens,
    afterTokens,
    targetTokens,
    droppedMessages: dropped.length,
    droppedTurns,
  };
}

/** Upstream-flavored alias for `compactAgentHistory`. */
export const planAgentHistoryCompaction = compactAgentHistory;
