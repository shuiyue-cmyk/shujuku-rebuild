/**
 * domain/continuation/agent/run-cache-and-drift.ts — Iteration-level run
 * ledger recovery cache + prompt prefix-drift detector (#18), ported from
 * upstream `d681465c` `agent/agent-run-cache.ts` and
 * `agent/agent-prompt-drift.ts` into instance-based strict vnext DI
 * (no module-level mutable singletons).
 *
 * Run cache: the main loop saves its ledger (delegations used, per-agent
 * counts, outcomes, last completed iteration + checkpoint) at every
 * iteration boundary, keyed by `(chatId, sessionId)`. After an interruption
 * the next send resumes from the last completed iteration instead of
 * re-running from scratch. Validation is strict: a task/cursor mismatch
 * evicts the entry — stale evidence must never pollute a new turn.
 * Persistence is in-memory by default; an optional string-payload adapter
 * (host chat storage, IndexedDB, …) can be injected for reload survival.
 * `localStorage` is deliberately never used (quota/bloat).
 *
 * Drift detector: consecutive outbound message sequences should share a
 * byte-stable prefix (static skeleton + append-only history). The detector
 * hashes the system block and the cached prefix blocks, locates the first
 * divergence (message index + char offset), and flags head-drift and
 * zero-cache-hit anomalies as structured diagnostics.
 */

import { NOOP_LOGGER, SYSTEM_CLOCK, type Clock, type Logger } from '../../../core/contracts';

/* ── Run cache ───────────────────────────────────────────────────────────── */

/** Serializable delegation outcome record kept in the run ledger. */
export interface ContinuationDelegationOutcome {
  readonly agentId?: string;
  readonly status?: string;
  readonly summary?: string;
  readonly iteration?: number;
  readonly [key: string]: unknown;
}

/** Serializable run-ledger snapshot (plain objects, snapshot-copy friendly). */
export interface ContinuationRunLedgerSnapshot {
  readonly delegationsUsed: number;
  readonly perAgent: Readonly<Record<string, number>>;
  readonly outcomes: readonly ContinuationDelegationOutcome[];
}

export const CONTINUATION_FINAL_REVIEW_STATUSES = ['not_started', 'reviewing', 'feedback_ready', 'consumed'] as const;
export type ContinuationFinalReviewStatus = (typeof CONTINUATION_FINAL_REVIEW_STATUSES)[number];

export interface ContinuationFinalReviewResumeState {
  readonly status: ContinuationFinalReviewStatus;
  /** Stable fingerprint of the candidate under review; never reused across changed candidates. */
  readonly candidateFingerprint: string;
  /** Candidate digest for resume diagnostics; never the full prompt text. */
  readonly candidateSummary: string;
  /** Final-review conclusion / failure diagnostic already fed back to the main agent. */
  readonly feedback: string;
}

/** Stored resume state for one `(chatId, sessionId)` run. */
export interface ContinuationRunResumeState {
  readonly chatId: string;
  readonly sessionId: string;
  readonly taskId: string;
  /** Outline cursor fingerprint at save time (`stageId#revision#turnId` style). */
  readonly cursorKey: string;
  /** Iteration to execute next on resume (1-based). */
  readonly nextIteration: number;
  /** Last fully completed iteration (0 = none completed yet). */
  readonly lastCompletedIteration: number;
  /** Serializable checkpoint payload (caller-defined; must survive JSON). */
  readonly checkpoint: unknown;
  readonly ledger: ContinuationRunLedgerSnapshot;
  readonly finalReview: ContinuationFinalReviewResumeState;
  readonly savedAt: number;
}

/** Input accepted by `ContinuationRunCache.save`. */
export interface SaveContinuationRunStateInput {
  readonly chatId: string;
  readonly sessionId: string;
  readonly taskId?: string;
  readonly cursorKey: string;
  readonly nextIteration?: number;
  readonly lastCompletedIteration?: number;
  readonly checkpoint?: unknown;
  readonly ledger?: ContinuationRunLedgerSnapshot;
  readonly finalReview?: Partial<ContinuationFinalReviewResumeState>;
}

/**
 * Canonical run-cache cursor key: `<sessionId>#<stageIndex>#<turnIndex>`.
 * The second segment is the TURN index within the stage (CT-22) — the buggy
 * form repeated `stageIndex` twice, so a resumed run at a different turn
 * could never hit its cache entry.
 */
