/**
 * domain/continuation/agent/sql-write-transaction.ts — agent SQL write-set
 * transaction + read gate + corpus search (Wave 8A-2, port of upstream
 * `agent-transaction.ts`, `agent-read-gate.ts`, `agent-module-sql-view.ts`
 * and `agent-search.ts` @ d681465c).
 *
 * `AgentWriteTransaction` stages material-module mutations (upsert / patch /
 * retire) against an immutable snapshot: `dryRun()` validates without
 * touching anything, `commit()` applies atomically or rolls back in full
 * (the input snapshot is never mutated), and an optional injected
 * `SqlWriteExecutor` receives the generated parameterized SQL statements
 * (mod_<module> upserts + module_meta revision bumps) — executor failure
 * rolls the whole transaction back. `isolateViolations` mirrors upstream
 * fault isolation: valid modules commit, violating modules stay unchanged
 * and land in `pendingFixes`.
 *
 * `AgentReadGate` ports the read-before-write / token-budget gate: batch
 * token budgets (fixed or % of history budget), near-compaction overflow
 * rejection reports without body text, and read-key tracking so writes to
 * existing entries can require a prior read (optimistic revision checks via
 * `expectedRevisions` mirror the upstream read-time revision capture).
 *
 * `searchContinuationCorpus` ports the five-domain grep search as a
 * structured, scored API over materials / tables / chat history / modules /
 * story / outline / worldbook, keeping upstream's guards (regex length cap,
 * ReDoS nested-quantifier rejection, centered snippets, char budgets).
 *
 * Zero global mutable state, zero `any`, zero `replaceAll`; SQL execution
 * is an injected port (domain layer never imports infra engines).
 */

// ─── Module model (six writable id-keyed modules) ───────────────────────────

export const WRITABLE_MODULES = ['hooks', 'infoGap', 'constraints', 'storyArc', 'chronology', 'webRefs'] as const;
export type WritableModule = (typeof WRITABLE_MODULES)[number];

export const HOOK_STATUSES = ['planted', 'reinforced', 'misled', 'partially_paid', 'paid', 'abandoned'] as const;
export type HookStatus = (typeof HOOK_STATUSES)[number];
export type HookImportance = 'high' | 'mid' | 'low';

export interface HookEntry {
  id: string;
  summary: string;
  status: HookStatus;
  importance: HookImportance;
  plantedIndex: number;
  updatedIndex: number;
  plannedPayoff: string;
  retired: boolean;
  retiredReason: string;
}

export type RevealStatus = 'unrevealed' | 'partial' | 'revealed';

export interface CharacterKnowledge {
  name: string;
  knows: string;
}

export interface InfoGapEntry {
  id: string;
  topic: string;
  objectiveFact: string;
  readerKnown: string;
  characterKnowledge: CharacterKnowledge[];
  revealStatus: RevealStatus;
  revealIndex: number | null;
  retired: boolean;
  retiredReason: string;
}

export interface ConstraintEntry {
  id: string;
  text: string;
  reason: string;
  createdIndex: number;
}

export type StoryArcScope = 'story' | 'volume';
export type StoryArcStatus = 'planned' | 'active' | 'done';
export type VolumeNarrativeRole = 'setup' | 'development' | 'escalation' | 'turn' | 'payoff' | 'aftermath';

export interface StoryArcEntry {
  id: string;
  scope: StoryArcScope;
  title: string;
  direction: string;
  escalation: string;
  withheld: string;
  status: StoryArcStatus;
  stageNumbers: number[];
  completionStageNumber: number | null;
  completionState: string;
  continuationRationale: string;
  narrativeRole?: VolumeNarrativeRole;
  targetStageRange?: { min: number; max: number };
  targetTimeSpan?: string;
  progressCeiling?: string;
  sustainingThreads?: string[];
  payoffTargets?: string[];
  completionRationale?: string;
  retired: boolean;
  retiredReason: string;
}

export type ChronologyPrecision = 'exact' | 'approximate' | 'unknown';

export interface ChronologyEntry {
  id: string;
  anchor: string;
  elapsed: string;
  precision: ChronologyPrecision;
  transition: string;
  evidenceIndexes: number[];
  updatedIndex: number;
  retired: boolean;
  retiredReason: string;
}

export type WebRefSource = 'moegirl' | 'wikipedia_zh' | 'wikipedia_en' | 'baidu' | 'web';
export type WebRefStatus = 'ok' | 'unavailable' | 'blocked';

export interface WebRefEntry {
  id: string;
  title: string;
  source: WebRefSource;
  url: string;
  query: string;
  tags: string[];
  brief: string;
  summary: string;
  sourceStatus: WebRefStatus;
  fetchedAt: number;
  retired: boolean;
  retiredReason: string;
}

export interface ModuleEntryMap {
  hooks: HookEntry;
  infoGap: InfoGapEntry;
  constraints: ConstraintEntry;
  storyArc: StoryArcEntry;
  chronology: ChronologyEntry;
  webRefs: WebRefEntry;
}

export type ModuleRevisions = Record<WritableModule | 'userRequirements', number>;

export interface PendingFixViolation {
  path: string;
  message: string;
}

export interface PendingFix {
  module: WritableModule;
  agentName: string;
  violations: PendingFixViolation[];
  attempts: number;
  firstFailedAtIndex: number;
  lastError: string;
  source: 'transaction_rejected';
  completion: 'partial' | 'failed';
  rangeStartIndex: number;
  rangeEndIndex: number;
  acceptedKeys: string[];
  createdAt: number;
  updatedAt: number;
}

/** Floor-anchored material snapshot the transaction writes against. */
export interface ContinuationModuleSnapshot {
  schemaVersion: 2;
  settledThroughIndex: number;
  updatedAt: number;
  revisions: ModuleRevisions;
  hooks: HookEntry[];
  infoGap: InfoGapEntry[];
  constraints: ConstraintEntry[];
  storyArc: StoryArcEntry[];
  chronology: ChronologyEntry[];
  webRefs: WebRefEntry[];
  /** User-requirements singleton (whole-list replace; not an id-keyed module). */
  userRequirements: string[];
  pendingFixes: PendingFix[];
}

export type ModuleRevisionKey = WritableModule | 'userRequirements';

