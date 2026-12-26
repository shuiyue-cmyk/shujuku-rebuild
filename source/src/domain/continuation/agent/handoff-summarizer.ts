/**
 * domain/continuation/agent/handoff-summarizer.ts — V2 semantic handoff ledger
 * (Wave 8A-2, port of upstream `agent-handoff-summarizer.ts` @ d681465c).
 *
 * Provides:
 * - `ContinuationHandoffLedgerV2`: structured continuity state (active plotlines,
 *   unresolved foreshadowing/伏笔， info-gaps/信息差， chronology/年代学， completed
 *   beats, next-stage constraints, decisions, blockers, read keys, recent turns).
 * - Deterministic structured extraction/merge from conversation messages
 *   (`buildDeterministicHandoffLedger` / `mergeHandoffLedgers`) — no AI call.
 * - AI-assisted `summarizeStageHandoffV2(aiGateway, ...)` over the deterministic
 *   ledger with graceful degradation: AI failure (incl. internal abort/timeout)
 *   falls back to the deterministic ledger; only caller cancellation
 *   (`signal.aborted`) and stale-lease errors propagate.
 * - Token-counting primitives (`TokenCounter`, CJK/ASCII fallback estimator) so
 *   this module stays dependency-free; `history-compactor.ts` re-exports them.
 *
 * Zero global mutable state (all caches/ledgers are per-call/per-instance),
 * zero `any`, zero `replaceAll`, no host globals — AI access goes through the
 * injected `IAiGateway` (DI), AbortSignal is honored throughout.
 */

import type { AiChatMessage, IAiGateway } from '../../contracts';

// ─── Token counting primitives ──────────────────────────────────────────────

/** Async token counter; injected so the host tokenizer (TT) can be used when available. */
export type TokenCounter = (text: string) => Promise<number>;

/** CJK ranges where one code point is roughly one token in common tokenizers. */
function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x11ff) || // Hangul Jamo
    (cp >= 0x2e80 && cp <= 0x9fff) || // CJK radicals, kana, ideographs, …
    (cp >= 0xa960 && cp <= 0xa97f) || // Hangul Jamo Extended-A
    (cp >= 0xac00 && cp <= 0xd7af) || // Hangul syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK compatibility ideographs
    (cp >= 0xfe30 && cp <= 0xfe4f) || // CJK compatibility forms
    (cp >= 0xff00 && cp <= 0xff60) || // fullwidth forms
    (cp >= 0x20000 && cp <= 0x3fffd) // CJK extension ideographs (astral)
  );
}

/**
 * Fallback token estimator used when no host tokenizer is available.
 * CJK code points count ~1 token each; ASCII text counts ~4 chars/token
 * (0.25/char, whitespace cheaper); other symbols count 0.5. The result is
 * ceiled; empty text is 0. Deterministic and monotonic in text length.
 */
export function estimateTokensFallback(text: string): number {
  const value = String(text ?? '');
  if (!value) return 0;
  let tokens = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    if (isCjkCodePoint(cp)) {
      tokens += 1;
    } else if (cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d) {
      tokens += 0.05;
    } else if (cp >= 0x20 && cp <= 0x7e) {
      tokens += 0.25;
    } else if (cp >= 0xa0) {
      tokens += 0.5;
    }
  }
  return Math.max(0, Math.ceil(tokens));
}

/** Default `TokenCounter` backed by the CJK/ASCII fallback estimator. */
export async function countTokensWithFallback(text: string): Promise<number> {
  return estimateTokensFallback(text);
}

// ─── Source messages ────────────────────────────────────────────────────────

/** Conversation message kinds understood by the deterministic extractor. */
export type HandoffSourceMessageKind =
  | 'system'
  | 'user'
  | 'agent'
  | 'tool'
  | 'turn'
  | 'runtime'
  | 'handoff';

/**
 * Minimal structural shape the handoff extractor needs. The history
 * compactor's concrete message type is structurally compatible with this,
 * which keeps the dependency direction acyclic (compactor → summarizer).
 */
export interface HandoffSourceMessage {
  readonly kind: HandoffSourceMessageKind;
  readonly text: string;
  readonly digest: string;
  readonly turnKey: string;
  readonly readKey?: string;
}