export function buildContinuationRunCursorKey(sessionId: string, stageIndex: number, turnIndex: number): string {
  return `${sessionId}#${Math.floor(stageIndex)}#${Math.floor(turnIndex)}`;
}

/** Alias matching the upstream naming. */
export const buildCursorKey = buildContinuationRunCursorKey;

/** Optional validation expected at load time; any mismatch evicts + returns null. */
export interface ContinuationRunCacheValidation {
  readonly taskId?: string;
  readonly cursorKey?: string;
}

/**
 * Optional durable persistence for run-cache payloads (JSON strings).
 * Implement with host chat storage or IndexedDB; never `localStorage`.
 */
export interface ContinuationRunCachePersistence {
  load(chatId: string, sessionId: string): Promise<string | null>;
  save(chatId: string, sessionId: string, payload: string): Promise<void>;
  clear(chatId: string, sessionId: string): Promise<void>;
}

export interface ContinuationRunCacheOptions {
  readonly persistence?: ContinuationRunCachePersistence;
  readonly clock?: Clock;
  readonly logger?: Logger;
  /** Max retained runs (oldest evicted first). Default 32. */
  readonly maxEntries?: number;
}

const DEFAULT_RUN_CACHE_MAX_ENTRIES = 32;

function cacheKey(chatId: string, sessionId: string): string {
  return JSON.stringify([chatId, sessionId]);
}