export function createEmptyModuleSnapshot(updatedAt = 0): ContinuationModuleSnapshot {
  return {
    schemaVersion: 2,
    settledThroughIndex: 0,
    updatedAt,
    revisions: { hooks: 0, infoGap: 0, constraints: 0, storyArc: 0, chronology: 0, webRefs: 0, userRequirements: 0 },
    hooks: [],
    infoGap: [],
    constraints: [],
    storyArc: [],
    chronology: [],
    webRefs: [],
    userRequirements: [],
    pendingFixes: [],
  };
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function cloneModuleSnapshot(snapshot: ContinuationModuleSnapshot): ContinuationModuleSnapshot {
  return cloneJson(snapshot);
}

// ─── Errors ─────────────────────────────────────────────────────────────────

export interface TransactionOpError {
  readonly module: string;
  readonly id?: string;
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

/** Aggregated transaction rejection; carries every op error found in the pass. */
export class AgentWriteTransactionError extends Error {
  readonly errors: readonly TransactionOpError[];

  constructor(errors: readonly TransactionOpError[]) {
    super(
      `Agent write transaction rejected (${errors.length} error${errors.length === 1 ? '' : 's'}): `
      + errors.map((e): string => `[${e.code}] ${e.message}`).join('; '),
    );
    this.name = 'AgentWriteTransactionError';
    this.errors = errors;
  }
}

class OpFailure extends Error {
  readonly module: string;
  readonly id?: string;
  readonly path: string;
  readonly code: string;

  constructor(module: string, id: string | undefined, path: string, code: string, message: string) {
    super(message);
    this.module = module;
    this.id = id;
    this.path = path;
    this.code = code;
  }
}

function fail(module: string, id: string | undefined, path: string, message: string, code = 'VALIDATION'): never {
  throw new OpFailure(module, id, path, code, message);
}

// ─── Read gate (token-budget batch gate + read-before-write) ────────────────

export const DEFAULT_HISTORY_TOKEN_BUDGET = 120000;
export const DEFAULT_READ_FALLBACK_TOKENS = 6000;

export interface ReadGateConfig {
  /** S: history/compaction token budget; <= 0 means unlimited. */
  readonly historyTokenBudget: number;
  /** M raw config: positive integer or "20%"-style percent string. */
  readonly readTokenBudget: number | string;
  /** F raw config: fallback精读额度. */
  readonly fallbackTokens: number;
}

export interface ReadBudgetResolution {
  readonly effectiveMaxReadTokens: number;
  readonly effectiveFallbackTokens: number;
  readonly basis: 'fixed' | 'history-budget-percent';
}

/**
 * Resolves the single-batch read ceiling M and fallback F = min(config, M).
 * Percent strings must be exactly `<number>%` (1–100) of S; S <= 0 falls back
 * to the default history budget so percent configs always resolve. Corrupt
 * configs fall back to 20% of the percent base (fail-small, never fail-open).
 */
export function resolveReadBudget(config: ReadGateConfig): ReadBudgetResolution {
  const percentBase = config.historyTokenBudget > 0 ? config.historyTokenBudget : DEFAULT_HISTORY_TOKEN_BUDGET;
  let effectiveMaxReadTokens = 0;
  let basis: ReadBudgetResolution['basis'] = 'history-budget-percent';
  const raw = config.readTokenBudget;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1) {
    effectiveMaxReadTokens = Math.floor(raw);
    basis = 'fixed';
  } else if (typeof raw === 'string' && /^(?:\d+(?:\.\d+)?|\.\d+)%$/.test(raw.trim())) {
    const percent = Number(raw.trim().slice(0, -1));
    if (Number.isFinite(percent) && percent >= 1 && percent <= 100) {
      effectiveMaxReadTokens = Math.floor(percentBase * (percent / 100));
    }
  }
  if (!Number.isFinite(effectiveMaxReadTokens) || effectiveMaxReadTokens < 1) {
    effectiveMaxReadTokens = Math.floor(percentBase * 0.2);
    basis = 'history-budget-percent';
  }
  const configuredFallback = Number.isFinite(config.fallbackTokens) && config.fallbackTokens >= 1
    ? Math.floor(config.fallbackTokens)
    : DEFAULT_READ_FALLBACK_TOKENS;
  return {
    effectiveMaxReadTokens,
    effectiveFallbackTokens: Math.min(configuredFallback, effectiveMaxReadTokens),
    basis,
  };
}

/** One material awaiting injection (a read address result or one search hit text). */
export interface GateItem {
  readonly label: string;
  readonly text: string;
}

export type ReadGateRejectReason = 'read-batch-too-large' | 'near-compaction-overflow';

export interface ReadGateDecision {
  readonly allowed: boolean;
  readonly reason?: ReadGateRejectReason;
  readonly batchTokens: number;
  readonly itemTokens: readonly number[];
  /** Rejection report (empty when allowed); contains sizes only, never body text. */
  readonly report: string;
}

export type ReadGateTokenCounter = (text: string) => Promise<number>;

function buildRejectionReport(
  reason: ReadGateRejectReason,
  items: readonly GateItem[],
  itemTokens: readonly number[],
  batchTokens: number,
  budget: ReadBudgetResolution,
  historyTokenBudget: number,
  contextTokens: number,
): string {
  const itemLines = items.map((item, index): string => `- ${item.label}：实测 ${itemTokens[index] ?? 0} tokens`);
  const lines: string[] = ['【读取被门禁打回：内容未注入，不要原样重试】'];
  if (reason === 'read-batch-too-large') {
    lines.push(
      `原因：本次 read/search 工具批次需要 ${batchTokens} tokens，超过单批次上限 ${budget.effectiveMaxReadTokens} tokens。`
      + '该上限不跨批次累计；缩小本批内容后可在下一轮继续读取。',
    );
  } else {
    const headroom = Math.max(0, historyTokenBudget - contextTokens);
    lines.push(
      `原因：上下文临近总结阈值。当前上下文实测 ${contextTokens} tokens，总结阈值 ${historyTokenBudget} tokens`
      + `（阈值前余量 ${headroom} tokens）；本批次 ${batchTokens} tokens 会把完整上下文推过阈值。`
      + `精读兜底额度 ${budget.effectiveFallbackTokens} tokens 也不是越过阈值的豁免，请持续缩小读取范围，`
      + '直到单批次不超过该额度且总量仍留有余量。',
    );
  }
  lines.push('本批次各目标的实测大小：', ...itemLines);
  const nextLimit = reason === 'near-compaction-overflow'
    ? budget.effectiveFallbackTokens
    : budget.effectiveMaxReadTokens;
  lines.push(
    `修正协议：先用 search 定位相关剧情，再用更小的目标重试——正文改用更窄的 $STORY_RANGE 区间，`
    + `表格改按 $TABLE:表名:起始行-结束行 分段读，模块改按 ID 精读（如 $HOOKS_LEDGER:H001），`
    + `让下一次请求落在 ${nextLimit} tokens 内。`,
  );
  return lines.join('\n');
}

/**
 * Per-run read gate. Batch-atomic: a batch is injected whole or rejected
 * whole (no per-item budget slicing that would let callers smuggle oversize
 * reads past the ceiling). Also tracks read keys for read-before-write.
 */
export class AgentReadGate {
  private config: ReadGateConfig;
  private readonly countTokens: ReadGateTokenCounter | undefined;
  private readonly readKeys = new Set<string>();
  private granted = 0;

  constructor(config: ReadGateConfig, countTokens?: ReadGateTokenCounter) {
    this.config = config;
    this.countTokens = countTokens;
  }

  /** Current gate config (CT-22 resume diagnostics). */
  getConfig(): ReadGateConfig {
    return this.config;
  }

  /**
   * Replaces the gate config in place while preserving every read key and the
   * granted-token counter, so a resumed run can pick up fresh settings
   * (per-turn `getSettings()`) without losing its budget lineage (CT-22).
   */
  updateConfig(config: ReadGateConfig): this {
    this.config = config;
    return this;
  }

  /**
   * Restores read keys + granted counter from a previous gate snapshot
   * (CT-22 resume). Additive: existing keys are kept, granted only grows.
   */
  restoreState(readKeys: readonly string[], grantedTokens: number): this {
    for (const key of readKeys) {
      const trimmed = key.trim();
      if (trimmed) this.readKeys.add(trimmed);
    }
    if (Number.isFinite(grantedTokens) && grantedTokens > this.granted) {
      this.granted = Math.floor(grantedTokens);
    }
    return this;
  }

  getBudget(): ReadBudgetResolution {
    return resolveReadBudget(this.config);
  }

  get grantedTokens(): number {
    return this.granted;
  }

  recordRead(key: string): this {
    const trimmed = key.trim();
    if (trimmed) this.readKeys.add(trimmed);
    return this;
  }

  /** Records a module-entry read as `${module}:${id}` (the write-gate key form). */
  markRead(module: string, id: string): this {
    return this.recordRead(`${module}:${id}`);
  }

  hasRead(key: string): boolean {
    return this.readKeys.has(key.trim());
  }

  hasReadEntry(module: string, id: string): boolean {
    return this.hasRead(`${module}:${id}`) || this.hasRead(id);
  }

  getReadKeys(): readonly string[] {
    return Array.from(this.readKeys);
  }

  /** Throws `READ_BEFORE_WRITE` when `module:id` was never read through this gate. */
  assertReadBeforeWrite(module: string, id: string): void {
    if (!this.hasReadEntry(module, id)) {
      throw new AgentWriteTransactionError([{
        module,
        id,
        path: module,
        code: 'READ_BEFORE_WRITE',
        message: `写入 ${module}:${id} 前必须先经 read 取得该条目（read-before-write 门禁）`,
      }]);
    }
  }

  /**
   * Gates one read/search batch. `contextTokens` is the measured size of the
   * context before this batch; when batch+context would cross the history
   * budget the whole batch is rejected (fallback budget is a target size,
   * not a pardon). Allowed batches are accounted into `grantedTokens`.
   */
  async gateBatch(items: readonly GateItem[], contextTokens: number): Promise<ReadGateDecision> {
    const counter = this.countTokens;
    const itemTokens: number[] = [];
    for (const item of items) {
      itemTokens.push(counter ? await counter(item.text) : fallbackGateTokens(item.text));
    }
    const batchTokens = itemTokens.reduce((sum, n): number => sum + n, 0);
    if (items.length === 0) return { allowed: true, batchTokens: 0, itemTokens: [], report: '' };
    const budget = this.getBudget();
    const decide = (reason: ReadGateRejectReason): ReadGateDecision => ({
      allowed: false,
      reason,
      batchTokens,
      itemTokens,
      report: buildRejectionReport(
        reason, items, itemTokens, batchTokens, budget, this.config.historyTokenBudget, contextTokens,
      ),
    });
    if (batchTokens > budget.effectiveMaxReadTokens) return decide('read-batch-too-large');
    if (this.config.historyTokenBudget > 0 && contextTokens > 0
      && contextTokens + batchTokens > this.config.historyTokenBudget) {
      return decide('near-compaction-overflow');
    }
    this.granted += batchTokens;
    return { allowed: true, batchTokens, itemTokens, report: '' };
  }
}

function fallbackGateTokens(text: string): number {
  // Local rough estimator (~4 chars/token ASCII, ~1.5 for CJK-dense text);
  // callers that care inject a real counter. Kept in-file to avoid an import
  // cycle with history-compactor (which re-uses this module's search types).
  let tokens = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    tokens += cp >= 0x2e80 && cp <= 0x9fff ? 1 : cp === 0x20 || cp === 0x0a ? 0.05 : 0.25;
  }
  return Math.ceil(tokens);
}

/** Factory mirroring the upstream `createAgentReadGateState` + config pairing. */
export function createAgentReadGate(config: ReadGateConfig, countTokens?: ReadGateTokenCounter): AgentReadGate {
  return new AgentReadGate(config, countTokens);
}

// ─── Staged operations ──────────────────────────────────────────────────────

export type StagedOp =
  | { readonly type: 'upsert'; readonly module: WritableModule; readonly id: string; readonly entry: Record<string, unknown> }
  | { readonly type: 'patch'; readonly module: WritableModule; readonly id: string; readonly patch: Record<string, unknown> }
  | { readonly type: 'retire'; readonly module: WritableModule; readonly id: string; readonly reason: string }
  | { readonly type: 'userRequirements'; readonly values: readonly string[] };