// ─── Ledger V2 ──────────────────────────────────────────────────────────────

/** List fields carried by the V2 ledger (all `string[]`). */
export const HANDOFF_LEDGER_LIST_FIELDS = [
  'activePlotlines',
  'effectiveConstraints',
  'nextStageConstraints',
  'decisions',
  'completedBeats',
  'completedItems',
  'pendingItems',
  'unresolvedForeshadowing',
  'infoGaps',
  'chronology',
  'blockers',
  'continuityFacts',
  'readKeys',
  'recentTurns',
] as const;

export type HandoffLedgerListField = (typeof HANDOFF_LEDGER_LIST_FIELDS)[number];

/**
 * Structured V2 semantic handoff ledger. A superset of the upstream
 * `AgentHandoffSummaryStateV2` (currentGoal + the nine list fields), adding
 * the semantic story-tracking fields (plotlines, foreshadowing, info-gaps,
 * chronology, completed beats, next-stage constraints). `completedBeats`
 * mirrors `completedItems`; `nextStageConstraints` mirrors the constraints
 * carried into the next stage.
 */
export interface ContinuationHandoffLedgerV2 {
  readonly schemaVersion: 2;
  readonly currentGoal: string;
  readonly activePlotlines: string[];
  readonly effectiveConstraints: string[];
  readonly nextStageConstraints: string[];
  readonly decisions: string[];
  readonly completedBeats: string[];
  readonly completedItems: string[];
  readonly pendingItems: string[];
  readonly unresolvedForeshadowing: string[];
  readonly infoGaps: string[];
  readonly chronology: string[];
  readonly blockers: string[];
  readonly continuityFacts: string[];
  readonly readKeys: string[];
  readonly recentTurns: string[];
  readonly updatedAt: number;
}

/** Upstream-compatible alias for the ledger shape. */
export type AgentHandoffSummaryStateV2 = ContinuationHandoffLedgerV2;

/** Partial ledger as proposed by an AI semantic summary. */
export type HandoffLedgerPatch = Partial<Omit<ContinuationHandoffLedgerV2, 'schemaVersion' | 'updatedAt'>>;

/** Per-field cap applied by deterministic extraction/merge (oldest dropped). */
export const HANDOFF_LEDGER_LIST_CAP = 16;

export function createEmptyHandoffLedgerV2(updatedAt = 0): ContinuationHandoffLedgerV2 {
  return {
    schemaVersion: 2,
    currentGoal: '',
    activePlotlines: [],
    effectiveConstraints: [],
    nextStageConstraints: [],
    decisions: [],
    completedBeats: [],
    completedItems: [],
    pendingItems: [],
    unresolvedForeshadowing: [],
    infoGaps: [],
    chronology: [],
    blockers: [],
    continuityFacts: [],
    readKeys: [],
    recentTurns: [],
    updatedAt,
  };
}

export function cloneHandoffLedgerV2(ledger: ContinuationHandoffLedgerV2): ContinuationHandoffLedgerV2 {
  const copy: Record<HandoffLedgerListField, string[]> = {
    activePlotlines: [...ledger.activePlotlines],
    effectiveConstraints: [...ledger.effectiveConstraints],
    nextStageConstraints: [...ledger.nextStageConstraints],
    decisions: [...ledger.decisions],
    completedBeats: [...ledger.completedBeats],
    completedItems: [...ledger.completedItems],
    pendingItems: [...ledger.pendingItems],
    unresolvedForeshadowing: [...ledger.unresolvedForeshadowing],
    infoGaps: [...ledger.infoGaps],
    chronology: [...ledger.chronology],
    blockers: [...ledger.blockers],
    continuityFacts: [...ledger.continuityFacts],
    readKeys: [...ledger.readKeys],
    recentTurns: [...ledger.recentTurns],
  };
  return { ...ledger, ...copy };
}

// ─── Validation / normalization ─────────────────────────────────────────────

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanTextValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Trims, drops empties and de-duplicates (first occurrence wins). */
export function cleanHandoffList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const text = cleanTextValue(item);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function cappedList(value: readonly string[], cap: number): string[] {
  const cleaned = cleanHandoffList(value);
  return cleaned.length > cap ? cleaned.slice(cleaned.length - cap) : cleaned;
}