function cloneSerializable<T>(value: T): T {
  if (value === undefined || value === null) return value;
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

function sanitizeCount(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function cloneFinalReviewState(value: Partial<ContinuationFinalReviewResumeState> | undefined): ContinuationFinalReviewResumeState {
  const status: unknown = value?.status;
  const validStatus: boolean = (CONTINUATION_FINAL_REVIEW_STATUSES as readonly string[]).includes(
    typeof status === 'string' ? status : '',
  );
  return {
    status: validStatus ? (status as ContinuationFinalReviewStatus) : 'not_started',
    candidateFingerprint: typeof value?.candidateFingerprint === 'string' ? value.candidateFingerprint : '',
    candidateSummary: typeof value?.candidateSummary === 'string' ? value.candidateSummary : '',
    feedback: typeof value?.feedback === 'string' ? value.feedback : '',
  };
}

function cloneLedger(ledger: ContinuationRunLedgerSnapshot | undefined): ContinuationRunLedgerSnapshot {
  const perAgent: Record<string, number> = {};
  for (const [agent, count] of Object.entries(ledger?.perAgent ?? {})) {
    if (typeof count === 'number' && Number.isFinite(count)) perAgent[agent] = Math.floor(count);
  }
  const outcomes: readonly ContinuationDelegationOutcome[] = (ledger?.outcomes ?? []).map(
    (outcome: ContinuationDelegationOutcome): ContinuationDelegationOutcome =>
      cloneSerializable(outcome) as ContinuationDelegationOutcome,
  );
  return {
    delegationsUsed: sanitizeCount(ledger?.delegationsUsed, outcomes.length),
    perAgent,
    outcomes,
  };
}

function cloneRunState(state: ContinuationRunResumeState): ContinuationRunResumeState {
  return {
    chatId: state.chatId,
    sessionId: state.sessionId,
    taskId: state.taskId,
    cursorKey: state.cursorKey,
    nextIteration: state.nextIteration,
    lastCompletedIteration: state.lastCompletedIteration,
    checkpoint: cloneSerializable(state.checkpoint),
    ledger: cloneLedger(state.ledger),
    finalReview: cloneFinalReviewState(state.finalReview),
    savedAt: state.savedAt,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Serializes a resume state for a persistence adapter. */
export function serializeContinuationRunState(state: ContinuationRunResumeState): string {
  return JSON.stringify(cloneRunState(state));
}

/** Parses + sanitizes a persisted payload; null when malformed or mismatched. */
export function deserializeContinuationRunState(
  payload: string,
  expectedChatId: string,
  expectedSessionId: string,
): ContinuationRunResumeState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed['chatId'] !== expectedChatId || parsed['sessionId'] !== expectedSessionId) return null;
  if (typeof parsed['cursorKey'] !== 'string') return null;
  const nextIteration: number = sanitizeCount(parsed['nextIteration'], 1);
  const lastCompleted: number = sanitizeCount(
    parsed['lastCompletedIteration'],
    Math.max(0, nextIteration - 1),
  );
  const rawLedger: unknown = parsed['ledger'];
  const ledgerRecord: Record<string, unknown> = isRecord(rawLedger) ? rawLedger : {};
  const ledger: ContinuationRunLedgerSnapshot = {
    delegationsUsed: sanitizeCount(ledgerRecord['delegationsUsed'], 0),
    perAgent: isRecord(ledgerRecord['perAgent'])
      ? Object.fromEntries(
          Object.entries(ledgerRecord['perAgent']).filter(
            (entry: [string, unknown]): boolean => typeof entry[1] === 'number',
          ) as Array<[string, number]>,
        )
      : {},
    outcomes: Array.isArray(ledgerRecord['outcomes'])
      ? (ledgerRecord['outcomes'] as unknown[]).filter(isRecord).map(
          (outcome: Record<string, unknown>): ContinuationDelegationOutcome => outcome as ContinuationDelegationOutcome,
        )
      : [],
  };
  const rawFinal: unknown = parsed['finalReview'];
  return {
    chatId: expectedChatId,
    sessionId: expectedSessionId,
    taskId: typeof parsed['taskId'] === 'string' ? parsed['taskId'] : '',
    cursorKey: parsed['cursorKey'],
    nextIteration: Math.max(1, nextIteration),
    lastCompletedIteration: lastCompleted,
    checkpoint: cloneSerializable(parsed['checkpoint']),
    ledger: cloneLedger(ledger),
    finalReview: cloneFinalReviewState(isRecord(rawFinal) ? (rawFinal as Partial<ContinuationFinalReviewResumeState>) : undefined),
    savedAt: sanitizeCount(parsed['savedAt'], 0),
  };
}

/**
 * In-memory `ContinuationRunCachePersistence` backed by a closure-scoped Map.
 * Suitable as the durable layer for tests and short-lived hosts; pair with a
 * real host/IDB adapter when reload survival is required.
 */
export function createInMemoryRunCachePersistence(): ContinuationRunCachePersistence {
  const store: Map<string, string> = new Map<string, string>();
  return {
    load: (chatId: string, sessionId: string): Promise<string | null> => Promise.resolve(store.get(cacheKey(chatId, sessionId)) ?? null),
    save: (chatId: string, sessionId: string, payload: string): Promise<void> => {
      store.set(cacheKey(chatId, sessionId), payload);
      return Promise.resolve();
    },
    clear: (chatId: string, sessionId: string): Promise<void> => {
      store.delete(cacheKey(chatId, sessionId));
      return Promise.resolve();
    },
  };
}

/**
 * Iteration-level run-ledger recovery cache, keyed by `(chatId, sessionId)`.
 * One instance per host wiring (no global singleton). Same-chat runs are
 * lease-guarded upstream, so only the latest state per key is retained.
 */
export class ContinuationRunCache {
  private readonly states: Map<string, ContinuationRunResumeState> = new Map<string, ContinuationRunResumeState>();
  private readonly persistence: ContinuationRunCachePersistence | undefined;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly maxEntries: number;

  constructor(options: ContinuationRunCacheOptions = {}) {
    this.persistence = options.persistence;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.logger = options.logger ?? NOOP_LOGGER;
    const requested: number = options.maxEntries ?? DEFAULT_RUN_CACHE_MAX_ENTRIES;
    this.maxEntries = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : DEFAULT_RUN_CACHE_MAX_ENTRIES;
  }

  /** Number of runs currently held in memory. */
  get size(): number {
    return this.states.size;
  }

  /** True when a run is cached in memory for `(chatId, sessionId)`. */
  has(chatId: string, sessionId: string): boolean {
    return this.states.has(cacheKey(chatId.trim(), sessionId.trim()));
  }

  private matchesValidation(state: ContinuationRunResumeState, validation?: ContinuationRunCacheValidation): boolean {
    if (validation?.taskId !== undefined && state.taskId !== validation.taskId) return false;
    if (validation?.cursorKey !== undefined && state.cursorKey !== validation.cursorKey) return false;
    return true;
  }

  private evictOverflow(): void {
    while (this.states.size > this.maxEntries) {
      const oldest: string | undefined = this.states.keys().next().value;
      if (oldest === undefined) break;
      this.states.delete(oldest);
    }
  }

  /**
   * Saves a deep-cloned resume state in memory and (when configured) to the
   * persistence adapter. `nextIteration` derives from
   * `lastCompletedIteration + 1` when not given explicitly. Persistence
   * failures are logged, never thrown — the in-memory copy stays usable.
   */
  async save(input: SaveContinuationRunStateInput): Promise<ContinuationRunResumeState> {
    const chatId: string = String(input.chatId ?? '').trim();
    const sessionId: string = String(input.sessionId ?? '').trim();
    if (!chatId) throw new Error('ContinuationRunCache.save: chatId is required');
    if (!sessionId) throw new Error('ContinuationRunCache.save: sessionId is required');
    const lastCompleted: number = input.lastCompletedIteration !== undefined
      ? sanitizeCount(input.lastCompletedIteration, 0)
      : input.nextIteration !== undefined
        ? Math.max(0, sanitizeCount(input.nextIteration, 1) - 1)
        : 0;
    const nextIteration: number = input.nextIteration !== undefined
      ? Math.max(1, sanitizeCount(input.nextIteration, 1))
      : lastCompleted + 1;
    const stored: ContinuationRunResumeState = {
      chatId,
      sessionId,
      taskId: typeof input.taskId === 'string' ? input.taskId : '',
      cursorKey: typeof input.cursorKey === 'string' ? input.cursorKey : '',
      nextIteration,
      lastCompletedIteration: lastCompleted,
      checkpoint: cloneSerializable(input.checkpoint),
      ledger: cloneLedger(input.ledger),
      finalReview: cloneFinalReviewState(input.finalReview),
      savedAt: this.clock.now(),
    };
    const key: string = cacheKey(chatId, sessionId);
    this.states.delete(key); // Refresh insertion order for LRU-style eviction.
    this.states.set(key, stored);
    this.evictOverflow();
    if (this.persistence) {
      try {
        await this.persistence.save(chatId, sessionId, serializeContinuationRunState(stored));
      } catch (error) {
        this.logger.warn(
          `ContinuationRunCache: persistence save failed for (${chatId}, ${sessionId}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return cloneRunState(stored);
  }

  /**
   * Synchronous in-memory load. Task/cursor mismatch evicts the entry and
   * returns null — stale evidence is pollution, not an asset.
   */
  load(chatId: string, sessionId: string, validation?: ContinuationRunCacheValidation): ContinuationRunResumeState | null {
    const key: string = cacheKey(chatId.trim(), sessionId.trim());
    const cached: ContinuationRunResumeState | undefined = this.states.get(key);
    if (!cached) return null;
    if (!this.matchesValidation(cached, validation)) {
      this.states.delete(key);
      return null;
    }
    return cloneRunState(cached);
  }

  /**
   * Load with persistence fallback: memory first, then the adapter (which
   * hydrates memory). Malformed/mismatched payloads are evicted everywhere.
   */
  async restore(
    chatId: string,
    sessionId: string,
    validation?: ContinuationRunCacheValidation,
  ): Promise<ContinuationRunResumeState | null> {
    const inMemory: ContinuationRunResumeState | null = this.load(chatId, sessionId, validation);
    if (inMemory) return inMemory;
    if (!this.persistence) return null;
    const trimmedChat: string = chatId.trim();
    const trimmedSession: string = sessionId.trim();
    let payload: string | null = null;
    try {
      payload = await this.persistence.load(trimmedChat, trimmedSession);
    } catch (error) {
      this.logger.warn(
        `ContinuationRunCache: persistence load failed for (${trimmedChat}, ${trimmedSession}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
    if (!payload) return null;
    const restored: ContinuationRunResumeState | null = deserializeContinuationRunState(payload, trimmedChat, trimmedSession);
    if (!restored || !this.matchesValidation(restored, validation)) {
      await this.clear(trimmedChat, trimmedSession).catch((): void => undefined);
      return null;
    }
    const key: string = cacheKey(trimmedChat, trimmedSession);
    this.states.delete(key);
    this.states.set(key, restored);
    this.evictOverflow();
    return cloneRunState(restored);
  }

  /** Clears one run (memory + persistence). Call on successful finalize / explicit block. */
  async clear(chatId: string, sessionId: string): Promise<void> {
    const trimmedChat: string = chatId.trim();
    const trimmedSession: string = sessionId.trim();
    this.states.delete(cacheKey(trimmedChat, trimmedSession));
    if (this.persistence) {
      try {
        await this.persistence.clear(trimmedChat, trimmedSession);
      } catch (error) {
        this.logger.warn(
          `ContinuationRunCache: persistence clear failed for (${trimmedChat}, ${trimmedSession}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  /** Clears every cached run (memory, plus each persisted key best-effort). */
  async clearAll(): Promise<void> {
    const keys: Array<{ chatId: string; sessionId: string }> = [...this.states.values()].map(
      (state: ContinuationRunResumeState): { chatId: string; sessionId: string } => ({ chatId: state.chatId, sessionId: state.sessionId }),
    );
    this.states.clear();
    if (this.persistence) {
      for (const key of keys) {
        try {
          await this.persistence.clear(key.chatId, key.sessionId);
        } catch (error) {
          this.logger.warn(
            `ContinuationRunCache: persistence clear failed for (${key.chatId}, ${key.sessionId}): ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
  }
}

/** Factory mirroring the class constructor, for DI wiring convenience. */
export function createContinuationRunCache(options: ContinuationRunCacheOptions = {}): ContinuationRunCache {
  return new ContinuationRunCache(options);
}

/* ── Prompt prefix-drift detector ────────────────────────────────────────── */

/** One outbound prompt message; `cachePrefix` marks blocks intended cache-stable. */
export interface ContinuationPromptMessage {
  readonly role: string;
  readonly content: string;
  readonly cachePrefix?: boolean;
}

/** Structured prefix-drift report for one observed turn. */
export interface ContinuationPromptDriftReport {
  /** True on the first observation for a scope (nothing to compare against). */
  readonly baseline: boolean;
  readonly messageCount: number;
  readonly systemRoleCount: number;
  /** FNV-1a hash of the system messages (joined, in order). */
  readonly systemHash: string;
  /** FNV-1a hash of the cached prefix blocks (leading `cachePrefix` messages, else system block). */
  readonly prefixHash: string;
  /** True when the sequence is byte-identical to the previous one (protocol retry). */
  readonly identical?: boolean;
  /** Messages identical from the start. */
  readonly sharedMessages?: number;
  /** Chars in fully shared messages + the shared char prefix of the diverging message. */
  readonly sharedChars?: number;
  /** Index (0-based) of the first diverging message; undefined for pure tail appends. */
  readonly divergedMessageIndex?: number;
  /** Char offset of the first difference inside the diverging message. */
  readonly divergedCharOffset?: number;
  readonly previousRole?: string;
  readonly currentRole?: string;
  readonly previousExcerpt?: string;
  readonly currentExcerpt?: string;
  /** Messages appended after the shared prefix ran out. */
  readonly appendedMessages?: number;
  /** Divergence landed in the head (index <= threshold): the cache prefix is broken. */
  readonly headDrift: boolean;
  /** System-block hash changed between observations. */
  readonly systemDrift: boolean;
  /** Zero reported cache hits despite a substantial shared prefix. */
  readonly zeroCacheHitAnomaly: boolean;
  readonly diagnostics: readonly string[];
}

export interface ContinuationPromptDriftCompareOptions {
  readonly excerptRadius?: number;
  /** Divergence at or before this message index counts as head drift. Default 1. */
  readonly headMessageThreshold?: number;
  /** Reported cache-hit chars for this turn (provider-reported; 0 = none). */
  readonly cacheHitChars?: number;
  /** Minimum shared chars before a zero-hit report is anomalous. Default 200. */
  readonly zeroCacheHitMinSharedChars?: number;
}

export interface ContinuationPromptDriftDetectorOptions extends ContinuationPromptDriftCompareOptions {
  readonly logger?: Logger;
}

const DEFAULT_DRIFT_EXCERPT_RADIUS = 60;
const DEFAULT_HEAD_MESSAGE_THRESHOLD = 1;
const DEFAULT_ZERO_CACHE_HIT_MIN_SHARED_CHARS = 200;

/** FNV-1a 32-bit hash as 8-char hex. Deterministic; for drift comparison, not security. */
export function hashPromptText(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Hash over role+content of every message, in order. */
export function hashPromptMessages(messages: readonly ContinuationPromptMessage[]): string {
  const joined: string = messages.map((message: ContinuationPromptMessage): string => `${message.role}\u0000${message.content}`).join('\u0001');
  return hashPromptText(joined);
}

/** Hash over the system-role messages only, in order. */
export function hashSystemPromptMessages(messages: readonly ContinuationPromptMessage[]): string {
  const joined: string = messages
    .filter((message: ContinuationPromptMessage): boolean => message.role === 'system')
    .map((message: ContinuationPromptMessage): string => message.content)
    .join('\u0001');
  return hashPromptText(joined);
}

/**
 * Hash over the cached prefix blocks: the leading run of messages flagged
 * `cachePrefix`. When nothing is flagged, the system block is the prefix
 * (the upstream layout this detector was built for).
 */
export function hashCachedPrefixBlocks(messages: readonly ContinuationPromptMessage[]): string {
  const prefix: ContinuationPromptMessage[] = [];
  for (const message of messages) {
    if (message.cachePrefix !== true) break;
    prefix.push(message);
  }
  const blocks: readonly ContinuationPromptMessage[] = prefix.length > 0
    ? prefix
    : messages.filter((message: ContinuationPromptMessage): boolean => message.role === 'system');
  return hashPromptMessages(blocks);
}

function excerptAround(content: string, offset: number, radius: number): string {
  const start: number = Math.max(0, offset - radius);
  const end: number = Math.min(content.length, offset + radius);
  const head: string = start > 0 ? '…' : '';
  const tail: string = end < content.length ? '…' : '';
  return `${head}${content.slice(start, end)}${tail}`;
}

/**
 * Compares two consecutive outbound sequences and locates the first
 * divergence. Healthy traffic diverges only in the tail (per-turn runtime
 * data); divergence in the head messages, a changed system hash, or zero
 * reported cache hits over a long shared prefix are flagged in
 * `diagnostics`.
 */
export function compareContinuationPromptMessages(
  previous: readonly ContinuationPromptMessage[] | null,
  current: readonly ContinuationPromptMessage[],
  options: ContinuationPromptDriftCompareOptions = {},
): ContinuationPromptDriftReport {
  const excerptRadius: number = options.excerptRadius !== undefined && options.excerptRadius > 0
    ? Math.floor(options.excerptRadius)
    : DEFAULT_DRIFT_EXCERPT_RADIUS;
  const headThreshold: number = options.headMessageThreshold !== undefined && options.headMessageThreshold >= 0
    ? Math.floor(options.headMessageThreshold)
    : DEFAULT_HEAD_MESSAGE_THRESHOLD;
  const zeroHitMinShared: number = options.zeroCacheHitMinSharedChars !== undefined && options.zeroCacheHitMinSharedChars > 0
    ? Math.floor(options.zeroCacheHitMinSharedChars)
    : DEFAULT_ZERO_CACHE_HIT_MIN_SHARED_CHARS;

  const systemRoleCount: number = current.filter((message: ContinuationPromptMessage): boolean => message.role === 'system').length;
  const systemHash: string = hashSystemPromptMessages(current);
  const prefixHash: string = hashCachedPrefixBlocks(current);

  if (!previous) {
    return {
      baseline: true,
      messageCount: current.length,
      systemRoleCount,
      systemHash,
      prefixHash,
      headDrift: false,
      systemDrift: false,
      zeroCacheHitAnomaly: false,
      diagnostics: Object.freeze(['baseline established: no previous sequence to compare']),
    };
  }

  const previousSystemHash: string = hashSystemPromptMessages(previous);
  const systemDrift: boolean = previousSystemHash !== systemHash;

  let sharedMessages = 0;
  let sharedChars = 0;
  const sharedLimit: number = Math.min(previous.length, current.length);
  while (
    sharedMessages < sharedLimit
    && previous[sharedMessages]!.role === current[sharedMessages]!.role
    && previous[sharedMessages]!.content === current[sharedMessages]!.content
  ) {
    sharedChars += current[sharedMessages]!.content.length;
    sharedMessages += 1;
  }

  const diagnostics: string[] = [];
  if (systemDrift) diagnostics.push('system prompt hash changed between turns (system-prefix drift)');

  let report: ContinuationPromptDriftReport;
  if (sharedMessages === previous.length && sharedMessages === current.length) {
    report = {
      baseline: false,
      messageCount: current.length,
      systemRoleCount,
      systemHash,
      prefixHash,
      identical: true,
      sharedMessages,
      sharedChars,
      headDrift: false,
      systemDrift,
      zeroCacheHitAnomaly: false,
      diagnostics,
    };
    diagnostics.push('sequence identical to previous (retry)');
  } else if (sharedMessages === previous.length) {
    report = {
      baseline: false,
      messageCount: current.length,
      systemRoleCount,
      systemHash,
      prefixHash,
      sharedMessages,
      sharedChars,
      appendedMessages: current.length - sharedMessages,
      headDrift: false,
      systemDrift,
      zeroCacheHitAnomaly: false,
      diagnostics,
    };
    diagnostics.push('shared prefix fully preserved; tail append only');
  } else if (sharedMessages === current.length) {
    const headDrift: boolean = sharedMessages <= headThreshold;
    report = {
      baseline: false,
      messageCount: current.length,
      systemRoleCount,
      systemHash,
      prefixHash,
      sharedMessages,
      sharedChars,
      divergedMessageIndex: sharedMessages,
      previousRole: previous[sharedMessages]!.role,
      headDrift,
      systemDrift,
      zeroCacheHitAnomaly: false,
      diagnostics,
    };
    diagnostics.push(headDrift
      ? `head drift at message ${sharedMessages}: current sequence is a truncated prefix of the previous one`
      : `current sequence is a truncated prefix of the previous one at message ${sharedMessages}`);
  } else {
    const previousMessage: ContinuationPromptMessage = previous[sharedMessages]!;
    const currentMessage: ContinuationPromptMessage = current[sharedMessages]!;
    const headDrift: boolean = sharedMessages <= headThreshold;
    if (previousMessage.role !== currentMessage.role) {
      report = {
        baseline: false,
        messageCount: current.length,
        systemRoleCount,
        systemHash,
        prefixHash,
        sharedMessages,
        sharedChars,
        divergedMessageIndex: sharedMessages,
        previousRole: previousMessage.role,
        currentRole: currentMessage.role,
        previousExcerpt: excerptAround(previousMessage.content, 0, excerptRadius),
        currentExcerpt: excerptAround(currentMessage.content, 0, excerptRadius),
        headDrift,
        systemDrift,
        zeroCacheHitAnomaly: false,
        diagnostics,
      };
      diagnostics.push(
        headDrift
          ? `head drift at message ${sharedMessages}: role changed (${previousMessage.role} -> ${currentMessage.role}) inside the cached prefix`
          : `role changed at message ${sharedMessages} (${previousMessage.role} -> ${currentMessage.role})`,
      );
    } else {
      let offset = 0;
      const charLimit: number = Math.min(previousMessage.content.length, currentMessage.content.length);
      while (offset < charLimit && previousMessage.content[offset] === currentMessage.content[offset]) {
        offset += 1;
      }
      report = {
        baseline: false,
        messageCount: current.length,
        systemRoleCount,
        systemHash,
        prefixHash,
        sharedMessages,
        sharedChars: sharedChars + offset,
        divergedMessageIndex: sharedMessages,
        divergedCharOffset: offset,
        previousRole: previousMessage.role,
        currentRole: currentMessage.role,
        previousExcerpt: excerptAround(previousMessage.content, offset, excerptRadius),
        currentExcerpt: excerptAround(currentMessage.content, offset, excerptRadius),
        headDrift,
        systemDrift,
        zeroCacheHitAnomaly: false,
        diagnostics,
      };
      diagnostics.push(
        headDrift
          ? `head drift at message ${sharedMessages} char ${offset}: cached prefix breaks early`
          : `first divergence at message ${sharedMessages} char ${offset} (tail runtime data)`,
      );
    }
  }

  const effectiveSharedChars: number = report.sharedChars ?? 0;
  const zeroCacheHitAnomaly: boolean =
    options.cacheHitChars === 0
    && report.identical !== true
    && effectiveSharedChars >= zeroHitMinShared;
  if (zeroCacheHitAnomaly) {
    diagnostics.push(
      `zero cache hit anomaly: provider reported 0 cache-hit chars while ${effectiveSharedChars} chars of prefix were shared`,
    );
    report = { ...report, zeroCacheHitAnomaly, diagnostics: Object.freeze(diagnostics.slice()) };
  } else {
    report = { ...report, diagnostics: Object.freeze(diagnostics.slice()) };
  }
  return report;
}

/** Renders a drift report as one human-readable diagnostic line (upstream format). */
export function formatContinuationPromptDriftReport(report: ContinuationPromptDriftReport): string {
  const head: string = `消息 ${report.messageCount} 条，system ${report.systemRoleCount} 条`;
  const anomalyNote: string = report.zeroCacheHitAnomaly ? '；零缓存命中异常（共享前缀很长但命中为 0）' : '';
  if (report.baseline) return `基线建立：${head}${anomalyNote}`;
  if (report.identical) return `与上次完全一致（重试）：${head}${anomalyNote}`;
  if (report.appendedMessages !== undefined) {
    return `前缀完整保留：${head}；共享 ${report.sharedMessages ?? 0} 条 / ${report.sharedChars ?? 0} 字符，尾部新增 ${report.appendedMessages} 条${anomalyNote}`;
  }
  const location: string = `首个分歧在第 ${report.divergedMessageIndex ?? '-'} 条`
    + (report.divergedCharOffset !== undefined
      ? `第 ${report.divergedCharOffset} 字符`
      : `（role: ${report.previousRole ?? '无'} → ${report.currentRole ?? '无'}）`);
  const excerpts: string = report.previousExcerpt !== undefined || report.currentExcerpt !== undefined
    ? `；上次「${report.previousExcerpt ?? ''}」本次「${report.currentExcerpt ?? ''}」`
    : '';
  const headNote: string = report.headDrift ? '；头部漂移（缓存前缀断裂）' : '';
  return `前缀分歧：${head}；共享 ${report.sharedMessages ?? 0} 条 / ${report.sharedChars ?? 0} 字符；${location}${excerpts}${headNote}${anomalyNote}`;
}

/**
 * Stateful per-scope drift tracker (instance-owned memory; one detector per
 * host wiring). `observe` returns the structured report; `track` returns the
 * formatted one-liner (upstream `trackAgentPromptDrift` parity).
 */
export class ContinuationPromptDriftDetector {
  private readonly lastByScope: Map<string, ContinuationPromptMessage[]> = new Map<string, ContinuationPromptMessage[]>();
  private readonly defaults: ContinuationPromptDriftCompareOptions;
  private readonly logger: Logger | undefined;

  constructor(options: ContinuationPromptDriftDetectorOptions = {}) {
    this.defaults = {
      ...(options.excerptRadius !== undefined ? { excerptRadius: options.excerptRadius } : {}),
      ...(options.headMessageThreshold !== undefined ? { headMessageThreshold: options.headMessageThreshold } : {}),
      ...(options.cacheHitChars !== undefined ? { cacheHitChars: options.cacheHitChars } : {}),
      ...(options.zeroCacheHitMinSharedChars !== undefined
        ? { zeroCacheHitMinSharedChars: options.zeroCacheHitMinSharedChars }
        : {}),
    };
    this.logger = options.logger;
  }

  /** Records + compares one scope's outbound sequence; returns the structured report. */
  observe(
    scope: string,
    messages: readonly ContinuationPromptMessage[],
    options: ContinuationPromptDriftCompareOptions = {},
  ): ContinuationPromptDriftReport {
    const key: string = String(scope ?? '').trim() || 'default';
    const previous: ContinuationPromptMessage[] | null = this.lastByScope.get(key) ?? null;
    const cloned: ContinuationPromptMessage[] = messages.map(
      (message: ContinuationPromptMessage): ContinuationPromptMessage => ({
        role: message.role,
        content: message.content,
        ...(message.cachePrefix === true ? { cachePrefix: true } : {}),
      }),
    );
    const report: ContinuationPromptDriftReport = compareContinuationPromptMessages(previous, cloned, {
      ...this.defaults,
      ...options,
    });
    this.lastByScope.set(key, cloned);
    if (report.headDrift || report.zeroCacheHitAnomaly || report.systemDrift) {
      this.logger?.warn(
        `ContinuationPromptDrift[${key}]: ${formatContinuationPromptDriftReport(report)} | ${report.diagnostics.join('; ')}`,
      );
    }
    return report;
  }

  /** Records + compares one scope's sequence; returns the formatted diagnostic line. */
  track(
    scope: string,
    messages: readonly ContinuationPromptMessage[],
    options: ContinuationPromptDriftCompareOptions = {},
  ): string {
    return formatContinuationPromptDriftReport(this.observe(scope, messages, options));
  }

  /** Clears one scope's memory (all scopes when omitted). */
  reset(scope?: string): void {
    if (scope === undefined) {
      this.lastByScope.clear();
      return;
    }
    this.lastByScope.delete(String(scope).trim() || 'default');
  }
}

/** Factory mirroring the detector constructor, for DI wiring convenience. */
export function createContinuationPromptDriftDetector(
  options: ContinuationPromptDriftDetectorOptions = {},
): ContinuationPromptDriftDetector {
  return new ContinuationPromptDriftDetector(options);
}