/** Parameterized SQL statement handed to the injected executor at commit. */
export interface SqlStatement {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/** DI port for executing the generated SQL statements (infra supplies the engine). */
export interface SqlWriteExecutor {
  execute(statements: readonly SqlStatement[]): Promise<void> | void;
}

export interface AgentWriteTransactionOptions {
  /** Revisions captured at read time; mismatches abort touched modules. */
  readonly expectedRevisions?: Partial<Record<ModuleRevisionKey, number>>;
  /** Sub-agent write authorization; ops outside the list are rejected. */
  readonly allowedWrites?: readonly string[];
  /** Chronology evidence whitelist (AI floors only). */
  readonly allowedEvidenceIndexes?: ReadonlySet<number>;
  /** Settlement watermark (entry updatedIndex + chronology future-evidence gate). */
  readonly settledIndex?: number;
  /** Require `gate.hasReadEntry` before mutating existing entries (default: gate present). */
  readonly requireReadBeforeWrite?: boolean;
  readonly readGate?: AgentReadGate;
  readonly agentName?: string;
  readonly now?: () => number;
  readonly sqlExecutor?: SqlWriteExecutor;
}

export interface TransactionDryRunResult {
  readonly valid: boolean;
  readonly errors: readonly TransactionOpError[];
  readonly touchedModules: readonly string[];
}

export interface AgentWriteCommitResult {
  readonly snapshot: ContinuationModuleSnapshot;
  readonly appliedModules: readonly string[];
  readonly pendingFixes: readonly PendingFix[];
  readonly errors: readonly TransactionOpError[];
  readonly sqlStatements: readonly SqlStatement[];
}

export interface CommitOptions {
  /** Upstream fault isolation: commit valid modules, record failures in pendingFixes. */
  readonly isolateViolations?: boolean;
  readonly onViolation?: (message: string, details?: Record<string, unknown>) => void;
  readonly agentName?: string;
}

// ─── Validation / normalization helpers ─────────────────────────────────────

type Rec = Record<string, unknown>;

function strField(rec: Rec, field: string): string {
  const value = rec[field];
  return typeof value === 'string' ? value : '';
}

function intField(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

function normalizeIndexes(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const out = new Set<number>();
  for (const item of value) {
    const n = intField(item);
    if (n === null || n < 0) return null;
    out.add(n);
  }
  return Array.from(out).sort((a, b): number => a - b);
}

function normalizeStageNumbers(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const out = new Set<number>();
  for (const item of value) {
    const n = intField(item);
    if (n !== null && n >= 0) out.add(n);
  }
  return Array.from(out).sort((a, b): number => a - b);
}

function cleanStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return null;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

interface NormalizeContext {
  readonly mode: 'upsert' | 'patch';
  readonly settledIndex: number;
  readonly now: number;
  readonly allowedEvidenceIndexes?: ReadonlySet<number>;
}

function normalizeEntry(
  module: WritableModule,
  rec: Rec,
  existing: Rec | null,
  ctx: NormalizeContext,
): Rec {
  const id = strField(rec, 'id').trim();
  switch (module) {
    case 'hooks': {
      const summary = strField(rec, 'summary').trim();
      if (!summary) fail(module, id, 'summary', `伏笔 ${id} 的 summary 不能为空`);
      const status = strField(rec, 'status');
      if (!(HOOK_STATUSES as readonly string[]).includes(status)) {
        fail(module, id, 'status', `伏笔 ${id} 的 status 非法：${status || '(空)'}`);
      }
      const importance = strField(rec, 'importance');
      if (importance !== 'high' && importance !== 'mid' && importance !== 'low') {
        fail(module, id, 'importance', `伏笔 ${id} 的 importance 非法：${importance || '(空)'}`);
      }
      const planted = existing ? intField(existing['plantedIndex']) : intField(rec['plantedIndex']);
      if (planted === null || planted < 0) fail(module, id, 'plantedIndex', `伏笔 ${id} 的 plantedIndex 必须是 非负整数`);
      return {
        id, summary, status, importance, plantedIndex: planted, updatedIndex: ctx.settledIndex,
        plannedPayoff: strField(rec, 'plannedPayoff') || strField(existing ?? {}, 'plannedPayoff'),
        retired: false, retiredReason: '',
      };
    }
    case 'infoGap': {
      const topic = strField(rec, 'topic').trim();
      if (!topic) fail(module, id, 'topic', `信息差条目 ${id} 的 topic 不能为空`);
      let knowledge: Array<{ name: string; knows: string }> = [];
      const rawKnowledge = rec['characterKnowledge'];
      if (rawKnowledge !== undefined) {
        if (!Array.isArray(rawKnowledge)) fail(module, id, 'characterKnowledge', `信息差条目 ${id} 的 characterKnowledge 必须是数组`);
        for (const item of rawKnowledge as unknown[]) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            fail(module, id, 'characterKnowledge', `信息差条目 ${id} 的 characterKnowledge 条目必须是对象`);
          }
          const kn = item as Rec;
          if (typeof kn['name'] !== 'string' || typeof kn['knows'] !== 'string') {
            fail(module, id, 'characterKnowledge', `信息差条目 ${id} 的 characterKnowledge 条目必须含 name/knows 字符串`);
          }
          knowledge.push({ name: (kn['name'] as string).trim(), knows: kn['knows'] as string });
        }
      } else if (existing && Array.isArray(existing['characterKnowledge'])) {
        knowledge = cloneJson(existing['characterKnowledge'] as Array<{ name: string; knows: string }>);
      }
      const revealStatus = strField(rec, 'revealStatus');
      if (revealStatus !== 'unrevealed' && revealStatus !== 'partial' && revealStatus !== 'revealed') {
        fail(module, id, 'revealStatus', `信息差条目 ${id} 的 revealStatus 非法：${revealStatus || '(空)'}`);
      }
      let revealIndex = rec['revealIndex'];
      if (revealStatus === 'unrevealed') {
        if (revealIndex === null || revealIndex === undefined) {
          revealIndex = null;
        } else if (existing && existing['revealStatus'] === 'unrevealed' && revealIndex === existing['revealIndex']) {
          revealIndex = null; // legacy echo repair (upstream parity)
        } else {
          fail(module, id, 'revealIndex', `信息差条目 ${id} 标记为未揭示，揭示楼层必须为空`);
        }
      } else if (intField(revealIndex) === null) {
        fail(module, id, 'revealIndex', `信息差条目 ${id} 已揭示，必须给出揭示楼层`);
      }
      return {
        id, topic,
        objectiveFact: strField(rec, 'objectiveFact') || strField(existing ?? {}, 'objectiveFact'),
        readerKnown: strField(rec, 'readerKnown') || strField(existing ?? {}, 'readerKnown'),
        characterKnowledge: knowledge,
        revealStatus, revealIndex,
        retired: false, retiredReason: '',
      };
    }
    case 'constraints': {
      const text = strField(rec, 'text').trim();
      if (!text) fail(module, id, 'text', `约束 ${id} 的 text 不能为空`);
      const created = intField(rec['createdIndex']) ?? intField(existing?.['createdIndex']) ?? ctx.settledIndex;
      if (created < 0) fail(module, id, 'createdIndex', `约束 ${id} 的 createdIndex 必须是非负整数`);
      return {
        id, text,
        reason: strField(rec, 'reason').trim() || strField(existing ?? {}, 'reason'),
        createdIndex: created,
      };
    }
    case 'storyArc': {
      const pick = (field: string): string =>
        strField(rec, field).trim() || strField(existing ?? {}, field).trim();
      const scope = strField(rec, 'scope').trim() || strField(existing ?? {}, 'scope');
      if (scope !== 'story' && scope !== 'volume') fail(module, id, 'scope', `总纲条目 ${id} 的 scope 非法：${scope || '(空)'}`);
      const title = pick('title');
      if (!title) fail(module, id, 'title', `总纲条目 ${id} 的 title 不能为空`);
      const direction = pick('direction');
      if (!direction) fail(module, id, 'direction', `总纲条目 ${id} 的 direction 不能为空，必须写清谁追求什么、对抗什么`);
      const escalation = pick('escalation');
      if (scope === 'volume' && !escalation) {
        fail(module, id, 'escalation', `卷台阶 ${id} 必须写 escalation：本卷冲突抬到什么高度、收在哪`);
      }
      const rawStatus = strField(rec, 'status');
      if (rawStatus && rawStatus !== 'planned' && rawStatus !== 'active' && rawStatus !== 'done') {
        fail(module, id, 'status', `总纲条目 ${id} 的 status 非法：${rawStatus}`);
      }
      let status: string;
      if (ctx.mode === 'patch') {
        status = rawStatus || strField(existing ?? {}, 'status') || 'planned';
      } else if (rec['statusProvided'] === true || !existing) {
        status = rawStatus || 'planned';
      } else {
        status = strField(existing, 'status') || rawStatus || 'planned';
      }
      const out: Rec = {
        id, scope, title, direction, escalation,
        withheld: pick('withheld'),
        status,
        stageNumbers: normalizeStageNumbers(rec['stageNumbers'] ?? existing?.['stageNumbers']),
        completionStageNumber: Object.prototype.hasOwnProperty.call(rec, 'completionStageNumber')
          ? rec['completionStageNumber']
          : (existing?.['completionStageNumber'] ?? null),
        completionState: strField(rec, 'completionState') || strField(existing ?? {}, 'completionState'),
        continuationRationale: strField(rec, 'continuationRationale') || strField(existing ?? {}, 'continuationRationale'),
        retired: false, retiredReason: '',
      };
      const pass = (field: string): void => {
        if (Object.prototype.hasOwnProperty.call(rec, field)) out[field] = rec[field];
        else if (existing && Object.prototype.hasOwnProperty.call(existing, field)) out[field] = existing[field];
      };
      pass('narrativeRole');
      pass('targetStageRange');
      pass('targetTimeSpan');
      pass('progressCeiling');
      pass('sustainingThreads');
      pass('payoffTargets');
      pass('completionRationale');
      return out;
    }
    case 'chronology': {
      const anchor = strField(rec, 'anchor').trim();
      const elapsed = strField(rec, 'elapsed').trim();
      const transition = strField(rec, 'transition').trim();
      if (!anchor || !elapsed || !transition) {
        fail(module, id, 'anchor', `年代学条目 ${id} 的 anchor / elapsed / transition 不能为空`);
      }
      const precision = strField(rec, 'precision');
      if (precision !== 'exact' && precision !== 'approximate' && precision !== 'unknown') {
        fail(module, id, 'precision', `年代学条目 ${id} 的 precision 非法：${precision || '(空)'}`);
      }
      const evidenceIndexes = normalizeIndexes(rec['evidenceIndexes']);
      if (!evidenceIndexes) {
        fail(module, id, 'evidenceIndexes', `年代学条目 ${id} 的 evidenceIndexes 必须是非空的非负整数楼层数组`);
      }
      if (ctx.allowedEvidenceIndexes) {
        const allowed = ctx.allowedEvidenceIndexes;
        const nonAi = evidenceIndexes.filter((i): boolean => !allowed.has(i));
        if (nonAi.length) {
          fail(module, id, 'evidenceIndexes', `年代学条目 ${id} 的 evidenceIndexes 只能引用 AI 正文楼层：${nonAi.join('、')}`);
        }
      }
      const future = evidenceIndexes.filter((i): boolean => i > ctx.settledIndex);
      if (future.length) {
        fail(module, id, 'evidenceIndexes', `年代学条目 ${id} 引用了尚未结算的未来楼层：${future.join('、')}（本次结算水位=${ctx.settledIndex}）`);
      }
      return {
        id, anchor, elapsed, precision, transition, evidenceIndexes,
        updatedIndex: ctx.settledIndex, retired: false, retiredReason: '',
      };
    }
    case 'webRefs': {
      const title = strField(rec, 'title').trim();
      if (!title) fail(module, id, 'title', `百科条目 ${id || '(未命名)'} 的 title（名称）不能为空`);
      const brief = strField(rec, 'brief').trim();
      if (!brief) fail(module, id, 'brief', `百科条目「${title}」的 brief（一句话简介）不能为空`);
      const url = strField(rec, 'url').trim();
      if (!url) fail(module, id, 'url', `百科条目 ${id || '(未命名)'} 缺少 url（pageRef 未能解析到已抓取页面）`);
      const source = strField(rec, 'source').trim() || strField(existing ?? {}, 'source') || 'web';
      if (!( ['moegirl', 'wikipedia_zh', 'wikipedia_en', 'baidu', 'web'] as readonly string[]).includes(source)) {
        fail(module, id, 'source', `百科条目 ${id} 的 source 非法：${source}`);
      }
      const tags = rec['tags'] !== undefined ? cleanStringArray(rec['tags']) : cleanStringArray(existing?.['tags'] ?? []);
      if (tags === null) fail(module, id, 'tags', `百科条目 ${id} 的 tags 必须是字符串数组`);
      const sourceStatusRaw = strField(rec, 'sourceStatus').trim() || strField(existing ?? {}, 'sourceStatus') || 'ok';
      if (sourceStatusRaw !== 'ok' && sourceStatusRaw !== 'unavailable' && sourceStatusRaw !== 'blocked') {
        fail(module, id, 'sourceStatus', `百科条目 ${id} 的 sourceStatus 非法：${sourceStatusRaw}`);
      }
      const fetchedAt = intField(existing?.['fetchedAt']) ?? intField(rec['fetchedAt']) ?? ctx.now;
      return {
        id, title, source, url,
        query: strField(rec, 'query') || strField(existing ?? {}, 'query'),
        tags, brief,
        summary: strField(rec, 'summary') || strField(existing ?? {}, 'summary'),
        sourceStatus: sourceStatusRaw, fetchedAt,
        retired: false, retiredReason: '',
      };
    }
  }
}