/**
 * Normalizes unknown input (parsed AI JSON, persisted payloads) into a ledger.
 * Returns `null` when a known field has the wrong type — callers treat that as
 * "invalid summary" and retry/fall back instead of trusting garbage. Unknown
 * keys are ignored; missing fields default to empty.
 */
export function normalizeHandoffLedger(value: unknown, updatedAt = 0): ContinuationHandoffLedgerV2 | null {
  if (!isRecordValue(value)) return null;
  if (value['currentGoal'] !== undefined && typeof value['currentGoal'] !== 'string') return null;
  for (const field of HANDOFF_LEDGER_LIST_FIELDS) {
    const raw = value[field];
    if (raw === undefined) continue;
    if (!Array.isArray(raw) || !raw.every((item: unknown): boolean => typeof item === 'string')) return null;
  }
  const list = (field: HandoffLedgerListField): string[] => cleanHandoffList(value[field]);
  const completedItems = list('completedItems');
  const completedBeats = cleanHandoffList([...completedItems, ...list('completedBeats')]);
  return {
    schemaVersion: 2,
    currentGoal: cleanTextValue(value['currentGoal']),
    activePlotlines: list('activePlotlines'),
    effectiveConstraints: list('effectiveConstraints'),
    nextStageConstraints: list('nextStageConstraints'),
    decisions: list('decisions'),
    completedBeats,
    completedItems,
    pendingItems: list('pendingItems'),
    unresolvedForeshadowing: list('unresolvedForeshadowing'),
    infoGaps: list('infoGaps'),
    chronology: list('chronology'),
    blockers: list('blockers'),
    continuityFacts: list('continuityFacts'),
    readKeys: list('readKeys'),
    recentTurns: list('recentTurns'),
    updatedAt: typeof value['updatedAt'] === 'number' && Number.isFinite(value['updatedAt'])
      ? (value['updatedAt'] as number)
      : updatedAt,
  };
}

/** Type guard: is `value` a complete, structurally valid V2 ledger? (all fields required — stricter than the lenient `normalizeHandoffLedger`) */
export function isContinuationHandoffLedgerV2(value: unknown): value is ContinuationHandoffLedgerV2 {
  if (!isRecordValue(value)) return false;
  if (value['schemaVersion'] !== 2) return false;
  if (typeof value['currentGoal'] !== 'string') return false;
  if (typeof value['updatedAt'] !== 'number' || !Number.isFinite(value['updatedAt'])) return false;
  return HANDOFF_LEDGER_LIST_FIELDS.every((field): boolean => {
    const raw = value[field];
    return Array.isArray(raw) && raw.every((item: unknown): boolean => typeof item === 'string');
  });
}

/** Serializes a ledger to JSON (2-space). Round-trips via `parseHandoffLedgerV2`. */
export function serializeHandoffLedgerV2(ledger: ContinuationHandoffLedgerV2): string {
  return JSON.stringify(cloneHandoffLedgerV2(ledger), null, 2);
}

/** Parses a serialized ledger; accepts a JSON string or an already-parsed object. */
export function parseHandoffLedgerV2(serialized: string | unknown): ContinuationHandoffLedgerV2 | null {
  if (typeof serialized === 'string') {
    try {
      return normalizeHandoffLedger(JSON.parse(serialized.trim()));
    } catch {
      return null;
    }
  }
  return normalizeHandoffLedger(serialized);
}

// ─── Merge ──────────────────────────────────────────────────────────────────

/**
 * Merges `next` into `previous`: list fields are unioned (de-duplicated,
 * oldest dropped past the cap), `completedBeats` mirrors `completedItems`,
 * and `currentGoal` prefers `next` when non-empty. Pure — inputs untouched.
 */