function moduleArray(snapshot: ContinuationModuleSnapshot, module: WritableModule): Array<Record<string, unknown>> {
  const arr = snapshot[module] as unknown as Array<Record<string, unknown>>;
  return arr.map((entry): Record<string, unknown> => ({ ...entry }));
}

function assertSingleActiveStory(entries: readonly Rec[]): void {
  const active = entries.filter((e): boolean =>
    e['scope'] === 'story' && e['retired'] !== true && e['status'] === 'active');
  if (active.length > 1) {
    fail('storyArc', undefined, 'storyArc', `全书只能有一条活跃 story 总纲，当前有 ${active.length} 条 active`);
  }
}

// ─── Transaction ────────────────────────────────────────────────────────────

interface ApplyRun {
  readonly snapshot: ContinuationModuleSnapshot;
  readonly errors: TransactionOpError[];
  readonly affected: Map<string, Set<string>>;
}

export class AgentWriteTransaction {
  private readonly source: ContinuationModuleSnapshot;
  private readonly options: AgentWriteTransactionOptions;
  private staged: StagedOp[] = [];
  private state: 'open' | 'committed' | 'rolledback' = 'open';

  constructor(snapshot: ContinuationModuleSnapshot, options: AgentWriteTransactionOptions = {}) {
    this.source = snapshot;
    this.options = options;
  }

  get status(): 'open' | 'committed' | 'rolledback' {
    return this.state;
  }

  getStagedOps(): readonly StagedOp[] {
    return [...this.staged];
  }

  markRead(module: string, id: string): this {
    this.options.readGate?.markRead(module, id);
    return this;
  }

  recordRead(key: string): this {
    this.options.readGate?.recordRead(key);
    return this;
  }

  stageUpsert<M extends WritableModule>(module: M, entry: ModuleEntryMap[M]): this {
    this.assertOpen();
    const rec = entry as unknown as Rec;
    const id = strField(rec, 'id').trim();
    if (!id) throw new Error(`stageUpsert(${module}): entry.id must be a non-empty string`);
    this.staged.push({ type: 'upsert', module, id, entry: { ...rec, id } });
    return this;
  }

  stagePatch<M extends WritableModule>(module: M, patch: Partial<ModuleEntryMap[M]> & { readonly id: string }): this {
    this.assertOpen();
    const rec = patch as unknown as Rec;
    const id = strField(rec, 'id').trim();
    if (!id) throw new Error(`stagePatch(${module}): patch.id must be a non-empty string`);
    this.staged.push({ type: 'patch', module, id, patch: { ...rec, id } });
    return this;
  }

  stageRetire(module: WritableModule, id: string, reason: string): this {
    this.assertOpen();
    const trimmed = id.trim();
    if (!trimmed) throw new Error('stageRetire: id must be a non-empty string');
    this.staged.push({ type: 'retire', module, id: trimmed, reason });
    return this;
  }

  stageUserRequirements(values: readonly string[]): this {
    this.assertOpen();
    this.staged.push({ type: 'userRequirements', values: cleanStringArray([...values]) ?? [] });
    return this;
  }

  /** Discards every staged op; the transaction can no longer commit. */
  rollback(): void {
    this.staged = [];
    this.state = 'rolledback';
  }

  /** Validates staged ops against the source snapshot without mutating anything. */
  dryRun(): TransactionDryRunResult {
    const touched = this.touchedModules();
    const errors: TransactionOpError[] = [...this.revisionErrors(touched)];
    const run = this.runOps(this.source, this.staged);
    errors.push(...run.errors);
    return { valid: errors.length === 0, errors, touchedModules: touched };
  }

  /**
   * Synchronous atomic commit. With `isolateViolations`, each module group is
   * independent: failures keep that module's source value and are recorded in
   * `pendingFixes`. Throws `AgentWriteTransactionError` (staged ops retained,
   * source untouched) when strict validation fails. Refuses to run when an
   * async `sqlExecutor` is configured — use `commit()` there.
   */
  commitSync(options: CommitOptions = {}): AgentWriteCommitResult {
    this.assertOpen();
    if (this.options.sqlExecutor) {
      throw new Error('AgentWriteTransaction.commitSync cannot run with an async sqlExecutor; use commit()');
    }
    const result = this.applyStaged(options);
    this.state = 'committed';
    this.staged = [];
    return result;
  }

  /**
   * Atomic commit with optional SQL execution. The generated statements are
   * executed through the injected executor *before* the new snapshot is
   * handed out; executor failure rolls everything back (staged ops dropped,
   * status `rolledback`, source snapshot untouched) and throws.
   */
  async commit(options: CommitOptions = {}): Promise<AgentWriteCommitResult> {
    this.assertOpen();
    const result = this.applyStaged(options);
    const executor = this.options.sqlExecutor;
    if (executor) {
      try {
        await executor.execute(result.sqlStatements);
      } catch (error) {
        this.state = 'rolledback';
        this.staged = [];
        const message = error instanceof Error ? error.message : String(error);
        throw new AgentWriteTransactionError([
          { module: '*', path: 'sql', code: 'SQL_EXECUTION_FAILED', message: `SQL 执行失败，事务整体回滚：${message}` },
        ]);
      }
    }
    this.state = 'committed';
    this.staged = [];
    return result;
  }

  // ── internals ──

  private assertOpen(): void {
    if (this.state !== 'open') {
      throw new Error(`AgentWriteTransaction is ${this.state}; staged writes are closed`);
    }
  }

  private settledIndex(): number {
    return this.options.settledIndex ?? this.source.settledThroughIndex;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private touchedModules(): string[] {
    const touched: string[] = [];
    for (const op of this.staged) {
      const module = op.type === 'userRequirements' ? 'userRequirements' : op.module;
      if (!touched.includes(module)) touched.push(module);
    }
    return touched;
  }

  private revisionErrors(touched: readonly string[]): TransactionOpError[] {
    const errors: TransactionOpError[] = [];
    const expected = this.options.expectedRevisions;
    if (!expected) return errors;
    for (const module of touched) {
      const want = expected[module as ModuleRevisionKey];
      if (want === undefined) continue;
      const actual = this.source.revisions[module as ModuleRevisionKey];
      if (want !== actual) {
        errors.push({
          module, path: module, code: 'REVISION_CONFLICT',
          message: `${module} 的 revision 已变化（期望 ${want}，实际 ${actual}），写入被拒绝`,
        });
      }
    }
    return errors;
  }

  private requireRead(): boolean {
    if (this.options.requireReadBeforeWrite !== undefined) return this.options.requireReadBeforeWrite;
    return this.options.readGate !== undefined;
  }

  private runOps(base: ContinuationModuleSnapshot, ops: readonly StagedOp[]): ApplyRun {
    const snapshot = cloneModuleSnapshot(base);
    const maps = new Map<string, Map<string, Rec>>();
    for (const module of WRITABLE_MODULES) {
      const map = new Map<string, Rec>();
      for (const entry of moduleArray(snapshot, module)) {
        map.set(strField(entry, 'id'), entry);
      }
      maps.set(module, map);
    }
    const errors: TransactionOpError[] = [];
    const affected = new Map<string, Set<string>>();
    const noteAffected = (module: string, id: string): void => {
      let set = affected.get(module);
      if (!set) {
        set = new Set<string>();
        affected.set(module, set);
      }
      set.add(id);
    };
    const ctx: NormalizeContext = {
      mode: 'upsert',
      settledIndex: this.settledIndex(),
      now: this.now(),
      ...(this.options.allowedEvidenceIndexes ? { allowedEvidenceIndexes: this.options.allowedEvidenceIndexes } : {}),
    };
    const allowedWrites = this.options.allowedWrites ? new Set(this.options.allowedWrites) : null;

    for (const op of ops) {
      try {
        if (op.type === 'userRequirements') {
          if (allowedWrites && !allowedWrites.has('userRequirements')) {
            fail('userRequirements', undefined, 'userRequirements', '未授权写入模块：userRequirements', 'WRITE_NOT_ALLOWED');
          }
          if (this.requireRead() && this.options.readGate && !this.options.readGate.hasRead('userRequirements')) {
            fail('userRequirements', undefined, 'userRequirements', '写入 userRequirements 前必须先 read（read-before-write 门禁）', 'READ_BEFORE_WRITE');
          }
          snapshot.userRequirements = [...op.values];
          noteAffected('userRequirements', 'userRequirements');
          continue;
        }
        const module = op.module;
        if (allowedWrites && !allowedWrites.has(module)) {
          fail(module, op.id, module, `未授权写入模块：${module}`, 'WRITE_NOT_ALLOWED');
        }
        const map = maps.get(module)!;
        const existing = map.get(op.id) ?? null;
        const needsRead = op.type === 'patch' || op.type === 'retire' || existing !== null;
        if (needsRead && this.requireRead() && this.options.readGate && !this.options.readGate.hasReadEntry(module, op.id)) {
          fail(module, op.id, module, `写入 ${module}:${op.id} 前必须先经 read 取得该条目（read-before-write 门禁）`, 'READ_BEFORE_WRITE');
        }
        if (op.type === 'upsert') {
          const normalized = normalizeEntry(module, op.entry, existing, { ...ctx, mode: 'upsert' });
          map.set(op.id, normalized);
          noteAffected(module, op.id);
        } else if (op.type === 'patch') {
          if (!existing) fail(module, op.id, module, `patch 的${module}条目不存在：${op.id}`);
          if (existing['retired'] === true) {
            fail(module, op.id, module, `${module} 条目 ${op.id} 已退役，不可 patch；需要恢复请用 upsert 重新登记`);
          }
          const merged: Rec = { ...existing, ...op.patch, id: op.id };
          // Upstream infoGap repair: explicit unrevealed downgrade without a
          // revealIndex key deterministically clears the stale index.
          if (module === 'infoGap' && op.patch['revealStatus'] === 'unrevealed'
            && !Object.prototype.hasOwnProperty.call(op.patch, 'revealIndex')) {
            merged['revealIndex'] = null;
          }
          const normalized = normalizeEntry(module, merged, existing, { ...ctx, mode: 'patch' });
          map.set(op.id, normalized);
          noteAffected(module, op.id);
        } else {
          if (!existing) fail(module, op.id, module, `retire 的${module}条目不存在：${op.id}`);
          const reason = op.reason.trim();
          if (!reason) fail(module, op.id, 'reason', `retire ${module} 条目 ${op.id} 必须给出理由`);
          if (module === 'constraints') {
            map.delete(op.id); // constraint registration semantics: retire removes
          } else {
            map.set(op.id, {
              ...existing,
              retired: true,
              retiredReason: reason,
              ...(module === 'hooks' ? { updatedIndex: ctx.settledIndex } : {}),
            });
          }
          noteAffected(module, op.id);
        }
      } catch (error) {
        if (error instanceof OpFailure) {
          errors.push({
            module: error.module,
            ...(error.id !== undefined ? { id: error.id } : {}),
            path: error.path,
            code: error.code,
            message: error.message,
          });
        } else {
          throw error;
        }
      }
    }

    // Materialize module arrays back onto the cloned snapshot.
    const view = snapshot as unknown as Record<string, unknown>;
    const storyArcTouched = ops.some((op): boolean => op.type !== 'userRequirements' && op.module === 'storyArc');
    for (const module of WRITABLE_MODULES) {
      const entries = Array.from(maps.get(module)!.values());
      view[module] = entries;
      if (module === 'storyArc' && storyArcTouched) {
        try {
          assertSingleActiveStory(entries);
        } catch (error) {
          if (error instanceof OpFailure) {
            errors.push({ module: error.module, path: error.path, code: error.code, message: error.message });
          } else {
            throw error;
          }
        }
      }
    }
    return { snapshot, errors, affected };
  }

  private applyStaged(options: CommitOptions): AgentWriteCommitResult {
    const isolate = options.isolateViolations === true;
    const now = this.now();
    const touched = this.touchedModules();
    if (touched.length === 0) {
      return {
        snapshot: this.source,
        appliedModules: [],
        pendingFixes: this.source.pendingFixes,
        errors: [],
        sqlStatements: [],
      };
    }
    const agentName = options.agentName ?? this.options.agentName ?? '';

    if (!isolate) {
      const revisionErrors = this.revisionErrors(touched);
      const run = this.runOps(this.source, this.staged);
      const errors = [...revisionErrors, ...run.errors];
      if (errors.length > 0) throw new AgentWriteTransactionError(errors);
      const snapshot = run.snapshot;
      const revisions: ModuleRevisions = { ...snapshot.revisions };
      for (const module of touched) {
        revisions[module as ModuleRevisionKey] += 1;
      }
      snapshot.revisions = revisions;
      snapshot.updatedAt = now;
      snapshot.pendingFixes = snapshot.pendingFixes.filter(
        (fix): boolean => !touched.includes(fix.module),
      );
      return {
        snapshot,
        appliedModules: touched,
        pendingFixes: snapshot.pendingFixes,
        errors: [],
        sqlStatements: buildSqlStatements(snapshot, run.affected),
      };
    }

    // Fault-isolated commit (upstream parity): per-module groups.
    let snapshot = cloneModuleSnapshot(this.source);
    const pending: PendingFix[] = cloneJson(this.source.pendingFixes);
    const applied: string[] = [];
    const allErrors: TransactionOpError[] = [];
    const affected = new Map<string, Set<string>>();
    const grouped = new Map<string, StagedOp[]>();
    for (const op of this.staged) {
      const module = op.type === 'userRequirements' ? 'userRequirements' : op.module;
      const list = grouped.get(module) ?? [];
      list.push(op);
      grouped.set(module, list);
    }
    for (const [module, ops] of grouped.entries()) {
      const revisionError = this.revisionErrors([module]);
      const run = revisionError.length ? null : this.runOps(snapshot, ops);
      const groupErrors: TransactionOpError[] = run ? [...run.errors] : revisionError;
      if (!run || groupErrors.length > 0) {
        allErrors.push(...groupErrors);
        const firstMessage = groupErrors[0]?.message ?? 'transaction rejected';
        for (const err of groupErrors) {
          options.onViolation?.(err.message, { module, id: err.id, path: err.path, code: err.code });
        }
        if ((WRITABLE_MODULES as readonly string[]).includes(module)) {
          this.recordPendingFix(pending, module as WritableModule, agentName, groupErrors, now);
        }
        void firstMessage;
        continue;
      }
      snapshot = run.snapshot;
      snapshot.revisions = { ...snapshot.revisions, [module]: (snapshot.revisions[module as ModuleRevisionKey] ?? 0) + 1 };
      for (let i = pending.length - 1; i >= 0; i -= 1) {
        if (pending[i]?.module === module) pending.splice(i, 1);
      }
      applied.push(module);
      for (const [mod, ids] of run.affected.entries()) {
        const set = affected.get(mod) ?? new Set<string>();
        for (const id of ids) set.add(id);
        affected.set(mod, set);
      }
    }
    snapshot.pendingFixes = pending;
    if (applied.length > 0) snapshot.updatedAt = now;
    return {
      snapshot,
      appliedModules: applied,
      pendingFixes: pending,
      errors: allErrors,
      sqlStatements: buildSqlStatements(snapshot, affected),
    };
  }

  private recordPendingFix(
    pending: PendingFix[],
    module: WritableModule,
    agentName: string,
    errors: readonly TransactionOpError[],
    now: number,
  ): void {
    const settled = this.settledIndex();
    const violations = errors.map((e): PendingFixViolation => ({ path: e.path, message: e.message }));
    const lastError = errors[0]?.message ?? 'transaction rejected';
    const found = pending.findIndex((fix): boolean => fix.module === module);
    if (found >= 0) {
      const prev = pending[found]!;
      pending[found] = {
        ...prev,
        agentName: agentName || prev.agentName,
        violations,
        attempts: prev.attempts + 1,
        lastError,
        completion: prev.acceptedKeys.length ? 'partial' : 'failed',
        rangeEndIndex: Math.max(prev.rangeEndIndex, settled),
        updatedAt: now,
      };
      return;
    }
    pending.push({
      module,
      agentName,
      violations,
      attempts: 1,
      firstFailedAtIndex: settled,
      lastError,
      source: 'transaction_rejected',
      completion: 'failed',
      rangeStartIndex: settled,
      rangeEndIndex: settled,
      acceptedKeys: [],
      createdAt: now,
      updatedAt: now,
    });
  }
}

/** Builds mod_<module> upsert + module_meta revision statements for a commit. */
export function buildSqlStatements(
  snapshot: ContinuationModuleSnapshot,
  affected: ReadonlyMap<string, ReadonlySet<string>>,
): SqlStatement[] {
  const statements: SqlStatement[] = [];
  const view = snapshot as unknown as Record<string, unknown>;
  for (const [module, ids] of affected.entries()) {
    if (module === 'userRequirements') {
      statements.push({
        sql: 'INSERT INTO module_singleton (module, payload) VALUES (?, ?) '
          + 'ON CONFLICT(module) DO UPDATE SET payload = excluded.payload',
        params: ['userRequirements', JSON.stringify(snapshot.userRequirements)],
      });
      statements.push({
        sql: 'INSERT INTO module_meta (module, revision) VALUES (?, ?) '
          + 'ON CONFLICT(module) DO UPDATE SET revision = excluded.revision',
        params: ['userRequirements', snapshot.revisions.userRequirements],
      });
      continue;
    }
    const entries = (view[module] as Array<Record<string, unknown>> | undefined) ?? [];
    const byId = new Map(entries.map((e): readonly [string, Record<string, unknown>] => [strField(e, 'id'), e]));
    for (const id of ids) {
      const entry = byId.get(id);
      if (entry) {
        statements.push({
          sql: `INSERT INTO mod_${module} (id, payload) VALUES (?, ?) `
            + 'ON CONFLICT(id) DO UPDATE SET payload = excluded.payload',
          params: [id, JSON.stringify(entry)],
        });
      } else {
        statements.push({ sql: `DELETE FROM mod_${module} WHERE id = ?`, params: [id] });
      }
    }
    statements.push({
      sql: 'INSERT INTO module_meta (module, revision) VALUES (?, ?) '
        + 'ON CONFLICT(module) DO UPDATE SET revision = excluded.revision',
      params: [module, snapshot.revisions[module as WritableModule]],
    });
  }
  return statements;
}

// ─── Functional delta entry points (upstream parity) ────────────────────────

export type HookDeltaItem = Partial<HookEntry> & { readonly id: string; readonly action?: 'upsert' | 'retire'; readonly reason?: string };
export type InfoGapDeltaItem = Partial<InfoGapEntry> & { readonly id: string; readonly action?: 'upsert' | 'retire'; readonly reason?: string };
export type StoryArcDeltaItem = Partial<StoryArcEntry> & { readonly id: string; readonly action?: 'upsert' | 'retire'; readonly reason?: string };
export type ChronologyDeltaItem = Partial<ChronologyEntry> & { readonly id: string; readonly action?: 'upsert' | 'retire'; readonly reason?: string };
export type WebRefDeltaItem = Partial<WebRefEntry> & { readonly id?: string; readonly action?: 'upsert' | 'retire'; readonly reason?: string };

export interface AgentModuleDelta {
  readonly hooks?: readonly HookDeltaItem[];
  readonly hookPatches?: ReadonlyArray<Partial<HookEntry> & { readonly id: string }>;
  readonly infoGap?: readonly InfoGapDeltaItem[];
  readonly infoGapPatches?: ReadonlyArray<Partial<InfoGapEntry> & { readonly id: string }>;
  readonly storyArc?: readonly StoryArcDeltaItem[];
  readonly storyArcPatches?: ReadonlyArray<Partial<StoryArcEntry> & { readonly id: string }>;
  readonly chronology?: readonly ChronologyDeltaItem[];
  readonly chronologyPatches?: ReadonlyArray<Partial<ChronologyEntry> & { readonly id: string }>;
  readonly expectedRevisions?: Partial<Record<ModuleRevisionKey, number>>;
}

export interface ApplyModuleDeltaOptions {
  readonly allowedWrites?: readonly string[];
  readonly settledIndex?: number;
  readonly allowedEvidenceIndexes?: ReadonlySet<number>;
  readonly isolateViolations?: boolean;
  readonly onViolation?: (message: string, details?: Record<string, unknown>) => void;
  readonly agentName?: string;
  readonly now?: () => number;
  readonly readGate?: AgentReadGate;
  readonly requireReadBeforeWrite?: boolean;
}

function stageDeltaItems<M extends WritableModule>(
  tx: AgentWriteTransaction,
  module: M,
  items: ReadonlyArray<Partial<ModuleEntryMap[M]> & { readonly id: string; readonly action?: 'upsert' | 'retire'; readonly reason?: string }> | undefined,
): void {
  for (const item of items ?? []) {
    if (item.action === 'retire') {
      tx.stageRetire(module, item.id, item.reason ?? '');
    } else {
      tx.stageUpsert(module, item as ModuleEntryMap[M]);
    }
  }
}

/**
 * Applies a sub-agent style delta ({upserts + patches + expectedRevisions})
 * atomically. Strict by default (any violation throws, nothing changes);
 * `isolateViolations` commits the clean modules and records pending fixes.
 */
export function applyAgentModuleDelta(
  snapshot: ContinuationModuleSnapshot,
  delta: AgentModuleDelta,
  options: ApplyModuleDeltaOptions = {},
): AgentWriteCommitResult {
  const tx = new AgentWriteTransaction(snapshot, {
    ...(options.allowedWrites ? { allowedWrites: options.allowedWrites } : {}),
    ...(options.allowedEvidenceIndexes ? { allowedEvidenceIndexes: options.allowedEvidenceIndexes } : {}),
    ...(options.settledIndex !== undefined ? { settledIndex: options.settledIndex } : {}),
    ...(delta.expectedRevisions ? { expectedRevisions: delta.expectedRevisions } : {}),
    ...(options.readGate ? { readGate: options.readGate } : {}),
    ...(options.requireReadBeforeWrite !== undefined ? { requireReadBeforeWrite: options.requireReadBeforeWrite } : {}),
    ...(options.agentName ? { agentName: options.agentName } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  stageDeltaItems(tx, 'hooks', delta.hooks);
  for (const patch of delta.hookPatches ?? []) tx.stagePatch('hooks', patch);
  stageDeltaItems(tx, 'infoGap', delta.infoGap);
  for (const patch of delta.infoGapPatches ?? []) tx.stagePatch('infoGap', patch);
  stageDeltaItems(tx, 'storyArc', delta.storyArc);
  for (const patch of delta.storyArcPatches ?? []) tx.stagePatch('storyArc', patch);
  stageDeltaItems(tx, 'chronology', delta.chronology);
  for (const patch of delta.chronologyPatches ?? []) tx.stagePatch('chronology', patch);
  return tx.commitSync({
    ...(options.isolateViolations !== undefined ? { isolateViolations: options.isolateViolations } : {}),
    ...(options.onViolation ? { onViolation: options.onViolation } : {}),
    ...(options.agentName ? { agentName: options.agentName } : {}),
  });
}

/** Next free `WR-###` web-ref id (upstream parity). */
export function nextWebRefId(existing: readonly WebRefEntry[], taken: ReadonlySet<string> = new Set()): string {
  let max = 0;
  for (const id of [...existing.map((e): string => e.id), ...Array.from(taken)]) {
    const matched = /^WR-(\d+)$/.exec(id);
    if (matched?.[1]) max = Math.max(max, Number.parseInt(matched[1], 10));
  }
  return `WR-${String(max + 1).padStart(3, '0')}`;
}

/**
 * Applies a web-researcher delta: missing ids are auto-assigned (`WR-###`),
 * retire needs a reason, patches keep the fetched-at timestamp unless the
 * source row is refreshed. Strict atomic; expectedRevision guards races.
 */
export function applyWebRefsDelta(
  snapshot: ContinuationModuleSnapshot,
  items: readonly WebRefDeltaItem[],
  patches: ReadonlyArray<Partial<WebRefEntry> & { readonly id: string }> = [],
  options: { readonly expectedRevision?: number; readonly now?: number } = {},
): AgentWriteCommitResult {
  const tx = new AgentWriteTransaction(snapshot, {
    settledIndex: snapshot.settledThroughIndex,
    ...(options.now !== undefined ? { now: (): number => options.now as number } : {}),
    ...(options.expectedRevision !== undefined ? { expectedRevisions: { webRefs: options.expectedRevision } } : {}),
  });
  const taken = new Set<string>();
  const knownIds = new Set(snapshot.webRefs.map((e): string => e.id));
  for (const item of items) {
    if (item.action === 'retire') {
      tx.stageRetire('webRefs', item.id ?? '', item.reason ?? '');
      continue;
    }
    const id = (item.id?.trim()) || nextWebRefId(snapshot.webRefs, taken);
    taken.add(id);
    knownIds.add(id);
    tx.stageUpsert('webRefs', { ...(item as WebRefEntry), id });
  }
  for (const patch of patches) tx.stagePatch('webRefs', patch);
  return tx.commitSync();
}

/**
 * Registers/retires long-term constraints (main-agent adjudication only).
 * Incremental semantics: missing texts are added (duplicate registration is
 * idempotent), retire keys must exactly match an id or the full text, and
 * omitting an existing constraint never deletes it.
 */
export function applyConstraintRegistration(
  snapshot: ContinuationModuleSnapshot,
  add: readonly string[],
  retire: readonly string[],
  settledIndex: number,
  options: { readonly now?: number } = {},
): AgentWriteCommitResult {
  const tx = new AgentWriteTransaction(snapshot, {
    settledIndex,
    requireReadBeforeWrite: false,
    ...(options.now !== undefined ? { now: (): number => options.now as number } : {}),
  });
  const retireKeys = Array.from(new Set(retire.map((t): string => t.trim()).filter((t): boolean => t.length > 0)));
  const failures: TransactionOpError[] = [];
  const byKey = new Map<string, ConstraintEntry>();
  for (const entry of snapshot.constraints) {
    byKey.set(entry.id, entry);
    byKey.set(entry.text, entry);
  }
  const retiredIds = new Set<string>();
  for (const key of retireKeys) {
    const matched = byKey.get(key);
    if (!matched) {
      const active = snapshot.constraints.map((c): string => `${c.id}：${c.text}`).join('；') || '（当前没有任何活跃约束）';
      failures.push({
        module: 'constraints', id: key, path: 'constraints', code: 'VALIDATION',
        message: `retire 的约束不存在：「${key}」。retire 必须精确引用活跃条目的 id 或原文。当前活跃约束：${active}`,
      });
    } else {
      retiredIds.add(matched.id);
    }
  }
  if (failures.length) throw new AgentWriteTransactionError(failures);
  const remaining = snapshot.constraints.filter((c): boolean => !retiredIds.has(c.id));
  const existingTexts = new Set(remaining.map((c): string => c.text));
  const addTexts: string[] = [];
  for (const raw of add) {
    const text = raw.trim();
    if (!text || existingTexts.has(text)) continue;
    existingTexts.add(text);
    addTexts.push(text);
  }
  if (retiredIds.size === 0 && addTexts.length === 0) {
    return { snapshot, appliedModules: [], pendingFixes: snapshot.pendingFixes, errors: [], sqlStatements: [] };
  }
  const nextRevision = snapshot.revisions.constraints + 1;
  addTexts.forEach((text, order): void => {
    tx.stageUpsert('constraints', {
      id: `C${String(nextRevision).padStart(2, '0')}-${order + 1}`,
      text,
      reason: '主 Agent 本轮裁决登记',
      createdIndex: settledIndex,
    });
  });
  for (const id of retiredIds) tx.stageRetire('constraints', id, '主 Agent 本轮裁决废除');
  return tx.commitSync();
}

// ─── Corpus search (structured, scored) ─────────────────────────────────────

export type ContinuationSearchScope = 'materials' | 'tables' | 'chat' | 'modules' | 'story' | 'outline' | 'worldbook';

export interface CorpusMaterial {
  readonly id: string;
  readonly moduleKey?: string;
  readonly title?: string;
  readonly content: string;
}

export interface CorpusTableSheet {
  readonly name: string;
  /** Header row first (upstream `content[0]` is the header). */
  readonly content?: readonly (readonly unknown[])[];
  readonly rows?: readonly (readonly unknown[])[];
}

export interface CorpusChatMessage {
  readonly index?: number;
  readonly role?: string;
  readonly text?: string;
  readonly content?: string;
}

export interface CorpusStoryFloor {
  readonly index: number;
  readonly text: string;
}

export interface CorpusModules {
  readonly hooks?: readonly HookEntry[];
  readonly infoGap?: readonly InfoGapEntry[];
  readonly constraints?: readonly ConstraintEntry[];
  readonly storyArc?: readonly StoryArcEntry[];
  readonly chronology?: readonly ChronologyEntry[];
  readonly webRefs?: readonly WebRefEntry[];
}

export interface CorpusOutline {
  readonly title?: string;
  readonly goal?: string;
  readonly beats?: readonly string[];
  readonly text?: string;
}

export interface CorpusWorldbookEntry {
  readonly bookName: string;
  readonly uid: number | string;
  readonly title: string;
  readonly keys?: readonly string[];
  readonly content: string;
}

export interface ContinuationCorpus {
  readonly materials?: readonly CorpusMaterial[];
  readonly tables?: readonly CorpusTableSheet[];
  readonly chatHistory?: readonly CorpusChatMessage[];
  readonly storyFloors?: readonly CorpusStoryFloor[];
  readonly modules?: CorpusModules;
  readonly outline?: CorpusOutline;
  readonly worldbook?: readonly CorpusWorldbookEntry[];
}

export interface ContinuationSearchHit {
  readonly scope: ContinuationSearchScope;
  readonly label: string;
  readonly address: string;
  readonly snippet: string;
  readonly score: number;
  readonly matchCount: number;
}

export interface ContinuationSearchResult {
  readonly query: string;
  readonly hits: readonly ContinuationSearchHit[];
  readonly truncated: boolean;
  readonly rejected?: { readonly code: string; readonly message: string };
}

export interface SearchContinuationCorpusOptions {
  readonly scopes?: readonly ContinuationSearchScope[];
  readonly isRegex?: boolean;
  readonly maxResults?: number;
  readonly maxTotalChars?: number;
  readonly caseSensitive?: boolean;
  readonly maxSnippetChars?: number;
}

const SEARCH_SNIPPET_LIMIT = 300;
const SEARCH_TOTAL_CHAR_BUDGET = 20000;
const SEARCH_HIT_OVERHEAD = 60;
const SEARCH_REGEX_MAX_LENGTH = 300;
const SEARCH_REGEX_TIME_BUDGET_MS = 1500;
const SEARCH_REGEX_LINE_CAP = 8000;

/** Escapes a literal query for use as a RegExp source. */
export function escapeRegExpLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Centered-window snippet around a match (upstream `createAgentMatchSnippet` parity). */
export function createSearchSnippet(line: string, matchStart: number, matchLength: number, limit = SEARCH_SNIPPET_LIMIT): string {
  if (line.length <= limit) return line;
  const start = Math.max(0, matchStart);
  const end = Math.max(start, start + Math.max(0, matchLength));
  const half = Math.floor(limit / 2);
  let windowStart = Math.max(0, start - half);
  let windowEnd = windowStart + limit;
  if (windowEnd < end) {
    windowEnd = Math.min(line.length, end + half);
    windowStart = Math.max(0, windowEnd - limit);
  }
  if (windowEnd > line.length) {
    windowEnd = line.length;
    windowStart = Math.max(0, windowEnd - limit);
  }
  let snippet = line.slice(windowStart, windowEnd);
  if (windowStart > 0) snippet = `…${snippet}`;
  if (windowEnd < line.length) snippet = `${snippet}…`;
  return snippet;
}

function redosQuantifierEndAt(pattern: string, j: number): number | null {
  const c = pattern[j];
  if (c === '*' || c === '+') return j + 1 + (pattern[j + 1] === '?' ? 1 : 0);
  if (c === '{') {
    const m = /^\{\d+(,\d*)?\}\??/.exec(pattern.slice(j));
    if (m && (!m[1] || m[1].includes(','))) return j + m[0].length;
  }
  return null;
}

/**
 * Conservative catastrophic-backtracking heuristic: rejects nested quantifiers
 * (`(a+)+`, `((a)+)+`, `(a|a)+`, …). Model-produced patterns against user
 * content are a prompt-injection DoS vector, so refusal beats execution.
 */
export function hasReDoSRisk(pattern: string): boolean {
  const marks: boolean[] = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i] ?? '';
    if (c === '\\') { i += 1; continue; }
    if (inClass) { if (c === ']') inClass = false; continue; }
    if (c === '[') { inClass = true; continue; }
    if (c === '(') { marks.push(false); continue; }
    if (c === ')') {
      if (marks.length === 0) break;
      const inner = marks.pop() ?? false;
      const quantEnd = redosQuantifierEndAt(pattern, i + 1);
      if (quantEnd !== null) {
        if (inner) return true;
        if (marks.length) marks[marks.length - 1] = true;
        i = quantEnd - 1;
      } else if (marks.length) {
        marks[marks.length - 1] = marks[marks.length - 1] || inner;
      }
      continue;
    }
    if (marks.length === 0) continue;
    if (c === '*' || c === '+') { marks[marks.length - 1] = true; continue; }
    if (c === '{') {
      const m = /^\{\d+,\d*\}/.exec(pattern.slice(i));
      if (m) { marks[marks.length - 1] = true; i += m[0].length - 1; }
    }
  }
  return /\(([^()|]*)\|\1\)\s*(?:[+*]|\{\d+,\s*\})/.test(pattern);
}

interface SearchLine {
  readonly scope: ContinuationSearchScope;
  readonly label: string;
  readonly address: string;
  readonly text: string;
}

function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

const MODULE_ADDRESS_PREFIX: Record<WritableModule, string> = {
  hooks: '$HOOKS_LEDGER',
  infoGap: '$INFO_GAP',
  constraints: '$ACTIVE_CONSTRAINTS',
  storyArc: '$STORY_ARC',
  chronology: '$CHRONOLOGY',
  webRefs: '$WEB_REFS',
};

function moduleEntryText(module: WritableModule, entry: Record<string, unknown>): string {
  const parts: string[] = [];
  const push = (field: string): void => {
    const value = entry[field];
    if (typeof value === 'string' && value.trim()) parts.push(value.trim());
    else if (typeof value === 'number' || typeof value === 'boolean') parts.push(String(value));
    else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && item.trim()) parts.push(item.trim());
        else if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          parts.push(`${String(rec['name'] ?? '')}=${String(rec['knows'] ?? '')}`);
        } else if (typeof item === 'number') {
          parts.push(String(item));
        }
      }
    }
  };
  switch (module) {
    case 'hooks':
      push('summary'); push('plannedPayoff'); push('retiredReason'); break;
    case 'infoGap':
      push('topic'); push('objectiveFact'); push('readerKnown'); push('characterKnowledge'); break;
    case 'constraints':
      push('text'); push('reason'); break;
    case 'storyArc':
      push('title'); push('direction'); push('escalation'); push('withheld'); push('status'); break;
    case 'chronology':
      push('anchor'); push('elapsed'); push('precision'); push('transition'); push('evidenceIndexes'); break;
    case 'webRefs':
      push('title'); push('brief'); push('tags'); push('summary'); break;
  }
  return parts.join('｜');
}