export function mergeHandoffLedgers(
  previous: ContinuationHandoffLedgerV2 | null,
  next: HandoffLedgerPatch,
  options?: { readonly updatedAt?: number; readonly listCap?: number },
): ContinuationHandoffLedgerV2 {
  const base = previous ? cloneHandoffLedgerV2(previous) : createEmptyHandoffLedgerV2();
  const cap = options?.listCap ?? HANDOFF_LEDGER_LIST_CAP;
  const union = (field: HandoffLedgerListField): string[] =>
    cappedList([...base[field], ...((next[field] as readonly string[] | undefined) ?? [])], cap);
  // completedBeats mirrors completedItems in both directions.
  const completedUnion = cappedList([
    ...base.completedItems,
    ...((next.completedItems as readonly string[] | undefined) ?? []),
    ...base.completedBeats,
    ...((next.completedBeats as readonly string[] | undefined) ?? []),
  ], cap);
  const completedItems = completedUnion;
  const completedBeats = completedUnion;
  return {
    schemaVersion: 2,
    currentGoal: cleanTextValue(next.currentGoal) || base.currentGoal,
    activePlotlines: union('activePlotlines'),
    effectiveConstraints: union('effectiveConstraints'),
    nextStageConstraints: union('nextStageConstraints'),
    decisions: union('decisions'),
    completedBeats,
    completedItems,
    pendingItems: union('pendingItems'),
    unresolvedForeshadowing: union('unresolvedForeshadowing'),
    infoGaps: union('infoGaps'),
    chronology: union('chronology'),
    blockers: union('blockers'),
    continuityFacts: union('continuityFacts'),
    readKeys: union('readKeys'),
    recentTurns: union('recentTurns'),
    updatedAt: options?.updatedAt ?? base.updatedAt,
  };
}

// ─── Deterministic extraction ───────────────────────────────────────────────

const FORESHADOWING_PATTERN = /伏笔|foreshadow|未回收|埋下(?:了)?(?:线索|伏笔)|hook/i;
const INFO_GAP_PATTERN = /信息差|只有[^。；，]{0,16}知道|读者知道|角色[^。；，]{0,8}(?:不知|不知道)|隐瞒|info[- ]?gap/i;
const CHRONOLOGY_PATTERN = /年代学|chronology|时间锚|时间线|第[^。；，]{1,6}天|(?:\d+|一|两|三|五|十)天后|years later/i;
const PLOTLINE_PATTERN = /主线|支线|剧情线|plotline|story arc/i;
const COMPLETED_PATTERN = /已完成|完成节拍|completed/i;
const PENDING_PATTERN = /待办|待处理|未完成|pending|下一步/i;
const BLOCKER_PATTERN = /阻塞|blocker|卡住|无法继续/i;

/**
 * Deterministically folds `messages` into `previous` (or an empty ledger).
 * Kind mapping mirrors upstream: user → constraints, agent → decisions,
 * tool/runtime → continuity facts, turn → current goal + recent turns.
 * Keyword heuristics additionally route digests into the semantic fields
 * (foreshadowing, info-gaps, chronology, plotlines, completed beats, …).
 */
export function buildDeterministicHandoffLedger(
  previous: ContinuationHandoffLedgerV2 | null,
  messages: readonly HandoffSourceMessage[],
  options?: { readonly updatedAt?: number; readonly listCap?: number },
): ContinuationHandoffLedgerV2 {
  const cap = options?.listCap ?? HANDOFF_LEDGER_LIST_CAP;
  let state: ContinuationHandoffLedgerV2 = previous
    ? cloneHandoffLedgerV2(previous)
    : createEmptyHandoffLedgerV2(options?.updatedAt ?? 0);
  const push = (field: HandoffLedgerListField, value: string): void => {
    const text = value.trim();
    if (!text) return;
    state = { ...state, [field]: [...state[field], text] } as ContinuationHandoffLedgerV2;
  };
  for (const message of messages) {
    const text = (message.text ?? '').trim();
    const digest = (message.digest ?? '').trim();
    const value = message.kind === 'user' ? (text || digest) : (digest || text);
    const haystack = `${message.kind} ${text} ${digest}`;
    if (message.kind === 'user') {
      push('effectiveConstraints', value);
      push('nextStageConstraints', value);
    } else if (message.kind === 'agent') {
      push('decisions', value);
    } else if (message.kind === 'tool' || message.kind === 'runtime') {
      push('continuityFacts', value);
    } else if (message.kind === 'turn') {
      state = { ...state, currentGoal: value || state.currentGoal };
      push('recentTurns', message.turnKey || value);
      push('activePlotlines', value);
    }
    if (FORESHADOWING_PATTERN.test(haystack)) push('unresolvedForeshadowing', value);
    if (INFO_GAP_PATTERN.test(haystack)) push('infoGaps', value);
    if (CHRONOLOGY_PATTERN.test(haystack)) push('chronology', value);
    if (PLOTLINE_PATTERN.test(haystack)) push('activePlotlines', value);
    if (COMPLETED_PATTERN.test(haystack)) {
      push('completedItems', value);
      push('completedBeats', value);
    }
    if (PENDING_PATTERN.test(haystack)) push('pendingItems', value);
    if (BLOCKER_PATTERN.test(haystack)) push('blockers', value);
    if (message.readKey) push('readKeys', message.readKey);
  }
  const next: Record<string, unknown> = { ...state };
  for (const field of HANDOFF_LEDGER_LIST_FIELDS) {
    next[field] = cappedList(state[field], cap);
  }
  // completedBeats must mirror completedItems after capping.
  next['completedBeats'] = cappedList(
    [...(next['completedItems'] as string[]), ...(next['completedBeats'] as string[])],
    cap,
  );
  return normalizeHandoffLedger(next, options?.updatedAt ?? state.updatedAt) ?? state;
}

/** Alias matching the upstream extraction name. */
export const extractHandoffLedgerFromMessages = buildDeterministicHandoffLedger;

// ─── Rendering ──────────────────────────────────────────────────────────────

/**
 * Deterministically renders a ledger as the handoff report text injected at
 * the head of a compacted history. Empty sections are omitted.
 */
export function renderHandoffLedgerReport(ledger: ContinuationHandoffLedgerV2, degradationReason?: string): string {
  const sections: Array<readonly [string, string[]]> = [
    ['当前目标', ledger.currentGoal ? [ledger.currentGoal] : []],
    ['活跃剧情线', ledger.activePlotlines],
    ['有效约束', ledger.effectiveConstraints],
    ['下一阶段约束', ledger.nextStageConstraints],
    ['已执行决策', ledger.decisions],
    ['已完成节拍', ledger.completedBeats.length ? ledger.completedBeats : ledger.completedItems],
    ['待办', ledger.pendingItems],
    ['未回收伏笔', ledger.unresolvedForeshadowing],
    ['信息差', ledger.infoGaps],
    ['年代学', ledger.chronology],
    ['阻塞', ledger.blockers],
    ['连续性事实', ledger.continuityFacts],
    ['资料地址', ledger.readKeys],
    ['近期轮次', ledger.recentTurns],
  ];
  const body = sections
    .filter(([, items]): boolean => items.length > 0)
    .map(([title, items]): string => `【${title}】\n${items.map((item): string => `- ${item}`).join('\n')}`)
    .join('\n');
  const head = degradationReason ? `【摘要降级】${degradationReason}\n` : '';
  return `${head}【更早会话交接】\n${body || '没有可保留的早期事项。'}`;
}

// ─── AI semantic summary ────────────────────────────────────────────────────

/** Adapter shape used to let an AI reorganize the deterministic ledger. */
export interface HandoffSemanticSummaryAdapter {
  summarize(input: {
    readonly previous: ContinuationHandoffLedgerV2 | null;
    readonly messages: readonly HandoffSourceMessage[];
    readonly allowedReadKeys: readonly string[];
  }): Promise<HandoffLedgerPatch>;
}

/** Raw AI call returning the model text (or null). */
export type HandoffSemanticCall = (
  messages: ReadonlyArray<AiChatMessage>,
) => Promise<string | null>;

const HANDOFF_SEMANTIC_FIELDS_PROMPT =
  '字段恰好为 currentGoal（字符串）、activePlotlines、effectiveConstraints、nextStageConstraints、decisions、completedBeats、completedItems、pendingItems、unresolvedForeshadowing、infoGaps、chronology、blockers、continuityFacts、readKeys、recentTurns（其余均为字符串数组）。';

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('```')) {
    const newline = trimmed.indexOf('\n');
    const withoutOpen = newline >= 0 ? trimmed.slice(newline + 1) : trimmed.slice(3);
    return withoutOpen.endsWith('```') ? withoutOpen.slice(0, -3).trim() : withoutOpen.trim();
  }
  return trimmed;
}