function collectSearchLines(corpus: ContinuationCorpus, scopes: readonly ContinuationSearchScope[]): SearchLine[] {
  const lines: SearchLine[] = [];
  for (const scope of scopes) {
    switch (scope) {
      case 'materials': {
        for (const material of corpus.materials ?? []) {
          const label = `${material.moduleKey ?? 'material'} ${material.title ?? material.id}`.trim();
          const address = `$MATERIAL:${material.id}`;
          for (const text of splitLines(material.content)) {
            lines.push({ scope, label, address, text });
          }
        }
        break;
      }
      case 'tables': {
        for (const sheet of corpus.tables ?? []) {
          const name = sheet.name.trim();
          if (!name) continue;
          const rows = sheet.content ?? sheet.rows ?? [];
          if (!Array.isArray(rows[0])) continue;
          rows.slice(1).forEach((row, rowIndex): void => {
            const rowNumber = rowIndex + 1;
            lines.push({
              scope,
              label: `${name} 第${rowNumber}行`,
              address: `$TABLE:${name}:${rowNumber}-${rowNumber}`,
              text: row.map((cell): string => String(cell ?? '').trim()).join(' | '),
            });
          });
        }
        break;
      }
      case 'chat': {
        (corpus.chatHistory ?? []).forEach((message, position): void => {
          const index = message.index ?? position;
          const text = message.text ?? message.content ?? '';
          const label = `聊天 ${index}${message.role ? ` ${message.role}` : ''}`;
          for (const line of splitLines(text)) {
            lines.push({ scope, label, address: `$CHAT:${index}`, text: line });
          }
        });
        break;
      }
      case 'story': {
        for (const floor of corpus.storyFloors ?? []) {
          splitLines(floor.text).forEach((text, lineIndex): void => {
            lines.push({
              scope,
              label: `楼层${floor.index} 第${lineIndex + 1}行`,
              address: `$STORY_RANGE:${floor.index}-${floor.index}`,
              text,
            });
          });
        }
        break;
      }
      case 'modules': {
        const modules = corpus.modules;
        if (!modules) break;
        for (const module of WRITABLE_MODULES) {
          const entries = (modules[module] ?? []) as unknown as Array<Record<string, unknown>>;
          for (const entry of entries) {
            const id = String(entry['id'] ?? '');
            const retired = entry['retired'] === true;
            lines.push({
              scope,
              label: `${module}[${id}]${retired ? '（已退役）' : ''}`,
              address: `${MODULE_ADDRESS_PREFIX[module]}:${id}`,
              text: moduleEntryText(module, entry),
            });
          }
        }
        break;
      }
      case 'outline': {
        const outline = corpus.outline;
        if (!outline) break;
        if (outline.title || outline.goal) {
          lines.push({ scope, label: '大纲', address: '$OUTLINE_WINDOW', text: `${outline.title ?? ''}｜${outline.goal ?? ''}` });
        }
        for (const beat of outline.beats ?? []) {
          lines.push({ scope, label: '大纲节拍', address: '$OUTLINE_WINDOW', text: beat });
        }
        if (outline.text) {
          for (const text of splitLines(outline.text)) {
            lines.push({ scope, label: '大纲', address: '$OUTLINE_WINDOW', text });
          }
        }
        break;
      }
      case 'worldbook': {
        for (const entry of corpus.worldbook ?? []) {
          const address = `$WORLDBOOK:${entry.bookName}:${entry.uid}`;
          lines.push({
            scope,
            label: `世界书「${entry.bookName}」${entry.title}（标题/关键词）`,
            address,
            text: `${entry.title}｜${(entry.keys ?? []).join('、')}`,
          });
          splitLines(entry.content).forEach((text, lineIndex): void => {
            lines.push({ scope, label: `世界书「${entry.bookName}」${entry.title} 第${lineIndex + 1}行`, address, text });
          });
        }
        break;
      }
    }
  }
  return lines;
}