function parseSemanticLedger(raw: string | null): ContinuationHandoffLedgerV2 | null {
  try {
    const parsed: unknown = JSON.parse(stripJsonFences(String(raw ?? '')));
    return normalizeHandoffLedger(parsed);
  } catch {
    return null;
  }
}

/**
 * Builds a semantic-summary adapter over a raw AI call. The model must emit a
 * single JSON object matching the ledger contract; one repair retry is made
 * with an explicit contract reminder, then the adapter throws
 * `HANDOFF_SEMANTIC_SUMMARY_INVALID` so callers can degrade gracefully.
 */
export function createHandoffSemanticSummaryAdapter(call: HandoffSemanticCall): HandoffSemanticSummaryAdapter {
  return {
    async summarize(input): Promise<HandoffLedgerPatch> {
      const source = JSON.stringify({ previous: input.previous, messages: input.messages });
      const request = (repair: boolean): AiChatMessage[] => [
        {
          role: 'system',
          content:
            '你只负责把输入会话事实压缩成 JSON。不得调用工具、不得计划、不得写小说。'
            + `输出必须是单个 JSON 对象，${HANDOFF_SEMANTIC_FIELDS_PROMPT}`
            + '不得编造读取地址或轮次指纹；readKeys/recentTurns 只能原样引用输入中出现的值。',
        },
        {
          role: 'user',
          content: repair
            ? `上一次输出不符合 JSON 契约。只输出符合契约的 JSON，不要解释。\n来源：${source}`
            : `来源：${source}`,
        },
      ];
      const first = parseSemanticLedger(await call(request(false)));
      if (first) return first;
      const repaired = parseSemanticLedger(await call(request(true)));
      if (repaired) return repaired;
      throw new Error('HANDOFF_SEMANTIC_SUMMARY_INVALID');
    },
  };
}

// ─── Summarization core ─────────────────────────────────────────────────────

/** Result of `summarizeAgentHandoff` / `summarizeStageHandoffV2`. */
export interface HandoffSummaryResult {
  readonly state: ContinuationHandoffLedgerV2;
  readonly report: string;
  readonly reportTokens: number;
  readonly degraded: boolean;
  readonly degradationReason?: string;
}

export interface SummarizeHandoffInput {
  readonly previous: ContinuationHandoffLedgerV2 | null;
  readonly messages: readonly HandoffSourceMessage[];
  readonly maxTokens?: number;
  readonly countTokens?: TokenCounter;
  readonly semanticAdapter?: HandoffSemanticSummaryAdapter;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

/** Fields the AI may never overwrite (fabrication guard, mirrors upstream). */
const PROTECTED_FIELDS: ReadonlySet<string> = new Set(['readKeys', 'recentTurns']);

/** Trim order under token pressure: most expendable first, constraints last. */
const TRIM_ORDER: readonly HandoffLedgerListField[] = [
  'readKeys',
  'recentTurns',
  'continuityFacts',
  'decisions',
  'completedItems',
  'pendingItems',
  'blockers',
  'activePlotlines',
  'chronology',
  'infoGaps',
  'unresolvedForeshadowing',
  'nextStageConstraints',
  'effectiveConstraints',
];

function makeAbortError(): Error {
  const error = new Error('handoff summary aborted');
  error.name = 'AbortError';
  return error;
}

function isStaleLeaseError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { readonly name?: unknown; readonly error?: { readonly code?: unknown } };
  return candidate.error?.code === 'CONTINUATION_INTERNAL_REQUEST_STALE';
}

function throwIfCallerAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw makeAbortError();
}

/**
 * Summarizes `messages` into a budget-fitting V2 ledger + rendered report.
 *
 * Starts from the deterministic ledger; when a semantic adapter is present
 * its proposal replaces non-protected list fields wholesale (empty proposal
 * fields keep the deterministic values). Budget trimming drops the oldest
 * items field-by-field until the rendered report fits `maxTokens`.
 *
 * Failure policy: adapter errors degrade to the deterministic ledger
 * (`degraded: true`) — EXCEPT caller cancellation (signal aborted) and
 * stale-lease errors, which propagate so runaway/stale runs stop instead of
 * silently continuing on a degraded summary.
 */
export async function summarizeAgentHandoff(input: SummarizeHandoffInput): Promise<HandoffSummaryResult> {
  throwIfCallerAborted(input.signal);
  const now = input.now ? input.now() : 0;
  const countTokens = input.countTokens ?? countTokensWithFallback;
  const maxTokens = input.maxTokens !== undefined && Number.isFinite(input.maxTokens) && input.maxTokens > 0
    ? Math.floor(input.maxTokens)
    : 4000;
  let state = buildDeterministicHandoffLedger(input.previous, input.messages, { updatedAt: now });
  let degraded = !input.semanticAdapter;
  let degradationReason: string | undefined = degraded ? 'deterministic_adapter' : undefined;
  if (input.semanticAdapter) {
    try {
      const proposed = await input.semanticAdapter.summarize({
        previous: input.previous,
        messages: input.messages,
        allowedReadKeys: state.readKeys,
      });
      throwIfCallerAborted(input.signal);
      const merged: Record<string, unknown> = { ...state };
      const proposedGoal = typeof proposed.currentGoal === 'string' ? proposed.currentGoal.trim() : '';
      if (proposedGoal) merged['currentGoal'] = proposedGoal;
      for (const field of HANDOFF_LEDGER_LIST_FIELDS) {
        if (PROTECTED_FIELDS.has(field)) continue;
        const proposedList = cleanHandoffList(proposed[field]);
        if (proposedList.length) merged[field] = proposedList;
      }
      const normalized = normalizeHandoffLedger(merged, state.updatedAt);
      if (normalized) state = normalized;
    } catch (error) {
      throwIfCallerAborted(input.signal);
      if (isStaleLeaseError(error)) throw error;
      if (error instanceof Error && error.name === 'AbortError' && input.signal !== undefined) throw error;
      degraded = true;
      degradationReason = 'semantic_summary_failed';
    }
  }
  let report = renderHandoffLedgerReport(state, degradationReason);
  for (const field of TRIM_ORDER) {
    while ((await countTokens(report)) > maxTokens && state[field].length > 0) {
      const nextState: ContinuationHandoffLedgerV2 = {
        ...state,
        [field]: state[field].slice(1),
      } as ContinuationHandoffLedgerV2;
      // completedBeats mirrors completedItems during trimming.
      const trimmed = field === 'completedItems'
        ? { ...nextState, completedBeats: nextState.completedBeats.slice(1) }
        : nextState;
      state = trimmed;
      report = renderHandoffLedgerReport(state, degradationReason);
    }
  }
  const reportTokens = await countTokens(report);
  if (reportTokens > maxTokens) throw new Error('HANDOFF_SUMMARY_BUDGET_EXCEEDED');
  return {
    state,
    report,
    reportTokens,
    degraded,
    ...(degradationReason ? { degradationReason } : {}),
  };
}

/**
 * AI-assisted stage handoff summarization over an injected `IAiGateway`.
 * `aiGateway: null/undefined` runs deterministically. Any AI failure — bad
 * JSON (after one repair retry), gateway errors, internal aborts/timeouts —
 * degrades to the deterministic ledger instead of failing the caller; only
 * caller cancellation and stale-lease errors propagate.
 */
export async function summarizeStageHandoffV2(
  aiGateway: IAiGateway | null | undefined,
  input: Omit<SummarizeHandoffInput, 'semanticAdapter'> & {
    readonly namespace?: string;
    readonly presetId?: string;
    readonly role?: string;
  },
): Promise<HandoffSummaryResult> {
  if (!aiGateway) {
    return summarizeAgentHandoff({ ...input });
  }
  const gateway = aiGateway;
  const namespace = input.namespace ?? 'continuation-handoff';
  const presetId = input.presetId;
  const adapter = createHandoffSemanticSummaryAdapter(async (messages): Promise<string | null> => {
    const result = await gateway.complete({
      namespace,
      role: 'continuation',
      ...(presetId ? { presetId } : {}),
      messages,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    return result.content ?? null;
  });
  void input.role;
  return summarizeAgentHandoff({ ...input, semanticAdapter: adapter });
}