function countMatches(text: string, regex: RegExp): { count: number; firstIndex: number; firstLength: number } {
  let count = 0;
  let firstIndex = -1;
  let firstLength = 0;
  regex.lastIndex = 0;
  let match = regex.exec(text);
  while (match !== null && count < 50) {
    if (firstIndex < 0) {
      firstIndex = match.index;
      firstLength = match[0].length;
    }
    count += 1;
    if (match[0].length === 0) regex.lastIndex = match.index + 1;
    match = regex.exec(text);
  }
  return { count, firstIndex, firstLength };
}

/**
 * Structured, scored corpus search. Literal queries are regex-escaped;
 * regex queries pass length + ReDoS guards and a wall-clock budget.
 * Hits carry a snippet centered on the first match and a score
 * (`matchCount × 10` + label-match bonus), sorted desc (stable by corpus
 * order for ties). Rejections return `{ rejected }` instead of throwing.
 */
export function searchContinuationCorpus(
  corpus: ContinuationCorpus,
  query: string,
  options: SearchContinuationCorpusOptions = {},
): ContinuationSearchResult {
  const trimmedQuery = query.trim();
  const reject = (code: string, message: string): ContinuationSearchResult => ({
    query: trimmedQuery,
    hits: [],
    truncated: false,
    rejected: { code, message },
  });
  if (!trimmedQuery) return reject('EMPTY_QUERY', '搜索关键词为空，已拒绝执行。');
  const isRegex = options.isRegex === true;
  if (isRegex && trimmedQuery.length > SEARCH_REGEX_MAX_LENGTH) {
    return reject('REGEX_TOO_LONG', `搜索正则过长（${trimmedQuery.length} > ${SEARCH_REGEX_MAX_LENGTH} 字符），已拒绝执行。请精简正则，或拆分为多次搜索。`);
  }
  if (isRegex && hasReDoSRisk(trimmedQuery)) {
    return reject('REGEX_REDOS_RISK', `搜索正则「${trimmedQuery}」含嵌套量词或重复交替，可能触发灾难性回溯并卡死界面，已拒绝执行。请改写为不含嵌套量词的形式，或去掉 isRegex 按字面关键词搜索。`);
  }
  let regex: RegExp;
  try {
    const source = isRegex ? trimmedQuery : escapeRegExpLiteral(trimmedQuery);
    regex = new RegExp(source, options.caseSensitive ? 'g' : 'gi');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return reject('REGEX_COMPILE_FAILED', `搜索正则「${trimmedQuery}」编译失败：${detail}。请修正正则，或去掉 isRegex 按字面关键词搜索。`);
  }

  const scopes = options.scopes && options.scopes.length ? options.scopes : (['materials', 'tables', 'chat'] as const);
  const maxResults = Math.max(1, Math.floor(options.maxResults ?? 50));
  const maxTotalChars = Math.max(256, Math.floor(options.maxTotalChars ?? SEARCH_TOTAL_CHAR_BUDGET));
  const snippetLimit = Math.max(20, Math.floor(options.maxSnippetChars ?? SEARCH_SNIPPET_LIMIT));
  const literalLower = trimmedQuery.toLowerCase();

  interface ScoredHit extends ContinuationSearchHit { readonly seq: number }
  const hits: ScoredHit[] = [];
  let budget = maxTotalChars;
  let truncated = false;
  const startedAtMs = Date.now();
  let seq = 0;
  for (const line of collectSearchLines(corpus, scopes)) {
    if (budget <= 0) { truncated = true; break; }
    if (isRegex && Date.now() - startedAtMs > SEARCH_REGEX_TIME_BUDGET_MS) { truncated = true; break; }
    const execText = isRegex && line.text.length > SEARCH_REGEX_LINE_CAP
      ? line.text.slice(0, SEARCH_REGEX_LINE_CAP)
      : line.text;
    const { count, firstIndex, firstLength } = countMatches(execText, regex);
    if (count === 0 || firstIndex < 0) continue;
    const snippet = createSearchSnippet(line.text, firstIndex, firstLength, snippetLimit);
    const cost = snippet.length + line.label.length + line.address.length + SEARCH_HIT_OVERHEAD;
    if (budget - cost < 0) { truncated = true; break; }
    budget -= cost;
    const labelBonus = !isRegex && line.label.toLowerCase().includes(literalLower) ? 3 : 0;
    hits.push({
      scope: line.scope,
      label: line.label,
      address: line.address,
      snippet,
      score: count * 10 + labelBonus,
      matchCount: count,
      seq,
    });
    seq += 1;
  }
  hits.sort((a, b): number => (b.score - a.score) || (a.seq - b.seq));
  const sliced = hits.slice(0, maxResults);
  if (hits.length > maxResults) truncated = true;
  return {
    query: trimmedQuery,
    hits: sliced.map(({ seq: _seq, ...hit }): ContinuationSearchHit => hit),
    truncated,
  };
}
