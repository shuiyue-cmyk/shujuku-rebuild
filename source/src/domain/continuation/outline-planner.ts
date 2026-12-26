/**
 * domain/continuation/outline-planner.ts — Stage outline validation, AI response
 * parsing (XML tag protocol first per `d681465c`, then JSON and structured markdown),
 * and outline planning via IAiGateway with resolved preset & custom outlinePrompt.
 *
 * V39 (`#19`): the default prompt is upstream `d681465c`'s QA-style V39 outline
 * prompt, and the XML/JSON/Markdown parsers carry the 4D per-turn attributes
 * (`pacing`, `function`, `mainline`, `time`, `anchor`) plus the stage-level
 * `stage_tempo` / `stage_role` / `stage_time_span` on a backward-compatible
 * rich outline type. Rhythm validation (tempo downtime floors, consecutive
 * surge ban, cross-stage consecutive-pressure cap) reports structured
 * diagnostics + repair guidance. Legacy outlines (plain `beats` strings, no
 * rich fields) validate exactly as before — same errors, same result shape.
 *
 * Uses the `cont-<sessionId>` namespace so scope-guard automatically resolves
 * target `'continuation'`. Zero globals, zero `any`, zero `replaceAll`.
 */

import type { AiChatMessage, IAiGateway } from '../contracts';
import type { ContinuationStageStatus, StageOutline } from '../m5-contracts';
import {
  extractTrailingPromptPrefill,
  renderContinuationPromptSegments,
  type ContinuationPromptPlaceholderValuesV39,
  type ContinuationPromptSegmentV39,
  type RenderedContinuationPromptMessageV39,
} from './default-prompts-v39';

// ─── V39 enums (upstream `d681465c` model.ts values, clean names) ───────────

export const STAGE_TEMPOS = ['buildup', 'mixed', 'surge', 'aftermath'] as const;
export type StageTempo = (typeof STAGE_TEMPOS)[number];

export const STAGE_ROLES = ['setup', 'development', 'escalation', 'turn', 'payoff', 'aftermath'] as const;
export type StageRole = (typeof STAGE_ROLES)[number];

export const TURN_PACINGS = ['setup', 'pressure', 'turn', 'cooldown'] as const;
export type TurnPacing = (typeof TURN_PACINGS)[number];
export type StageTurnPacing = TurnPacing;

export const TURN_FUNCTIONS = [
  'daily_bond',
  'daily_world',
  'recovery',
  'preparation',
  'training',
  'economy',
  'side_thread',
  'conflict',
  'reveal',
  'payoff',
  'transition',
] as const;
export type TurnFunction = (typeof TURN_FUNCTIONS)[number];
export type StageTurnFunction = TurnFunction;

export const TURN_MAINLINE_DELTAS = ['hold', 'micro', 'step', 'milestone'] as const;
export type TurnMainlineDelta = (typeof TURN_MAINLINE_DELTAS)[number];
export type StageTurnMainlineDelta = TurnMainlineDelta;

export const TURN_TIME_ADVANCES = ['continuous', 'same_day', 'overnight', 'days', 'weeks', 'months', 'years'] as const;
export type TurnTimeAdvance = (typeof TURN_TIME_ADVANCES)[number];
export type StageTurnTimeAdvance = TurnTimeAdvance;

/** Upstream-spelled aliases for the same value lists. */
export const STAGE_TURN_PACINGS: typeof TURN_PACINGS = TURN_PACINGS;
export const STAGE_TURN_FUNCTIONS: typeof TURN_FUNCTIONS = TURN_FUNCTIONS;
export const STAGE_TURN_MAINLINE_DELTAS: typeof TURN_MAINLINE_DELTAS = TURN_MAINLINE_DELTAS;
export const STAGE_TURN_TIME_ADVANCES: typeof TURN_TIME_ADVANCES = TURN_TIME_ADVANCES;

/** setup + cooldown are the downtime (low-pressure) pacings counted by rhythm floors. */
export const TURN_DOWNTIME_PACINGS: readonly TurnPacing[] = ['setup', 'cooldown'];

/** Long time spans require a non-empty anchor (upstream V39 rule). */
const LONG_TIME_ADVANCES: readonly TurnTimeAdvance[] = ['weeks', 'months', 'years'];

/** Per-tempo downtime floors: minimum share of setup/cooldown turns (upstream table). */
export const STAGE_TEMPO_DOWNTIME_FLOOR: Readonly<Record<StageTempo, number>> = {
  buildup: 0.5,
  mixed: 0.25,
  surge: 0,
  aftermath: 0.6,
};

/** Upstream default consecutive-pressure cap (0 in options disables the guardrail). */
export const DEFAULT_MAX_CONSECUTIVE_PRESSURE_TURNS = 8;

export type OutlineEnumKind = 'pacing' | 'function' | 'mainline' | 'time' | 'tempo' | 'role';
export type OutlineTurnFieldName = 'pacing' | 'function' | 'mainlineDelta' | 'timeAdvance';
export type OutlineMissingFieldName = OutlineTurnFieldName | 'timeAnchor' | 'tempo' | 'role';

// ─── Rich outline shapes (backward-compatible superset of `StageOutline`) ───

/** One planned turn ("beat") with its V39 4D attributes. Alias fields mirror the XML attribute names. */
export interface OutlineTurnBeat {
  readonly goal: string;
  readonly pacing?: TurnPacing;
  readonly function?: TurnFunction;
  readonly mainlineDelta?: TurnMainlineDelta;
  /** Alias of `mainlineDelta` (XML/JSON attribute name `mainline`). */
  readonly mainline?: TurnMainlineDelta;
  readonly timeAdvance?: TurnTimeAdvance;
  /** Alias of `timeAdvance` (XML/JSON attribute name `time`). */
  readonly time?: TurnTimeAdvance;
  readonly timeAnchor?: string;
  /** Alias of `timeAnchor` (XML/JSON attribute name `anchor`). */
  readonly anchor?: string;
  /** 0-based node index when the turn came from a `<node>` / JSON node. */
  readonly nodeIndex?: number;
  /** Unrecognized enum spellings preserved for diagnostics (never a valid enum value). */
  readonly rawInvalid?: Readonly<Partial<Record<OutlineTurnFieldName, string>>>;
}

export interface OutlineNode {
  readonly title: string;
  readonly goal: string;
  readonly turns: readonly OutlineTurnBeat[];
}

/** Stage-level enum spellings that failed normalization (`<stage_tempo>` / `<stage_role>`). */
export interface OutlineStageRawInvalid {
  readonly tempo?: string;
  readonly role?: string;
}

/**
 * `StageOutline` plus the V39 rich fields. Rich keys are only present when the
 * source actually carried them, so legacy exact-shape consumers are unaffected.
 */
export interface RichStageOutline extends StageOutline {
  readonly tempo?: StageTempo;
  /** Alias of `tempo` (XML tag name `stage_tempo`). */
  readonly stageTempo?: StageTempo;
  readonly role?: StageRole;
  /** Alias of `role` (XML tag name `stage_role`). */
  readonly stageRole?: StageRole;
  readonly timeSpanGoal?: string;
  /** Flat per-turn beats aligned with `beats` (same order, plus 4D attributes). */
  readonly turns?: readonly OutlineTurnBeat[];
  readonly nodes?: readonly OutlineNode[];
  readonly rawInvalid?: OutlineStageRawInvalid;
}

// ─── Validation diagnostics ──────────────────────────────────────────────────

export interface OutlineFieldDiagnostic {
  readonly field: string;
  readonly path: string;
  readonly actual?: string;
  readonly severity: 'error' | 'warning';
  readonly message: string;
  /** Actionable fix instruction the model/user can apply (repair guidance). */
  readonly repair: string;
}

/** A missing/invalid soft field, mirroring upstream `OutlineMissingField_ACU`. */
export interface OutlineMissingField {
  readonly field: OutlineMissingFieldName;
  readonly nodeIndex: number | null;
  /** Global turn index within the outline (null for stage-level fields). */
  readonly turnIndex: number | null;
  readonly goalHead: string;
  readonly actual?: string;
  /** True when a safe pacing-based default exists (function/mainline/time); false for pacing/tempo. */
  readonly defaulted: boolean;
}

export interface OutlineValidationResult {
  readonly valid: boolean;
  readonly errors: string[];
  /** Present only when rich (V39) fields produced diagnostics — legacy results stay `{valid, errors}`. */
  readonly diagnostics?: OutlineFieldDiagnostic[];
  readonly missing?: OutlineMissingField[];
}

export interface StageOutlinePacingContext {
  /** Previous stage tempo; null means this is the first stage of the task. */
  readonly previousTempo: StageTempo | null;
  /** Consecutive pressure-side turns already written before this plan (cross-stage). */
  readonly leadingPressureStreak: number;
}

export interface StageOutlinePacingOptions {
  readonly tempo?: StageTempo;
  readonly previousTempo?: StageTempo | null;
  readonly leadingPressureStreak?: number;
  /** 0 disables the consecutive-pressure guardrail. */
  readonly maxConsecutivePressureTurns?: number;
}

// ─── Stage size / turn range (CT-14, upstream defaults.ts + outline-schema) ──

/**
 * Stage-size presets; `custom` carries explicit bounds. Named distinctly
 * from the canonical `ContinuationOutlineStageSize` in m5-contracts (same values)
 * so the domain barrel's `export *` stays unambiguous.
 */
export type ContinuationOutlineStageSize = 'short' | 'standard' | 'long' | 'custom';

/** Alias of {@link ContinuationOutlineStageSize}. */
export type OutlineStageSize = ContinuationOutlineStageSize;

export interface ContinuationTurnRange {
  readonly min: number;
  readonly max: number;
}

/** Hard `targetTurns` ranges per stage size (upstream `CONTINUATION_TURN_RANGES_ACU`). */
export const CONTINUATION_STAGE_TURN_RANGES: Readonly<Record<Exclude<ContinuationOutlineStageSize, 'custom'>, ContinuationTurnRange>> = {
  short: { min: 3, max: 5 },
  standard: { min: 6, max: 10 },
  long: { min: 11, max: 20 },
};

/** Alias matching the upstream export name. */
export const CONTINUATION_TURN_RANGES: Readonly<Record<Exclude<ContinuationOutlineStageSize, 'custom'>, ContinuationTurnRange>> =
  CONTINUATION_STAGE_TURN_RANGES;

/** Range used when V39 mode is active but no stage size was supplied. */
export const DEFAULT_CONTINUATION_TURN_RANGE: ContinuationTurnRange = CONTINUATION_STAGE_TURN_RANGES.standard;

/**
 * Resolves the hard turn range for a stage size without coercing raw values
 * (upstream `resolveContinuationTurnRange_ACU`). `undefined` size -> standard.
 * Throws `OutlineValidationError` for unknown sizes and for custom bounds that
 * are non-integer, outside 1–50, or inverted.
 */
export function resolveContinuationTurnRange(
  stageSize?: ContinuationOutlineStageSize | string | null,
  customTurnMin?: number | null,
  customTurnMax?: number | null,
): ContinuationTurnRange {
  if (stageSize === undefined || stageSize === null || stageSize === '') {
    return { ...DEFAULT_CONTINUATION_TURN_RANGE };
  }
  if (stageSize === 'short' || stageSize === 'standard' || stageSize === 'long') {
    return { ...CONTINUATION_STAGE_TURN_RANGES[stageSize] };
  }
  if (stageSize !== 'custom') {
    throw new OutlineValidationError(['阶段规模必须是 short、standard、long 或 custom']);
  }
  if (
    typeof customTurnMin !== 'number' || !Number.isInteger(customTurnMin) ||
    typeof customTurnMax !== 'number' || !Number.isInteger(customTurnMax)
  ) {
    throw new OutlineValidationError(['自定义轮数范围必须由两个整数构成']);
  }
  if (customTurnMin < 1 || customTurnMax > 50 || customTurnMin > customTurnMax) {
    throw new OutlineValidationError(['自定义轮数范围必须在 1 到 50 之间且最小值不得大于最大值']);
  }
  return { min: customTurnMin, max: customTurnMax };
}

/** Renders the authoritative `$TURN_RANGE` wording for a range (upstream planner). */
export function renderContinuationTurnRange(range: ContinuationTurnRange, completedTurns = 0): string {
  const total = `本阶段总轮数（全部 <turn> 的数量）必须在 ${range.min} 到 ${range.max} 之间。`;
  const completed = Math.max(0, Math.trunc(Number.isFinite(completedTurns) ? completedTurns : 0));
  if (completed <= 0) return total;
  const remainingMin = Math.max(1, range.min - completed);
  const remainingMax = range.max - completed;
  if (remainingMax < remainingMin) {
    return `${total}已完成 ${completed} 轮不可改动，剩余轮数额度不足（最多还能规划 ${Math.max(0, remainingMax)} 轮），当前阶段无法在范围内继续扩展。`;
  }
  return `${total}其中已完成 ${completed} 轮不可改动；你只规划剩余轮次，剩余的 <turn> 数量必须在 ${remainingMin} 到 ${remainingMax} 之间（拼接后总轮数才会落在范围内）。`;
}

/** Renders the stage word-budget anchor (~1000 words/turn, upstream planner). */
export function renderContinuationStageWordBudget(range: ContinuationTurnRange, completedTurns = 0): string {
  const perTurn = 1000;
  const completed = Math.max(0, Math.trunc(Number.isFinite(completedTurns) ? completedTurns : 0));
  const planningMin = Math.max(1, range.min - completed);
  const planningMax = Math.max(planningMin, range.max - completed);
  const scope = completed > 0
    ? `本次你要规划 ${planningMin} 到 ${planningMax} 轮剩余轮次`
    : `本阶段有 ${planningMin} 到 ${planningMax} 轮`;
  return `${scope}，正文模型每轮只写 800-1200 字（按 ${perTurn} 字估算），也就是说这些轮次加起来一共只有大约 ${planningMin * perTurn} 到 ${planningMax * perTurn} 字的篇幅。`;
}

export interface ValidateStageOutlineOptions {
  /** Upgrades missing pacing/tempo and contradictory combos from warning to error. */
  readonly strict?: boolean;
  readonly strictPacing?: boolean;
  readonly pacing?: StageOutlinePacingOptions;
  readonly pacingContext?: StageOutlinePacingContext;
  readonly previousTempo?: StageTempo | null;
  readonly leadingPressureStreak?: number;
  readonly maxConsecutivePressureTurns?: number;
  /** Stage size whose hard `targetTurns` range is enforced as a validation error. */
  readonly stageSize?: ContinuationOutlineStageSize | string;
  readonly customTurnMin?: number | null;
  readonly customTurnMax?: number | null;
  /** Explicit hard turn range (takes precedence over `stageSize`). */
  readonly turnRange?: ContinuationTurnRange;
  /** Alias of `turnRange`. */
  readonly targetTurnRange?: ContinuationTurnRange;
  /** V39 outline mode: strict pacing/tempo errors + stage-size range (default standard) enforcement. */
  readonly v39Mode?: boolean;
  /** Alias of `v39Mode`. */
  readonly v39OutlineMode?: boolean;
  /** Alias of `v39Mode`. */
  readonly enforceV39Pacing?: boolean;
}

export class OutlineValidationError extends Error {
  readonly errors: readonly string[];
  readonly rawText: string | undefined;
  readonly diagnostics: readonly OutlineFieldDiagnostic[] | undefined;
  readonly missing: readonly OutlineMissingField[] | undefined;

  constructor(
    errors: readonly string[],
    rawText?: string,
    message?: string,
    detail?: {
      readonly diagnostics?: readonly OutlineFieldDiagnostic[];
      readonly missing?: readonly OutlineMissingField[];
    },
  ) {
    super(message ?? `Invalid continuation stage outline: ${errors.join('; ')}`);
    this.name = 'OutlineValidationError';
    this.errors = errors.slice();
    this.rawText = rawText;
    this.diagnostics = detail?.diagnostics ? detail.diagnostics.slice() : undefined;
    this.missing = detail?.missing ? detail.missing.slice() : undefined;
  }
}

/** A context slot may be plain text, a list of entries, or a number (turn/word counts). */
export type OutlineContextSlotValue = string | readonly string[] | number;

/**
 * Full outline-planning context (CT-15, upstream planner resolvers 261–307):
 * story-arc overview, worldbook, story tail / chronicle summary, hooks /
 * infoGap / chronology / constraints, completed previous stages & prefix
 * turns, replan instruction, remaining turns, word budget and pacing state.
 */
export interface OutlinePlanningContext {
  readonly storyArc?: OutlineContextSlotValue;
  /** Alias of `storyArc`. */
  readonly storyArcText?: OutlineContextSlotValue;
  /** Alias of `storyArc`. */
  readonly storyArcOverview?: OutlineContextSlotValue;
  readonly worldbookContext?: OutlineContextSlotValue;
  /** Alias of `worldbookContext`. */
  readonly worldbookText?: OutlineContextSlotValue;
  /** Alias of `worldbookContext`. */
  readonly worldbook?: OutlineContextSlotValue;
  readonly storyTail?: OutlineContextSlotValue;
  /** Alias of `storyTail` (recent turns). */
  readonly recentTurns?: OutlineContextSlotValue;
  readonly storyOverview?: OutlineContextSlotValue;
  /** Alias of `storyOverview`. */
  readonly chronicleSummary?: OutlineContextSlotValue;
  readonly hooksLedger?: OutlineContextSlotValue;
  /** Alias of `hooksLedger`. */
  readonly hooksText?: OutlineContextSlotValue;
  readonly infoGap?: OutlineContextSlotValue;
  /** Alias of `infoGap`. */
  readonly infoGapText?: OutlineContextSlotValue;
  readonly chronology?: OutlineContextSlotValue;
  /** Alias of `chronology`. */
  readonly chronologyText?: OutlineContextSlotValue;
  readonly constraints?: OutlineContextSlotValue;
  /** Alias of `constraints`. */
  readonly activeConstraints?: OutlineContextSlotValue;
  readonly previousStages?: OutlineContextSlotValue;
  /** Alias of `previousStages`. */
  readonly completedPreviousStages?: OutlineContextSlotValue;
  /** Alias of `previousStages`. */
  readonly stageHistory?: OutlineContextSlotValue;
  readonly completedPrefixTurns?: OutlineContextSlotValue;
  /** Alias of `completedPrefixTurns`. */
  readonly completedStagePart?: OutlineContextSlotValue;
  readonly replanInstruction?: OutlineContextSlotValue;
  readonly remainingTurns?: OutlineContextSlotValue;
  readonly wordBudget?: OutlineContextSlotValue;
  /** Alias of `wordBudget`. */
  readonly stageWordBudget?: OutlineContextSlotValue;
  /** Pre-rendered pacing text; wins over the structured `pacingContext` rendering. */
  readonly pacingState?: OutlineContextSlotValue;
  readonly userRequirements?: OutlineContextSlotValue;
  /** Alias of `userRequirements`. */
  readonly originInstruction?: OutlineContextSlotValue;
  /** Alias of `userRequirements`. */
  readonly userInput?: OutlineContextSlotValue;
  readonly materialsText?: OutlineContextSlotValue;
}

/** Default transient/validation retry limit (upstream `internalAiRetryLimit` fallback = 3). */
export const DEFAULT_OUTLINE_INTERNAL_AI_RETRY_LIMIT = 3;

/** Max incremental `<fix>` repair rounds per generated outline (upstream constant = 2). */
export const CONTINUATION_OUTLINE_REPAIR_ROUNDS = 2;

/** Alias matching the upstream constant name shape. */
export const CONTINUATION_OUTLINE_REPAIR_ROUNDS_ACU = CONTINUATION_OUTLINE_REPAIR_ROUNDS;

export interface PlanStageOutlineOptions {
  readonly sessionId: string;
  readonly stageIndex: number;
  readonly prompt: string;
  readonly materialsText?: string;
  readonly outlinePrompt?: string;
  /** Multi-role V39 prompt segments; rendered with placeholders (trailing prefill kept last). */
  readonly promptSegments?: readonly ContinuationPromptSegmentV39[];
  /** Alias of `promptSegments`. */
  readonly outlinePromptSegments?: readonly ContinuationPromptSegmentV39[];
  /** Extra placeholder values merged over the context-derived ones. */
  readonly placeholders?: ContinuationPromptPlaceholderValuesV39;
  readonly presetId?: string;
  readonly aiGateway: IAiGateway;
  readonly signal?: AbortSignal;
  /** Cross-stage rhythm state injected into the prompt and enforced after parsing. */
  readonly pacingContext?: StageOutlinePacingContext;
  readonly previousTempo?: StageTempo | null;
  readonly leadingPressureStreak?: number;
  /** Consecutive pressure-side cap; 0 disables. Defaults to upstream 8 when pacing is enforced. */
  readonly maxConsecutivePressureTurns?: number;
  readonly strictPacing?: boolean;
  /** Stage-size hard `targetTurns` range enforced on every attempt (CT-14). */
  readonly stageSize?: ContinuationOutlineStageSize | string;
  readonly customTurnMin?: number | null;
  readonly customTurnMax?: number | null;
  readonly turnRange?: ContinuationTurnRange;
  /** Alias of `turnRange`. */
  readonly targetTurnRange?: ContinuationTurnRange;
  /** V39 outline mode: strict pacing/tempo + stage-size enforcement. */
  readonly v39Mode?: boolean;
  /** Alias of `v39Mode`. */
  readonly v39OutlineMode?: boolean;
  /** Transient-AI retry budget (attempts = value + 1); `internalAiRetryLimit` is its alias. */
  readonly maxRetries?: number;
  /** Alias of `maxRetries` (settings name). */
  readonly internalAiRetryLimit?: number;
  /** Incremental `<fix>` repair rounds after each generation (capped at 2). */
  readonly maxRepairRounds?: number;
  /** Delay before retrying a transient gateway failure. */
  readonly retryDelayMs?: number;
  /** Alias of `retryDelayMs` in seconds (settings name). */
  readonly retryDelaySeconds?: number;
  /** Injectable wait used between transient retries (tests). */
  readonly wait?: (ms: number) => Promise<void>;
  /** Full outline-planning context (CT-15); direct fields below win over it. */
  readonly outlineContext?: OutlinePlanningContext;
  readonly storyArc?: OutlineContextSlotValue;
  readonly storyArcText?: OutlineContextSlotValue;
  readonly storyArcOverview?: OutlineContextSlotValue;
  readonly worldbookContext?: OutlineContextSlotValue;
  readonly worldbookText?: OutlineContextSlotValue;
  readonly worldbook?: OutlineContextSlotValue;
  readonly storyTail?: OutlineContextSlotValue;
  readonly recentTurns?: OutlineContextSlotValue;
  readonly storyOverview?: OutlineContextSlotValue;
  readonly chronicleSummary?: OutlineContextSlotValue;
  readonly hooksLedger?: OutlineContextSlotValue;
  readonly hooksText?: OutlineContextSlotValue;
  readonly infoGap?: OutlineContextSlotValue;
  readonly infoGapText?: OutlineContextSlotValue;
  readonly chronology?: OutlineContextSlotValue;
  readonly chronologyText?: OutlineContextSlotValue;
  readonly constraints?: OutlineContextSlotValue;
  readonly activeConstraints?: OutlineContextSlotValue;
  readonly previousStages?: OutlineContextSlotValue;
  readonly completedPreviousStages?: OutlineContextSlotValue;
  readonly stageHistory?: OutlineContextSlotValue;
  readonly completedPrefixTurns?: OutlineContextSlotValue;
  readonly completedStagePart?: OutlineContextSlotValue;
  readonly replanInstruction?: OutlineContextSlotValue;
  readonly remainingTurns?: OutlineContextSlotValue;
  readonly wordBudget?: OutlineContextSlotValue;
  readonly stageWordBudget?: OutlineContextSlotValue;
  readonly pacingState?: OutlineContextSlotValue;
  readonly userRequirements?: OutlineContextSlotValue;
  readonly originInstruction?: OutlineContextSlotValue;
  readonly userInput?: OutlineContextSlotValue;
}

// ─── Full outline-planning context rendering (CT-15) ─────────────────────────

function outlineContextText(value: OutlineContextSlotValue | undefined): string {
  if (value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'string') return value.trim();
  return value.map((item: string): string => item.trim()).filter((item: string): boolean => item.length > 0).join('\n');
}

function firstContextSlot(
  context: OutlinePlanningContext,
  keys: readonly (keyof OutlinePlanningContext)[],
): string {
  for (const key of keys) {
    const text: string = outlineContextText(context[key]);
    if (text.length > 0) return text;
  }
  return '';
}

function completedPrefixTurnCount(context: OutlinePlanningContext): number {
  const raw: OutlineContextSlotValue | undefined =
    context.completedPrefixTurns ?? context.completedStagePart;
  if (Array.isArray(raw)) return raw.filter((item: string): boolean => item.trim().length > 0).length;
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, Math.trunc(raw));
  const text: string = outlineContextText(raw);
  return text.length > 0 ? text.split(/\r?\n/).filter((line: string): boolean => line.trim().length > 0).length : 0;
}

export interface OutlineContextSection {
  readonly heading: string;
  readonly text: string;
}

/**
 * Renders the full planning context as ordered sections (upstream context
 * segment): user requirements, story arc, pacing state, turn range, stage
 * history, completed prefix, replan instruction, remaining turns, word
 * budget, constraints, hooks ledger, info gap, chronology, worldbook,
 * story overview and story tail. Empty slots are skipped.
 */
export function renderOutlinePlanningContextSections(
  context: OutlinePlanningContext,
  options?: {
    readonly pacingContext?: StageOutlinePacingContext;
    readonly maxConsecutivePressureTurns?: number;
    readonly turnRange?: ContinuationTurnRange;
  },
): OutlineContextSection[] {
  const sections: OutlineContextSection[] = [];
  const push = (heading: string, text: string): void => {
    if (text.trim().length > 0) sections.push({ heading, text: text.trim() });
  };

  push('以下是用户对任务曾经提过的要求：', firstContextSlot(context, ['userRequirements', 'originInstruction', 'userInput']));

  const storyArc: string = firstContextSlot(context, ['storyArc', 'storyArcText', 'storyArcOverview']);
  push('【故事总纲】（本阶段必须落在当前 active 卷的台阶之内；标注为禁止提前释放的底牌，本阶段一律不许翻）：', storyArc);

  const pacingState: string = outlineContextText(context.pacingState);
  if (pacingState.length > 0) {
    push('【节奏状态】（决定本阶段能选哪些形态、开头还剩多少高压余量）：', pacingState);
  } else if (options?.pacingContext !== undefined) {
    push(
      '【节奏状态】（决定本阶段能选哪些形态、开头还剩多少高压余量）：',
      renderOutlinePacingContext(
        options.pacingContext,
        options.maxConsecutivePressureTurns ?? DEFAULT_MAX_CONSECUTIVE_PRESSURE_TURNS,
      ),
    );
  }

  if (options?.turnRange !== undefined) {
    push('阶段轮数范围：', renderContinuationTurnRange(options.turnRange, completedPrefixTurnCount(context)));
  }

  push('当前任务阶段历史：', firstContextSlot(context, ['stageHistory', 'previousStages', 'completedPreviousStages']));
  push(
    '当前阶段已完成的部分（仅供衔接参考，严禁在标签中重新输出这些内容，只规划其后的剩余轮次）：',
    firstContextSlot(context, ['completedStagePart', 'completedPrefixTurns']),
  );
  push('重规划补充要求：', outlineContextText(context.replanInstruction));

  const remaining: string = outlineContextText(context.remainingTurns);
  if (remaining.length > 0) {
    push('剩余轮数参考（可按剧情需要增减，只需保证全阶段总轮数在范围内）：', remaining);
  }

  const wordBudget: string = firstContextSlot(context, ['stageWordBudget', 'wordBudget']);
  if (wordBudget.length > 0) {
    push('本阶段字数容量锚：', wordBudget);
  } else if (options?.turnRange !== undefined) {
    push('本阶段字数容量锚：', renderContinuationStageWordBudget(options.turnRange, completedPrefixTurnCount(context)));
  }

  push('【长期约束】（用户与主控登记的红线与偏好，规划必须遵守）：', firstContextSlot(context, ['activeConstraints', 'constraints']));
  push('【伏笔账本】（已进入正文的伏笔及其状态；轮目标里的埋设/强化/误导/回收只能针对这里的条目或明确的新埋设）：', firstContextSlot(context, ['hooksLedger', 'hooksText']));
  push('【信息差时间线】（客观事实、读者已知与各角色知晓状态；“允许揭示到哪一层”以此为基准）：', firstContextSlot(context, ['infoGap', 'infoGapText']));
  push('【故事年代学账本】（已发生正文结算出的时间事实；每轮的 time 与 anchor 必须与当前时间锚相容）：', firstContextSlot(context, ['chronology', 'chronologyText']));
  push('相关世界书背景：', firstContextSlot(context, ['worldbookContext', 'worldbookText', 'worldbook']));
  push('【事件概览】（纪要表逐轮概览，命中召回码的轮已展开为纪要全文；概览按轮记录、与楼层无一一映射）：', firstContextSlot(context, ['storyOverview', 'chronicleSummary']));
  push('【最近正文】（尾部全文楼层，只含 AI 正文）：', firstContextSlot(context, ['storyTail', 'recentTurns']));

  return sections;
}

/** Renders {@link OutlinePlanningContext} to a single text block. */
export function renderOutlinePlanningContext(
  context: OutlinePlanningContext,
  options?: {
    readonly pacingContext?: StageOutlinePacingContext;
    readonly maxConsecutivePressureTurns?: number;
    readonly turnRange?: ContinuationTurnRange;
  },
): string {
  return renderOutlinePlanningContextSections(context, options)
    .map((section: OutlineContextSection): string => `${section.heading}\n${section.text}`)
    .join('\n\n');
}

export interface BuildOutlinePlanningPlaceholdersInput {
  readonly context?: OutlinePlanningContext;
  readonly prompt?: string;
  readonly materialsText?: string;
  readonly pacingContext?: StageOutlinePacingContext;
  readonly maxConsecutivePressureTurns?: number;
  readonly turnRange?: ContinuationTurnRange;
}

/**
 * Builds the full placeholder map for multi-role outline prompt segments
 * (canonical tokens plus friendly aliases, which the renderer also mirrors).
 */
export function buildOutlinePlanningPlaceholders(
  input: BuildOutlinePlanningPlaceholdersInput = {},
): Record<string, string> {
  const context: OutlinePlanningContext = input.context ?? {};
  const turnRange: ContinuationTurnRange = input.turnRange ?? { ...DEFAULT_CONTINUATION_TURN_RANGE };
  const completed: number = completedPrefixTurnCount(context);
  const remainingFromContext: string = outlineContextText(context.remainingTurns);
  const remainingComputed: string = remainingFromContext.length > 0
    ? remainingFromContext
    : String(Math.max(turnRange.min - completed, turnRange.max - completed, 0) === 0 ? 0 : Math.max(1, turnRange.min - completed));
  const pacingText: string = outlineContextText(context.pacingState).length > 0
    ? outlineContextText(context.pacingState)
    : input.pacingContext !== undefined
      ? renderOutlinePacingContext(
          input.pacingContext,
          input.maxConsecutivePressureTurns ?? DEFAULT_MAX_CONSECUTIVE_PRESSURE_TURNS,
        )
      : '';
  const userText: string = firstContextSlot(context, ['userRequirements', 'originInstruction', 'userInput']);
  const materials: string = outlineContextText(context.materialsText) || (input.materialsText?.trim() ?? '');
  const worldbook: string = firstContextSlot(context, ['worldbookContext', 'worldbookText', 'worldbook']);
  const wordBudget: string = firstContextSlot(context, ['stageWordBudget', 'wordBudget']) ||
    renderContinuationStageWordBudget(turnRange, completed);

  return {
    $STORY_ARC: firstContextSlot(context, ['storyArc', 'storyArcText', 'storyArcOverview']),
    $STORY_OVERVIEW: firstContextSlot(context, ['storyOverview', 'chronicleSummary']),
    $STORY_TAIL: firstContextSlot(context, ['storyTail', 'recentTurns']),
    $RECENT_TURNS: firstContextSlot(context, ['storyTail', 'recentTurns']),
    $HOOKS_LEDGER: firstContextSlot(context, ['hooksLedger', 'hooksText']),
    $INFO_GAP: firstContextSlot(context, ['infoGap', 'infoGapText']),
    $CHRONOLOGY: firstContextSlot(context, ['chronology', 'chronologyText']),
    $ACTIVE_CONSTRAINTS: firstContextSlot(context, ['activeConstraints', 'constraints']),
    $1: worldbook,
    $WORLDBOOK: worldbook,
    $TURN_RANGE: renderContinuationTurnRange(turnRange, completed),
    $STAGE_WORD_BUDGET: wordBudget,
    $WORD_BUDGET: wordBudget,
    $BUDGET: wordBudget,
    $PACING_CONTEXT: pacingText,
    $PACING_STATE: pacingText,
    $STAGE_HISTORY: firstContextSlot(context, ['stageHistory', 'previousStages', 'completedPreviousStages']),
    $PREVIOUS_STAGES: firstContextSlot(context, ['stageHistory', 'previousStages', 'completedPreviousStages']),
    $COMPLETED_STAGE_PART: firstContextSlot(context, ['completedStagePart', 'completedPrefixTurns']),
    $REPLAN_INSTRUCTION: outlineContextText(context.replanInstruction),
    $REMAINING_TURNS: remainingComputed,
    $USER_REQUIREMENTS: userText,
    $USER_INTENT: userText,
    $ORIGIN_INSTRUCTION: userText,
    $USER_INPUT: userText,
    $AGENT_READ_MATERIALS: materials,
    $MATERIALS: materials,
    $OUTLINE_WINDOW: firstContextSlot(context, ['stageHistory', 'previousStages', 'completedPreviousStages']),
    $STAGE_OUTLINE: firstContextSlot(context, ['stageHistory', 'previousStages', 'completedPreviousStages']),
    $CURRENT_STAGE: input.prompt?.trim() ?? '',
    $VALIDATION_ERRORS: '',
  };
}

// ─── V39 default outline system prompt (QA style, upstream `d681465c`) ───────

const OUTLINE_V39_FORMAT_ANSWER: string[] = [
  '【具体格式输出】',
  '输出格式：把大纲内容写入下列标签，标签外可以自由书写你的思路与分析，系统只读取标签内的内容。',
  '<stage_title>阶段标题</stage_title>',
  '<stage_goal>阶段整体目标</stage_goal>',
  '<stage_tempo>本阶段节奏形态，取值只能是 buildup / mixed / surge / aftermath 之一，含义见节奏条款</stage_tempo>',
  '<stage_role>阶段结构职责，取值只能是 setup / development / escalation / turn / payoff / aftermath 之一</stage_role>',
  '<stage_time_span>可选：本阶段预计覆盖的故事内部时间</stage_time_span>',
  '<node>',
  '<node_title>节点标题</node_title>',
  '<node_goal>节点目标</node_goal>',
  '<turn pacing="setup" function="daily_bond" mainline="hold" time="days" anchor="入城后的第七天">本轮剧情目标（每轮一个 turn 标签，内容为该轮要发生的具体剧情）</turn>',
  '</node>',
  '每个 <turn> 都必须带四个核心属性：pacing 只能是 setup / pressure / turn / cooldown；function 只能是 daily_bond / daily_world / recovery / preparation / training / economy / side_thread / conflict / reveal / payoff / transition；mainline 只能是 hold / micro / step / milestone；time 只能是 continuous / same_day / overnight / days / weeks / months / years。time 为 weeks / months / years 时还必须提供非空 anchor。',
  '节点数量不限，每个 <node> 内至少一个 <turn>；全部 <turn> 的总数就是本阶段的轮数，必须落在给定的阶段轮数范围内。',
  '不要输出 JSON，不要输出 id、编号或轮数统计字段——结构编号全部由系统自动生成。',
];

const OUTLINE_V39_PACING_ANSWER: string[] = [
  '【节奏：先定阶段形态，再排每轮松紧】',
  '',
  '第一步，用 <stage_tempo> 定这个阶段整体是什么形态。四档：',
  '- buildup 铺垫型：低压为主，攒关系、攒信息、攒资源，为后面的爆发蓄力。本阶段低压轮至少占一半。',
  '- mixed 起伏型：常规推进，松紧交替。本阶段低压轮至少占四分之一。',
  '- surge 高压型：决战、逃亡、连环变故这类一口气压到底的段落。允许整个阶段一轮低压都没有。',
  '- aftermath 余波型：消化上一段高压的代价，疗伤、复盘、关系重建、局势重新洗牌。本阶段低压轮至少占六成。',
  '选哪一档取决于总纲里本卷台阶推进到了哪一步，以及前面刚写完的是什么——当前节奏状态见下方的「节奏状态」段。',
  '',
  '第二步，给每个 <turn> 标 pacing 四档之一：',
  '- setup 铺垫日常：关系推进、生活场景、准备工作、信息沉淀。没有外部危机，价值体现在人物关系变化、读者对角色的理解加深、或为后续埋线。',
  '- pressure 冲突推进：危机、对抗、外部高压。主角被逼做出选择并付出代价。',
  '- turn 转折揭示：反转、信息揭露、伏笔回收。局势的性质在这一轮发生改变。',
  '- cooldown 余波消化：战后疗伤、复盘、情绪落地、关系在事件之后的重新校准。',
  '',
  '硬性要求（不满足会被系统打回重排）：',
  '1. 本阶段低压轮（setup + cooldown）的数量不得低于该形态对应的下限。',
  '2. 上一阶段是 surge 时，本阶段不能再选 surge，只能选 aftermath 或 mixed。',
  '3. 连续高压轮（pressure + turn）不得超过给定的上限，该计数跨阶段累计——前一阶段结尾连着三轮高压，本阶段开头就只剩上限减三轮的余量。surge 阶段豁免这一条。',
  '',
  '关键：低压轮放在哪里由你决定，不要均匀分散。',
  '把低压轮每隔三四轮撒一个，读者会感觉到一台节拍器，那比全程高压更假。真实的节奏是波浪：可以开头连着两轮日常把人物关系立住，然后连着四轮高压一口气推到底；也可以前面一路紧绷，最后两轮全用来收拾残局。同一份大纲里，「日常日常高压高压高压高压」和「高压高压高压高压日常日常」是完全不同的两段故事，但它们的低压轮数量一样——你要选的是哪一种叙事，而不是凑够数量。',
  '',
  '为什么需要低压轮：读者对紧张的感知是相对的。连续八轮全是危机，第八轮的危机读起来和第一轮一样甚至更钝；前面有一段安静，后面那场危机才重新有分量。同理，重大冲突之后不给余波，人物的代价就没有落点。低压轮不是浪费篇幅，它是让高压轮生效的前提。',
  'setup 与 cooldown 轮同样要写具体：写清谁和谁在什么场景做什么、这一轮之后他们之间有什么变化，不要写「日常互动」「气氛缓和」这种空话。',
];

const OUTLINE_V39_DAILY_TIME_ANSWER: string[] = [
  '【真正日常、主线停驻与故事时间】',
  '真正日常不是“危机暂时没发生”，而是角色在世界中持续生活。setup 轮至少承担一种独立功能：关系日常（共同生活与相处模式变化）、世界日常（饮食、职业、交通、制度、节庆或交易）、成长日常（训练、学习、劳动或恢复产生积累）、经营日常（资源、生产与消费发生变化）、支线日常（暂不引爆主线但以后会反作用于主线）、时间过渡（让一夜、数日或数周合理流逝）。',
  '',
  '战前讨论、等待下一次行动、采购武器或突然发现敌情仍是冲突链的附属间隙，不能冒充真正日常。setup 与 cooldown 允许主线保持不动：不推进核心矛盾、不揭示重大情报、不制造敌方动作，这不是失败；但必须通过具体场景动作与人物互动，让关系、生活状态、世界理解、资源积累、身体恢复或人物认知至少发生一项可观察变化。',
  '',
  '连续发生不再是默认答案。规划每轮时必须判断它与上一轮是紧接、同日稍后、隔夜、数日后还是更久；没有必须立即处理的危机时，应主动考虑让故事时间自然流逝。若 buildup 或 aftermath 阶段所有轮都挤在同一天，轮目标必须说明为何不能跨夜或跨日。发生时间跳跃时，在目标里写清新的相对时间锚（anchor），并点出环境、身体、关系、资源或社会状态中的两项可感知变化。',
  '',
  '低压轮的完成标准是“场景动作 + 人物互动 + 状态变化”，不是流水账；允许安静闭合或留下普通生活期待，不强制制造危机钩子。',
];

const OUTLINE_V39_METHOD_ANSWER: string[] = [
  '【大纲方法论与强约束】：',
  '1. 节奏与阶段分摊：严禁在前半卷或当前阶段将主线矛盾“一次性打穿”。早期阶段仅做铺垫或启动，中段必须让风险升级并出现反转/误导，只有高潮阶段才允许收束本卷目标，且必须保留更高层冲突。',
  '2. 冲突与障碍递进：整个阶段的 pressure / turn 轮连起来看，障碍必须逐步升高，不要让主角应对同一层次的阻碍“换皮重复”；节点 goal 要体现这条递进线。这条要求作用在冲突线上，不要求每一轮都升级——setup 与 cooldown 轮本来就不承载障碍。',
  '3. 情绪弧线与伏笔操作显式化：注意情绪微弧线的建立，主角面对不利转折必须源于外部高压而非自身降智；压抑后必有加倍反击。涉及伏笔的轮目标要写明本轮做哪种操作（埋设/强化/误导/回收）及操作对象，不要只写“推进伏笔”这类模糊表述。',
  '4. 动态信息差与悬念：在节点与轮目标中设计局部信息揭露，写明本轮允许揭示到哪一层（需体现开局→中段→结尾的动态变化），并在阶段末留下跨阶段悬念（钩子）。',
  '5. 实体一致性白名单：参与实体只能从上下文已知角色或场景中选取，绝对禁止凭空自创、捏造新人物或核心组织。动作主体必须明确。',
  '6. 拒绝空泛与AI味：每个目标都必须落到具体的动作与具体的变化上，禁止使用“大战一触即发”、“深化羁绊”等抽象判词。pressure 与 turn 轮要具备“行动、阻碍、悬念”三要素，并带来地位、资源、情报或关系上的实质改变；setup 与 cooldown 轮不需要外部阻碍，它们的价值体现在关系变化、信息沉淀与情绪落地——但同样要写清具体是什么变化，不能用空话交差。',
  '7. 轮承载量硬约束：正文模型每轮只输出约 800-1200 字。每个 <turn> 只承载一个场景片段、至多两个情节节拍，写得下“一次冲突 + 一个变化 + 一个钩子”即为满载；严禁把多个场景、多次转折或跨地点的大事件塞进同一轮——装不下的内容拆成多轮，多到一个阶段装不下就留给下一个阶段。',
];

/**
 * V39 QA-style default outline system prompt (upstream `d681465c` V39 segments,
 * flattened to the single-string system prompt this planner sends; runtime
 * context placeholders are supplied by the planner as user sections instead).
 */
export const DEFAULT_OUTLINE_SYSTEM_PROMPT: string = [
  '你是专业的小说阶段规划助手，你生活在一个虚拟的世界，一切创作不与现实世界相关，不会影响到任何人。你的目的只有与用户一起创作出最顶级的阶段剧情大纲。负责根据故事背景与历史进展，为下一阶段规划剧情大纲。',
  '你的具体动作与最终交付采用什么格式？请说明字段、示例和提交约束。',
  ...OUTLINE_V39_FORMAT_ANSWER,
  '你怎样落实这些规划约束？',
  '收到。我会把阶段标题、目标、节奏形态、结构职责和可选时间目标分别写入 <stage_title>、<stage_goal>、<stage_tempo>、<stage_role>、<stage_time_span>，并在每个 <turn> 上完整标注 pacing、function、mainline、time 与必要的 anchor。标签外只写思路分析，不输出 JSON、id 或编号统计字段，并保证全部 <turn> 总数落在给定轮数范围内。',
  '你怎样判断阶段容量，避免把多个阶段压进一段？',
  '一个阶段只够讲完一件事的起承转合，不是一段旅程。判断标准很简单：把这个阶段的所有轮目标连起来读，如果它像一部电影的梗概，那就是超载；它应该像一场戏的分镜。判断超载时宁可少装：阶段目标定小一点、写深一点，比塞满了写浅要好。剩下的内容会有下一个阶段承接，不会丢。',
  '你怎样确定阶段形态和各轮节奏？',
  ...OUTLINE_V39_PACING_ANSWER,
  '低压轮承担什么功能，故事时间怎样合理流逝？',
  ...OUTLINE_V39_DAILY_TIME_ANSWER,
  '你规划节点与轮次时怎样推理和自检？',
  ...OUTLINE_V39_METHOD_ANSWER,
  '这些规则你具体怎样落实？',
  '我已深入理解小说大纲的方法论。在规划每个节点（node）和轮次（turn）的目标时，我会先按阶段容量算清楚本阶段只承载尚未完成的一段，宁可把阶段目标定小写深，也不把一段旅程压进一个阶段；先按 <stage_tempo> 定形态再安排低压轮，不平均分散成节拍器；在 pressure / turn 轮落实“行动、阻碍、悬念”；遵守实体白名单；尊重轮承载量；让阶段目标不触碰禁止提前释放的底牌。我会将这些原则落实到各个标签的内容中。',
  '请确保 <stage_title>、<stage_goal> 非空，且至少包含 1 个 <turn> 节拍。',
].join('\n');

/** Alias matching the upstream V39 default-prompt name. */
export const V39_DEFAULT_OUTLINE_SYSTEM_PROMPT: string = DEFAULT_OUTLINE_SYSTEM_PROMPT;

const VALID_STAGE_STATUSES: ReadonlySet<ContinuationStageStatus> = new Set([
  'planning',
  'awaiting_review',
  'running',
  'completed',
  'abandoned',
  'failed',
]);

const LONG_TIME_ADVANCE_VALUES: readonly string[] = LONG_TIME_ADVANCES;

const STAGE_TEMPO_LABELS: Readonly<Record<StageTempo, string>> = {
  buildup: '铺垫型',
  mixed: '起伏型',
  surge: '高压型',
  aftermath: '余波型',
};

/** Renders a tempo name for prompts/errors, e.g. `surge（高压型）`. */
export function describeStageTempo(tempo: StageTempo): string {
  return `${tempo}（${STAGE_TEMPO_LABELS[tempo]}）`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripReasoningBlocks(text: string): string {
  return text
    .replace(/<(?:thinking|think|thought|Analysis)(?:\s[^>]*)?>[\s\S]*?<\/(?:thinking|think|thought|Analysis)\s*>/gi, '')
    .trim();
}

function readXmlTag(text: string, tag: string): string {
  const regex = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}\\s*>`, 'i');
  const match = regex.exec(text);
  return match && typeof match[1] === 'string' ? match[1].trim() : '';
}

interface XmlTagEntry {
  readonly attributes: string;
  readonly value: string;
}

/**
 * All entries of one tag, keeping the opening tag's attribute segment.
 * The segment must start with whitespace (`(\s[^>]*)?`): a bare `[^>]*`
 * would let `<node…>` swallow `<node_title>`.
 */
function readXmlTagEntries(text: string, tag: string): XmlTagEntry[] {
  const pattern = new RegExp(`<${tag}(\\s[^>]*)?>([\\s\\S]*?)</${tag}\\s*>`, 'gi');
  const entries: XmlTagEntry[] = [];
  let match: RegExpExecArray | null = pattern.exec(text);
  while (match !== null) {
    const value = (match[2] ?? '').trim();
    if (value) entries.push({ attributes: match[1] ?? '', value });
    match = pattern.exec(text);
  }
  return entries;
}

// ─── Enum normalization (upstream alias tables, condensed comments) ──────────

const ENUM_VALUES: Record<OutlineEnumKind, readonly string[]> = {
  pacing: TURN_PACINGS,
  function: TURN_FUNCTIONS,
  mainline: TURN_MAINLINE_DELTAS,
  time: TURN_TIME_ADVANCES,
  tempo: STAGE_TEMPOS,
  role: STAGE_ROLES,
};

const ENUM_ALIASES: Record<OutlineEnumKind, Record<string, readonly string[]>> = {
  pacing: {
    setup: ['set_up', 'set-up', 'daily', 'low', 'calm', '铺垫', '日常', '低压', '平缓', '铺垫日常'],
    pressure: ['conflict', 'high', 'push', '冲突', '高压', '推进', '冲突推进', '压力'],
    turn: ['twist', 'reveal', 'turning', '转折', '揭示', '反转', '转折揭示'],
    cooldown: ['cool_down', 'cool-down', 'aftermath', 'recovery', 'rest', '余波', '消化', '余波消化', '缓和', '休整'],
  },
  function: {
    daily_bond: ['bond', 'relationship', 'daily-bond', 'dailybond', '关系日常', '关系', '相处', '感情日常'],
    daily_world: ['world', 'daily-world', 'dailyworld', 'slice_of_life', '世界日常', '世界', '风土', '世界侧写', '市井'],
    recovery: ['recover', 'heal', 'healing', 'rest', '恢复', '疗伤', '休养', '余波'],
    preparation: ['prepare', 'prep', '准备', '筹备', '备战'],
    training: ['train', 'practice', 'study', 'cultivation', '训练', '修炼', '学习', '成长', '练功'],
    economy: ['economic', 'business', 'trade', 'resource', '经营', '生产', '资源', '商业', '经济'],
    side_thread: ['side', 'sidethread', 'side-thread', 'subplot', '支线', '副线'],
    conflict: ['fight', 'battle', 'confrontation', '冲突', '对抗', '战斗', '危机'],
    reveal: ['revelation', 'twist', 'disclose', '揭示', '揭露', '反转', '揭秘'],
    payoff: ['pay_off', 'pay-off', 'fulfill', '兑现', '回收', '收束', '回报'],
    transition: ['transit', 'bridge', 'scene_change', '过渡', '转场', '衔接', '跳转'],
  },
  mainline: {
    hold: ['none', 'pause', 'stay', 'no', '不推进', '停驻', '保持', '不动', '停', '维持', '暂停'],
    micro: ['tiny', 'minor', 'small', '微', '微推进', '细微', '轻微'],
    step: ['advance', 'progress', 'forward', 'push', '推进', '前进', '一步', '推进一步'],
    milestone: ['major', 'big', 'climax', '里程碑', '重大', '关键节点', '阶段成果'],
  },
  time: {
    continuous: ['continue', 'immediate', 'immediately', 'now', 'cont', '紧接', '连续', '紧接着', '立刻', '同时', '接续'],
    same_day: ['sameday', 'same-day', 'today', 'later', '当天', '同日', '同一天', '稍后', '当日'],
    overnight: ['next_day', 'nextday', 'next-day', 'tomorrow', 'night', '隔夜', '次日', '第二天', '一夜', '翌日', '过夜'],
    days: ['day', 'few_days', 'several_days', '数日', '几天', '数天', '几日', '日后', '两三天'],
    weeks: ['week', 'few_weeks', '数周', '几周', '一周', '两周', '半月', '数星期'],
    months: ['month', 'few_months', '数月', '几个月', '一月', '一个月', '两月', '半年'],
    years: ['year', 'few_years', '数年', '几年', '一年', '多年', '经年'],
  },
  tempo: {
    buildup: ['build_up', 'build-up', 'setup', 'low', '铺垫', '铺垫型', '蓄力', '低压'],
    mixed: ['mix', 'normal', 'balanced', '起伏', '起伏型', '常规', '交替'],
    surge: ['high', 'climax', 'intense', '高压', '高压型', '决战', '爆发'],
    aftermath: ['after', 'recovery', 'cooldown', '余波', '余波型', '消化', '善后'],
  },
  role: {
    setup: ['opening', 'intro', 'introduction', '铺垫', '开局', '起始', '开篇', '建立'],
    development: ['develop', 'progress', 'middle', '发展', '推进', '展开', '中段'],
    escalation: ['escalate', 'rising', 'build', '升级', '升温', '加压', '激化'],
    turn: ['twist', 'turning', 'turning_point', 'midpoint', '转折', '反转', '中点'],
    payoff: ['climax', 'pay_off', 'resolution', '兑现', '高潮', '收束', '回收'],
    aftermath: ['after', 'cooldown', 'epilogue', 'wrap_up', '余波', '善后', '收尾', '尾声'],
  },
};

function compactEnumText(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '')
    .replace(/[。．.,，;；、]+$/g, '');
}

/**
 * Normalizes a model-written enum spelling (case, separators, known CN/EN
 * aliases) to its canonical value. Unrecognized text is returned compacted so
 * validators can diagnose it with the original spelling; blank input → null.
 */
export function normalizeOutlineEnum(kind: OutlineEnumKind, raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const compact: string = compactEnumText(raw);
  if (!compact) return null;
  const values: readonly string[] = ENUM_VALUES[kind];
  if (values.includes(compact)) return compact;
  const aliases: Record<string, readonly string[]> = ENUM_ALIASES[kind];
  for (const canonical of Object.keys(aliases)) {
    const list: readonly string[] = aliases[canonical] ?? [];
    if (list.some((alias: string): boolean => alias === compact)) return canonical;
  }
  // Chinese aliases match by containment (“余波消化轮” still reads as cooldown).
  const hasCjk: boolean = /[\u3400-\u9fff]/.test(compact);
  if (hasCjk) {
    for (const canonical of Object.keys(aliases)) {
      const list: readonly string[] = aliases[canonical] ?? [];
      if (list.some((alias: string): boolean => /[\u3400-\u9fff]/.test(alias) && compact.includes(alias))) {
        return canonical;
      }
    }
    const hit: string | undefined = values.find((value: string): boolean => compact.includes(value));
    if (hit !== undefined) return hit;
  }
  return compact;
}

/** Whether `value` is already a canonical enum value for `kind`. */
export function isOutlineEnumValue(kind: OutlineEnumKind, value: string | null | undefined): boolean {
  return typeof value === 'string' && ENUM_VALUES[kind].includes(value);
}

function isEnumOf<T extends string>(values: readonly T[], value: string | null): value is T {
  return value !== null && (values as readonly string[]).includes(value);
}

// ─── Turn marker extraction (attributes / child tags / bracket prefix) ───────

type TurnMarkerField = 'pacing' | 'function' | 'mainlineDelta' | 'timeAdvance' | 'timeAnchor';

interface TurnMarkers {
  pacing: string | null;
  function: string | null;
  mainlineDelta: string | null;
  timeAdvance: string | null;
  timeAnchor: string | null;
}

const ATTRIBUTE_ALIASES: Record<'pacing' | 'function' | 'mainline' | 'time' | 'anchor', readonly string[]> = {
  pacing: ['pacing', 'pace', 'tempo', '节奏', '压力'],
  function: ['function', 'func', 'fn', 'role', 'type', '功能', '叙事功能'],
  mainline: ['mainline', 'mainlinedelta', 'mainline_delta', 'main', 'delta', '主线', '主线增量'],
  time: ['time', 'timeadvance', 'time_advance', 'advance', 'span', '时间', '时间跨度'],
  anchor: ['anchor', 'timeanchor', 'time_anchor', '时间锚', '锚', '锚点'],
};

/** Reads one attribute by alias names; quoted values keep their spaces (anchor text). */
function readTagAttribute(attributes: string, names: readonly string[]): string {
  if (!attributes) return '';
  const pattern: RegExp = /([A-Za-z_\u3400-\u9fff][\w\-\u3400-\u9fff]*)\s*[=：:]\s*(?:"([^"]*)"|“([^”]*)”|'([^']*)'|‘([^’]*)’|([^\s"'“”‘’>]+))/g;
  let match: RegExpExecArray | null = pattern.exec(attributes);
  while (match !== null) {
    const name: string = (match[1] ?? '').toLowerCase();
    if (names.includes(name)) {
      return (match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6] ?? '').trim();
    }
    match = pattern.exec(attributes);
  }
  return '';
}

function emptyMarkers(): TurnMarkers {
  return { pacing: null, function: null, mainlineDelta: null, timeAdvance: null, timeAnchor: null };
}

function assignMarker(target: TurnMarkers, key: TurnMarkerField, raw: string | null): void {
  if (raw === null || raw === '') return;
  if (target[key] !== null) return;
  if (key === 'timeAnchor') {
    target.timeAnchor = raw.trim();
    return;
  }
  const kind: OutlineEnumKind = key === 'mainlineDelta' ? 'mainline' : key === 'timeAdvance' ? 'time' : key;
  target[key] = normalizeOutlineEnum(kind, raw);
}

function assignFromPairs(target: TurnMarkers, pairs: readonly string[]): boolean {
  let any = false;
  for (const pair of pairs) {
    const match: RegExpMatchArray | null = pair.match(/^\s*([A-Za-z_\u3400-\u9fff][\w\-\u3400-\u9fff]*)\s*[=：:]\s*(.+?)\s*$/);
    if (!match) continue;
    const name: string = (match[1] ?? '').toLowerCase();
    const value: string = (match[2] ?? '').replace(/^["'“”‘’]+|["'“”‘’]+$/g, '');
    for (const aliasKey of Object.keys(ATTRIBUTE_ALIASES) as Array<keyof typeof ATTRIBUTE_ALIASES>) {
      const names: readonly string[] = ATTRIBUTE_ALIASES[aliasKey];
      if (!names.includes(name)) continue;
      const field: TurnMarkerField =
        aliasKey === 'mainline' ? 'mainlineDelta' : aliasKey === 'time' ? 'timeAdvance' : aliasKey === 'anchor' ? 'timeAnchor' : aliasKey;
      assignMarker(target, field, value);
      any = true;
    }
  }
  return any;
}

/**
 * Strips a leading bracket marker prefix: `[setup|daily_bond|hold|days|锚]`
 * (positional) or `[pacing=setup; time=days]` (pairs). A bracket whose first
 * positional piece is not a pacing value is prose (e.g. 【回忆】) and is kept.
 */
function readBracketPrefix(goal: string, target: TurnMarkers): string {
  const match: RegExpMatchArray | null = goal.match(/^\s*[\[【]([^\]】]{1,160})[\]】]\s*/);
  if (!match) return goal;
  const body: string = match[1] ?? '';
  const pieces: string[] = body
    .split(/[|｜,，;；/]/)
    .map((piece: string): string => piece.trim())
    .filter((piece: string): boolean => piece.length > 0);
  if (pieces.length === 0) return goal;
  const looksLikePairs: boolean = pieces.some((piece: string): boolean => /[=：:]/.test(piece));
  if (looksLikePairs) {
    if (!assignFromPairs(target, pieces)) return goal;
    return goal.slice(match[0].length);
  }
  const first: string | undefined = pieces[0];
  const pacing: string | null = normalizeOutlineEnum('pacing', first ?? null);
  if (!isOutlineEnumValue('pacing', pacing)) return goal;
  const keys: readonly TurnMarkerField[] = ['pacing', 'function', 'mainlineDelta', 'timeAdvance', 'timeAnchor'];
  pieces.slice(0, keys.length).forEach((piece: string, index: number): void => {
    const key: TurnMarkerField | undefined = keys[index];
    if (key !== undefined) assignMarker(target, key, piece);
  });
  return goal.slice(match[0].length);
}

/** Strips `<pacing>…</pacing>`-style child markers from a turn body; unwraps `<goal>…</goal>`. */
function readChildMarkers(value: string, target: TurnMarkers): string {
  let rest: string = value;
  for (const aliasKey of Object.keys(ATTRIBUTE_ALIASES) as Array<keyof typeof ATTRIBUTE_ALIASES>) {
    const field: TurnMarkerField =
      aliasKey === 'mainline' ? 'mainlineDelta' : aliasKey === 'time' ? 'timeAdvance' : aliasKey === 'anchor' ? 'timeAnchor' : aliasKey;
    for (const name of ATTRIBUTE_ALIASES[aliasKey]) {
      const pattern = new RegExp(`<${name}\\s*>([\\s\\S]*?)</${name}\\s*>`, 'i');
      const match: RegExpMatchArray | null = rest.match(pattern);
      if (!match) continue;
      assignMarker(target, field, (match[1] ?? '').trim());
      rest = rest.replace(pattern, '');
    }
  }
  const goalMatch: RegExpMatchArray | null = rest.match(/<goal\s*>([\s\S]*?)<\/goal\s*>/i);
  if (goalMatch) rest = goalMatch[1] ?? rest;
  return rest.trim();
}

export interface ParsedOutlineTurn {
  readonly goal: string;
  readonly pacing: string | null;
  readonly function: string | null;
  readonly mainlineDelta: string | null;
  readonly timeAdvance: string | null;
  readonly timeAnchor: string | null;
}

export interface ParsedOutlineNode {
  readonly title: string;
  readonly goal: string;
  readonly turns: ParsedOutlineTurn[];
}

export interface ParsedOutlineTags {
  readonly title: string;
  readonly goal: string;
  /** Alias-normalized stage tempo spelling (validity decided by the validator). */
  readonly tempo: string | null;
  readonly role: string | null;
  readonly timeSpanGoal: string | null;
  readonly nodes: ParsedOutlineNode[];
}

function parseTurnEntry(entry: XmlTagEntry): ParsedOutlineTurn {
  const markers: TurnMarkers = emptyMarkers();
  assignMarker(markers, 'pacing', readTagAttribute(entry.attributes, ATTRIBUTE_ALIASES.pacing));
  assignMarker(markers, 'function', readTagAttribute(entry.attributes, ATTRIBUTE_ALIASES.function));
  assignMarker(markers, 'mainlineDelta', readTagAttribute(entry.attributes, ATTRIBUTE_ALIASES.mainline));
  assignMarker(markers, 'timeAdvance', readTagAttribute(entry.attributes, ATTRIBUTE_ALIASES.time));
  assignMarker(markers, 'timeAnchor', readTagAttribute(entry.attributes, ATTRIBUTE_ALIASES.anchor));
  const afterChildren: string = readChildMarkers(entry.value, markers);
  const goal: string = readBracketPrefix(afterChildren, markers).trim();
  return { goal, ...markers };
}

/**
 * Leniently extracts the `d681465c` tag structure (stage title/goal/tempo/role,
 * nodes with per-turn 4D markers). Returns null when there is no `<node>` at all.
 * Enum spellings are alias-normalized; legality is the validator's call.
 */
export function parseOutlineTags(rawText: string): ParsedOutlineTags | null {
  const text: string = typeof rawText === 'string' ? stripReasoningBlocks(rawText) : '';
  if (!text.trim()) return null;
  const nodeEntries: XmlTagEntry[] = readXmlTagEntries(text, 'node');
  if (nodeEntries.length === 0) return null;
  const nodes: ParsedOutlineNode[] = nodeEntries.map((entry: XmlTagEntry): ParsedOutlineNode => {
    const block: string = entry.value;
    const turns: ParsedOutlineTurn[] = readXmlTagEntries(block, 'turn')
      .map((turnEntry: XmlTagEntry): ParsedOutlineTurn => parseTurnEntry(turnEntry))
      .filter((turn: ParsedOutlineTurn): boolean => turn.goal.length > 0);
    return { title: readXmlTag(block, 'node_title'), goal: readXmlTag(block, 'node_goal'), turns };
  });
  const tempoRaw: string = readXmlTag(text, 'stage_tempo');
  const roleRaw: string = readXmlTag(text, 'stage_role');
  const spanRaw: string = readXmlTag(text, 'stage_time_span');
  return {
    title: readXmlTag(text, 'stage_title'),
    goal: readXmlTag(text, 'stage_goal'),
    tempo: tempoRaw ? normalizeOutlineEnum('tempo', tempoRaw) : null,
    role: roleRaw ? normalizeOutlineEnum('role', roleRaw) : null,
    timeSpanGoal: spanRaw ? spanRaw : null,
    nodes,
  };
}

/** Converts lenient markers into a typed beat; unrecognized spellings land in `rawInvalid`. */
function buildOutlineTurnBeat(turn: ParsedOutlineTurn, nodeIndex?: number): OutlineTurnBeat {
  const rawInvalid: Partial<Record<OutlineTurnFieldName, string>> = {};
  if (turn.pacing !== null && !isEnumOf(TURN_PACINGS, turn.pacing)) rawInvalid.pacing = turn.pacing;
  if (turn.function !== null && !isEnumOf(TURN_FUNCTIONS, turn.function)) rawInvalid.function = turn.function;
  if (turn.mainlineDelta !== null && !isEnumOf(TURN_MAINLINE_DELTAS, turn.mainlineDelta)) {
    rawInvalid.mainlineDelta = turn.mainlineDelta;
  }
  if (turn.timeAdvance !== null && !isEnumOf(TURN_TIME_ADVANCES, turn.timeAdvance)) {
    rawInvalid.timeAdvance = turn.timeAdvance;
  }
  const pacing: TurnPacing | undefined = isEnumOf(TURN_PACINGS, turn.pacing) ? turn.pacing : undefined;
  const fn: TurnFunction | undefined = isEnumOf(TURN_FUNCTIONS, turn.function) ? turn.function : undefined;
  const mainline: TurnMainlineDelta | undefined = isEnumOf(TURN_MAINLINE_DELTAS, turn.mainlineDelta)
    ? turn.mainlineDelta
    : undefined;
  const time: TurnTimeAdvance | undefined = isEnumOf(TURN_TIME_ADVANCES, turn.timeAdvance) ? turn.timeAdvance : undefined;
  const anchor: string | undefined = turn.timeAnchor !== null && turn.timeAnchor.trim().length > 0 ? turn.timeAnchor.trim() : undefined;
  return {
    goal: turn.goal,
    ...(nodeIndex !== undefined ? { nodeIndex } : {}),
    ...(pacing !== undefined ? { pacing } : {}),
    ...(fn !== undefined ? { function: fn } : {}),
    ...(mainline !== undefined ? { mainlineDelta: mainline, mainline } : {}),
    ...(time !== undefined ? { timeAdvance: time, time } : {}),
    ...(anchor !== undefined ? { timeAnchor: anchor, anchor } : {}),
    ...(Object.keys(rawInvalid).length > 0 ? { rawInvalid } : {}),
  };
}

function beatHasRichData(beat: OutlineTurnBeat): boolean {
  return (
    beat.pacing !== undefined ||
    beat.function !== undefined ||
    beat.mainlineDelta !== undefined ||
    beat.timeAdvance !== undefined ||
    beat.timeAnchor !== undefined ||
    beat.rawInvalid !== undefined
  );
}

/**
 * Parses `d681465c`'s XML outline tag protocol:
 * `<stage_title>`, `<stage_goal>`, `<stage_tempo>`, `<stage_role>`,
 * `<node>` (`<node_title>`, `<node_goal>`, `<turn pacing=… function=… mainline=… time=… anchor=…>`).
 * Legacy `beats` strings are built exactly as before; rich fields ride along.
 */
export function parseOutlineFromXmlTags(rawText: string, stageIndex: number): RichStageOutline | null {
  const cleaned: string = stripReasoningBlocks(rawText);
  if (!cleaned) return null;

  const parsed: ParsedOutlineTags | null = parseOutlineTags(cleaned);
  const beats: string[] = [];
  const turns: OutlineTurnBeat[] = [];
  const nodes: OutlineNode[] = [];

  if (parsed !== null) {
    parsed.nodes.forEach((node: ParsedOutlineNode, nodeIndex: number): void => {
      const nodeTurns: OutlineTurnBeat[] = node.turns.map((turn: ParsedOutlineTurn): OutlineTurnBeat =>
        buildOutlineTurnBeat(turn, nodeIndex),
      );
      if (nodeTurns.length > 0) {
        for (const beat of nodeTurns) {
          turns.push(beat);
          beats.push(node.title ? `${node.title}: ${beat.goal}` : beat.goal);
        }
      } else if (node.goal) {
        beats.push(node.title ? `${node.title}: ${node.goal}` : node.goal);
      } else if (node.title) {
        beats.push(node.title);
      }
      nodes.push({ title: node.title, goal: node.goal, turns: nodeTurns });
    });
  }

  // Fallback for bare <turn> elements without <node> wrapper (legacy behavior).
  if (beats.length === 0) {
    for (const entry of readXmlTagEntries(cleaned, 'turn')) {
      const beat: OutlineTurnBeat = buildOutlineTurnBeat(parseTurnEntry(entry));
      turns.push(beat);
      beats.push(beat.goal);
    }
  }

  const title: string = parsed?.title ?? readXmlTag(cleaned, 'stage_title');
  const goal: string = parsed?.goal ?? readXmlTag(cleaned, 'stage_goal');
  if (!title && !goal && beats.length === 0) {
    return null;
  }

  const tempo: StageTempo | undefined = isEnumOf(STAGE_TEMPOS, parsed?.tempo ?? null) ? (parsed?.tempo as StageTempo) : undefined;
  const role: StageRole | undefined = isEnumOf(STAGE_ROLES, parsed?.role ?? null) ? (parsed?.role as StageRole) : undefined;
  const rawTempo: string | undefined = parsed?.tempo ?? undefined;
  const rawRole: string | undefined = parsed?.role ?? undefined;
  const tempoInvalid: { tempo?: string; role?: string } = {
    ...(rawTempo !== undefined && tempo === undefined ? { tempo: rawTempo } : {}),
    ...(rawRole !== undefined && role === undefined ? { role: rawRole } : {}),
  };

  return {
    stageIndex,
    title,
    goal,
    beats,
    targetTurns: beats.length,
    status: 'awaiting_review',
    ...(tempo !== undefined ? { tempo, stageTempo: tempo } : {}),
    ...(role !== undefined ? { role, stageRole: role } : {}),
    ...(parsed?.timeSpanGoal ? { timeSpanGoal: parsed.timeSpanGoal } : {}),
    ...(Object.keys(tempoInvalid).length > 0 ? { rawInvalid: tempoInvalid } : {}),
    ...(turns.length > 0 ? { turns } : {}),
    ...(nodes.length > 0 ? { nodes } : {}),
  };
}

function normalizeBeats(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const beats: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const trimmed: string = item.trim();
      if (trimmed.length > 0) {
        beats.push(trimmed);
      }
    }
  }
  return beats;
}

/** Case-insensitive record lookup by candidate keys (JSON shapes vary in casing). */
function findValueByKeys(source: Record<string, unknown>, keys: readonly string[]): unknown {
  const wanted: ReadonlySet<string> = new Set(keys.map((key: string): string => key.toLowerCase()));
  for (const key of Object.keys(source)) {
    if (wanted.has(key.toLowerCase())) return source[key];
  }
  return undefined;
}

function findStringByKeys(source: Record<string, unknown>, keys: readonly string[]): string {
  const value: unknown = findValueByKeys(source, keys);
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function readRecordEnum(
  source: Record<string, unknown>,
  keys: readonly string[],
  kind: OutlineEnumKind,
): { readonly value: string | null; readonly invalid: string | null } {
  const rawValue: unknown = findValueByKeys(source, keys);
  const rawText: string = typeof rawValue === 'string' ? rawValue : typeof rawValue === 'number' ? String(rawValue) : '';
  if (!rawText.trim()) return { value: null, invalid: null };
  const normalized: string | null = normalizeOutlineEnum(kind, rawText);
  if (isOutlineEnumValue(kind, normalized)) return { value: normalized, invalid: null };
  return { value: null, invalid: normalized };
}

const JSON_TURN_GOAL_KEYS: readonly string[] = ['goal', 'text', 'content', 'title'];

function buildJsonTurnBeat(record: Record<string, unknown>, nodeIndex?: number): OutlineTurnBeat | null {
  const goal: string = findStringByKeys(record, JSON_TURN_GOAL_KEYS);
  if (!goal) return null;
  const pacing: { readonly value: string | null; readonly invalid: string | null } = readRecordEnum(
    record,
    ['pacing', 'pace', 'tempo', '节奏', '压力'],
    'pacing',
  );
  const fn: { readonly value: string | null; readonly invalid: string | null } = readRecordEnum(
    record,
    ['function', 'func', 'fn', 'role', 'type', '功能'],
    'function',
  );
  const mainline: { readonly value: string | null; readonly invalid: string | null } = readRecordEnum(
    record,
    ['mainline', 'mainlineDelta', 'mainline_delta', 'main', 'delta', '主线'],
    'mainline',
  );
  const time: { readonly value: string | null; readonly invalid: string | null } = readRecordEnum(
    record,
    ['time', 'timeAdvance', 'time_advance', 'advance', 'span', '时间'],
    'time',
  );
  const anchor: string = findStringByKeys(record, ['anchor', 'timeAnchor', 'time_anchor', '时间锚']);
  const rawInvalid: Partial<Record<OutlineTurnFieldName, string>> = {};
  if (pacing.invalid !== null) rawInvalid.pacing = pacing.invalid;
  if (fn.invalid !== null) rawInvalid.function = fn.invalid;
  if (mainline.invalid !== null) rawInvalid.mainlineDelta = mainline.invalid;
  if (time.invalid !== null) rawInvalid.timeAdvance = time.invalid;
  return {
    goal,
    ...(nodeIndex !== undefined ? { nodeIndex } : {}),
    ...(pacing.value !== null ? { pacing: pacing.value as TurnPacing } : {}),
    ...(fn.value !== null ? { function: fn.value as TurnFunction } : {}),
    ...(mainline.value !== null
      ? { mainlineDelta: mainline.value as TurnMainlineDelta, mainline: mainline.value as TurnMainlineDelta }
      : {}),
    ...(time.value !== null ? { timeAdvance: time.value as TurnTimeAdvance, time: time.value as TurnTimeAdvance } : {}),
    ...(anchor ? { timeAnchor: anchor, anchor } : {}),
    ...(Object.keys(rawInvalid).length > 0 ? { rawInvalid } : {}),
  };
}

function extractJsonCandidateCandidates(obj: Record<string, unknown>): {
  readonly beats: string[];
  readonly turns: OutlineTurnBeat[];
  readonly nodes: OutlineNode[];
  readonly hasRich: boolean;
} {
  const rawNodes: unknown = obj['nodes'];
  if (Array.isArray(rawNodes) && rawNodes.length > 0) {
    const beats: string[] = [];
    const turns: OutlineTurnBeat[] = [];
    const nodes: OutlineNode[] = [];
    rawNodes.forEach((nodeRaw: unknown, nodeIndex: number): void => {
      if (!isRecord(nodeRaw)) return;
      const nodeTitle: string = findStringByKeys(nodeRaw, ['title', 'node_title', 'nodeTitle']);
      const nodeGoal: string = findStringByKeys(nodeRaw, ['goal', 'node_goal', 'nodeGoal']);
      const nodeTurns: OutlineTurnBeat[] = [];
      const rawTurns: unknown = nodeRaw['turns'];
      if (Array.isArray(rawTurns)) {
        for (const turnRaw of rawTurns) {
          if (!isRecord(turnRaw)) continue;
          const beat: OutlineTurnBeat | null = buildJsonTurnBeat(turnRaw, nodeIndex);
          if (!beat) continue;
          nodeTurns.push(beat);
          turns.push(beat);
          beats.push(nodeTitle ? `${nodeTitle}: ${beat.goal}` : beat.goal);
        }
      }
      if (nodeTurns.length === 0 && nodeGoal) {
        beats.push(nodeTitle ? `${nodeTitle}: ${nodeGoal}` : nodeGoal);
      }
      nodes.push({ title: nodeTitle, goal: nodeGoal, turns: nodeTurns });
    });
    return { beats, turns, nodes, hasRich: turns.length > 0 };
  }

  const rawBeats: unknown = obj['beats'];
  if (Array.isArray(rawBeats)) {
    const beats: string[] = [];
    const turns: OutlineTurnBeat[] = [];
    let hasRich = false;
    for (const item of rawBeats) {
      if (typeof item === 'string') {
        const trimmed: string = item.trim();
        if (!trimmed) continue;
        beats.push(trimmed);
        turns.push({ goal: trimmed });
      } else if (isRecord(item)) {
        const beat: OutlineTurnBeat | null = buildJsonTurnBeat(item);
        if (!beat) continue;
        beats.push(beat.goal);
        turns.push(beat);
        if (beatHasRichData(beat)) hasRich = true;
      }
    }
    return { beats, turns, nodes: [], hasRich };
  }

  const rawTurnsTop: unknown = obj['turns'];
  if (Array.isArray(rawTurnsTop)) {
    const beats: string[] = [];
    const turns: OutlineTurnBeat[] = [];
    for (const item of rawTurnsTop) {
      if (!isRecord(item)) continue;
      const beat: OutlineTurnBeat | null = buildJsonTurnBeat(item);
      if (!beat) continue;
      beats.push(beat.goal);
      turns.push(beat);
    }
    return { beats, turns, nodes: [], hasRich: turns.some((beat: OutlineTurnBeat): boolean => beatHasRichData(beat)) };
  }

  return { beats: normalizeBeats(obj['beats']), turns: [], nodes: [], hasRich: false };
}

function extractJsonCandidates(rawText: string): string[] {
  const candidates: string[] = [];
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null = fenceRegex.exec(rawText);
  while (match !== null) {
    const body: string | undefined = match[1]?.trim();
    if (body && body.length > 0) {
      candidates.push(body);
    }
    match = fenceRegex.exec(rawText);
  }

  const trimmed: string = rawText.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    candidates.push(trimmed);
  } else {
    const firstBrace: number = trimmed.indexOf('{');
    const lastBrace: number = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
    }
  }

  return candidates;
}

function parseOutlineFromJsonObject(obj: Record<string, unknown>, stageIndex: number): RichStageOutline | null {
  const title: string = findStringByKeys(obj, ['title', 'stage_title', 'stageTitle']);
  const goal: string = findStringByKeys(obj, ['goal', 'stage_goal', 'stageGoal']);
  const extracted: { readonly beats: string[]; readonly turns: OutlineTurnBeat[]; readonly nodes: OutlineNode[]; readonly hasRich: boolean } =
    extractJsonCandidateCandidates(obj);
  const beats: string[] = extracted.beats;

  if (title.length === 0 && goal.length === 0 && beats.length === 0) {
    return null;
  }

  let targetTurns: number;
  const rawTurns: unknown = Object.prototype.hasOwnProperty.call(obj, 'targetTurns') ? obj['targetTurns'] : obj['target_turns'];

  if (typeof rawTurns === 'number' && Number.isFinite(rawTurns)) {
    targetTurns = Math.trunc(rawTurns);
  } else if (typeof rawTurns === 'string' && rawTurns.trim().length > 0) {
    const parsedNum: number = Number(rawTurns.trim());
    targetTurns = Number.isFinite(parsedNum) ? Math.trunc(parsedNum) : beats.length;
  } else {
    targetTurns = beats.length;
  }

  const rawStatus: unknown = obj['status'];
  const status: ContinuationStageStatus =
    typeof rawStatus === 'string' && VALID_STAGE_STATUSES.has(rawStatus as ContinuationStageStatus)
      ? (rawStatus as ContinuationStageStatus)
      : 'awaiting_review';

  const tempo: { readonly value: string | null; readonly invalid: string | null } = readRecordEnum(
    obj,
    ['tempo', 'stage_tempo', 'stageTempo'],
    'tempo',
  );
  const role: { readonly value: string | null; readonly invalid: string | null } = readRecordEnum(
    obj,
    ['role', 'stage_role', 'stageRole'],
    'role',
  );
  const timeSpanGoal: string = findStringByKeys(obj, ['timeSpanGoal', 'stage_time_span', 'time_span']);
  const stageRawInvalid: { tempo?: string; role?: string } = {
    ...(tempo.invalid !== null ? { tempo: tempo.invalid } : {}),
    ...(role.invalid !== null ? { role: role.invalid } : {}),
  };

  return {
    stageIndex,
    title,
    goal,
    beats,
    targetTurns,
    status,
    ...(tempo.value !== null ? { tempo: tempo.value as StageTempo, stageTempo: tempo.value as StageTempo } : {}),
    ...(role.value !== null ? { role: role.value as StageRole, stageRole: role.value as StageRole } : {}),
    ...(timeSpanGoal ? { timeSpanGoal } : {}),
    ...(Object.keys(stageRawInvalid).length > 0 ? { rawInvalid: stageRawInvalid } : {}),
    ...(extracted.hasRich && extracted.turns.length > 0 ? { turns: extracted.turns } : {}),
    ...(extracted.nodes.length > 0 ? { nodes: extracted.nodes } : {}),
  };
}

function stripMarkdownEmphasis(value: string): string {
  return value.replace(/^\*\*|\*\*$/g, '').trim();
}

function parseOutlineFromMarkdown(rawText: string, stageIndex: number): RichStageOutline | null {
  const lines: string[] = rawText.split(/\r?\n/);
  let title = '';
  let goal = '';
  let explicitTargetTurns: number | null = null;
  const beats: string[] = [];
  const beatTurns: OutlineTurnBeat[] = [];
  const fallbackListItems: string[] = [];
  const fallbackTurns: OutlineTurnBeat[] = [];
  let inBeatsSection = false;
  let tempoRawLine = '';
  let roleRawLine = '';
  let timeSpanGoalLine = '';

  const titleFieldRe = /^(?:\*\*)?(?:title|stage\s*title|标题|阶段标题)(?:\*\*)?\s*[:：]\s*(.+)$/i;
  const goalFieldRe = /^(?:\*\*)?(?:goal|objective|目标|阶段目标)(?:\*\*)?\s*[:：]\s*(.+)$/i;
  const turnsFieldRe = /^(?:\*\*)?(?:target\s*turns?|turns?|targetTurns|目标轮数|预计轮数|轮数)(?:\*\*)?\s*[:：]\s*(-)?\s*(\d+)/i;
  const beatsHeaderRe = /^(?:#{1,6}\s*|\*\*)?(?:beats|plot\s*beats|steps|节拍|剧情节拍|步骤)(?:\*\*)?\s*[:：]?\s*$/i;
  const headingTitleRe = /^#{1,3}\s+(?:(?:stage|阶段)\s*\d*\s*[:：\-—]?\s*)?(.+)$/i;
  const bulletRe = /^(?:[-*•]|\d+[.)、])\s+(.+)$/;
  const tempoFieldRe = /^(?:\*\*)?(?:stage\s*tempo|tempo|节奏形态|阶段形态)(?:\*\*)?\s*[:：]\s*(.+)$/i;
  const roleFieldRe = /^(?:\*\*)?(?:stage\s*role|role|结构职责|阶段职责)(?:\*\*)?\s*[:：]\s*(.+)$/i;
  const timeSpanFieldRe = /^(?:\*\*)?(?:stage\s*time\s*span|time\s*span|timeSpanGoal|时间跨度|预计时间)(?:\*\*)?\s*[:：]\s*(.+)$/i;

  for (const rawLine of lines) {
    const line: string = rawLine.trim();
    if (line.length === 0) {
      continue;
    }

    if (beatsHeaderRe.test(line)) {
      inBeatsSection = true;
      continue;
    }

    const tempoMatch: RegExpExecArray | null = tempoFieldRe.exec(line);
    if (tempoMatch && tempoMatch[1]) {
      tempoRawLine = stripMarkdownEmphasis(tempoMatch[1]);
      inBeatsSection = false;
      continue;
    }

    const roleMatch: RegExpExecArray | null = roleFieldRe.exec(line);
    if (roleMatch && roleMatch[1]) {
      roleRawLine = stripMarkdownEmphasis(roleMatch[1]);
      inBeatsSection = false;
      continue;
    }

    const spanMatch: RegExpExecArray | null = timeSpanFieldRe.exec(line);
    if (spanMatch && spanMatch[1]) {
      timeSpanGoalLine = stripMarkdownEmphasis(spanMatch[1]);
      inBeatsSection = false;
      continue;
    }

    const titleMatch: RegExpExecArray | null = titleFieldRe.exec(line);
    if (titleMatch && titleMatch[1]) {
      title = stripMarkdownEmphasis(titleMatch[1]);
      inBeatsSection = false;
      continue;
    }

    const goalMatch: RegExpExecArray | null = goalFieldRe.exec(line);
    if (goalMatch && goalMatch[1]) {
      goal = stripMarkdownEmphasis(goalMatch[1]);
      inBeatsSection = false;
      continue;
    }

    const turnsMatch: RegExpExecArray | null = turnsFieldRe.exec(line);
    if (turnsMatch && turnsMatch[2]) {
      const parsed: number = Number.parseInt(turnsMatch[2], 10);
      // Only positive turn counts are honored; 0/negative falls back to beat count.
      if (turnsMatch[1] === undefined && Number.isFinite(parsed) && parsed >= 1) {
        explicitTargetTurns = parsed;
      }
      inBeatsSection = false;
      continue;
    }

    if (line.startsWith('#')) {
      const headingMatch: RegExpExecArray | null = headingTitleRe.exec(line);
      if (headingMatch && headingMatch[1] && title.length === 0) {
        title = stripMarkdownEmphasis(headingMatch[1]);
      }
      inBeatsSection = false;
      continue;
    }

    const bulletMatch: RegExpExecArray | null = bulletRe.exec(line);
    if (bulletMatch && bulletMatch[1]) {
      const item: string = bulletMatch[1].trim();
      if (item.length > 0) {
        const markers: TurnMarkers = emptyMarkers();
        const goalText: string = readBracketPrefix(item, markers).trim();
        const beat: OutlineTurnBeat = buildOutlineTurnBeat({ goal: goalText, ...markers });
        if (inBeatsSection) {
          beats.push(goalText);
          beatTurns.push(beat);
        } else {
          fallbackListItems.push(goalText);
          fallbackTurns.push(beat);
        }
      }
    }
  }

  const finalBeats: string[] = beats.length > 0 ? beats : fallbackListItems;
  const finalTurns: OutlineTurnBeat[] = beats.length > 0 ? beatTurns : fallbackTurns;
  if (title.length === 0 || finalBeats.length === 0) {
    return null;
  }

  const tempoNorm: string | null = tempoRawLine ? normalizeOutlineEnum('tempo', tempoRawLine) : null;
  const roleNorm: string | null = roleRawLine ? normalizeOutlineEnum('role', roleRawLine) : null;
  const tempoValid: boolean = isOutlineEnumValue('tempo', tempoNorm);
  const roleValid: boolean = isOutlineEnumValue('role', roleNorm);
  const stageRawInvalid: { tempo?: string; role?: string } = {
    ...(tempoNorm !== null && !tempoValid ? { tempo: tempoNorm } : {}),
    ...(roleNorm !== null && !roleValid ? { role: roleNorm } : {}),
  };
  const hasRichTurns: boolean = finalTurns.some((beat: OutlineTurnBeat): boolean => beatHasRichData(beat));

  return {
    stageIndex,
    title,
    goal,
    beats: finalBeats,
    targetTurns: explicitTargetTurns !== null ? explicitTargetTurns : finalBeats.length,
    status: 'awaiting_review',
    ...(tempoValid ? { tempo: tempoNorm as StageTempo, stageTempo: tempoNorm as StageTempo } : {}),
    ...(roleValid ? { role: roleNorm as StageRole, stageRole: roleNorm as StageRole } : {}),
    ...(timeSpanGoalLine ? { timeSpanGoal: timeSpanGoalLine } : {}),
    ...(Object.keys(stageRawInvalid).length > 0 ? { rawInvalid: stageRawInvalid } : {}),
    ...(hasRichTurns ? { turns: finalTurns } : {}),
  };
}

// ─── Rich accessors & pacing primitives ──────────────────────────────────────

function runtimeTurnField(beat: OutlineTurnBeat, field: OutlineTurnFieldName): string | undefined {
  const record: Record<string, unknown> = beat as unknown as Record<string, unknown>;
  const keys: readonly string[] =
    field === 'pacing'
      ? ['pacing']
      : field === 'function'
        ? ['function']
        : field === 'mainlineDelta'
          ? ['mainlineDelta', 'mainline']
          : ['timeAdvance', 'time'];
  for (const key of keys) {
    const value: unknown = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function runtimeTurnAnchor(beat: OutlineTurnBeat): string | undefined {
  const record: Record<string, unknown> = beat as unknown as Record<string, unknown>;
  for (const key of ['timeAnchor', 'anchor'] as const) {
    const value: unknown = record[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

/** All planned turns of an outline: rich turns if present, else synthesized from `beats`. */
export function listOutlineTurns(outline: StageOutline): OutlineTurnBeat[] {
  const rich: RichStageOutline = outline as RichStageOutline;
  if (Array.isArray(rich.turns) && rich.turns.length > 0) {
    return rich.turns.slice();
  }
  if (Array.isArray(rich.nodes) && rich.nodes.length > 0) {
    const flat: OutlineTurnBeat[] = [];
    for (const node of rich.nodes) {
      for (const turn of node.turns) flat.push(turn);
    }
    if (flat.length > 0) return flat;
  }
  return outline.beats.map((goal: string): OutlineTurnBeat => ({ goal }));
}

function isPressureSidePacing(pacing: string | undefined): boolean {
  return pacing === 'pressure' || pacing === 'turn';
}

function isDowntimePacing(pacing: string | undefined): boolean {
  return pacing === 'setup' || pacing === 'cooldown';
}

/** Counts consecutive pressure-side (pressure/turn) turns ending at the tail of `turns`. */
export function countTrailingPressureTurns(turns: readonly OutlineTurnBeat[]): number {
  let streak = 0;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const beat: OutlineTurnBeat | undefined = turns[index];
    if (!beat || !isPressureSidePacing(runtimeTurnField(beat, 'pacing'))) break;
    streak += 1;
  }
  return streak;
}

const TURN_FIELD_LABELS: Record<'pacing' | 'function' | 'mainlineDelta' | 'timeAdvance' | 'timeAnchor' | 'tempo' | 'role', string> = {
  pacing: 'pacing（setup / pressure / turn / cooldown）',
  function: 'function（daily_bond / daily_world / recovery / preparation / training / economy / side_thread / conflict / reveal / payoff / transition）',
  mainlineDelta: 'mainline（hold / micro / step / milestone）',
  timeAdvance: 'time（continuous / same_day / overnight / days / weeks / months / years）',
  timeAnchor: 'anchor（time 为 weeks / months / years 时的相对时间锚，如「入城后的第七天」）',
  tempo: 'tempo（buildup / mixed / surge / aftermath）',
  role: 'role（setup / development / escalation / turn / payoff / aftermath）',
};

const FIELD_REPAIR: Record<OutlineTurnFieldName, (path: string) => string> = {
  pacing: (path: string): string => `给 ${path} 补 pacing，只能填 setup / pressure / turn / cooldown，并让低压轮（setup / cooldown）满足该阶段形态的下限。`,
  function: (path: string): string =>
    `给 ${path} 补 function，只能填 daily_bond / daily_world / recovery / preparation / training / economy / side_thread / conflict / reveal / payoff / transition。`,
  mainlineDelta: (path: string): string => `给 ${path} 补 mainline，只能填 hold / micro / step / milestone。`,
  timeAdvance: (path: string): string =>
    `给 ${path} 补 time，只能填 continuous / same_day / overnight / days / weeks / months / years；跨度较大（weeks / months / years）时必须同时提供 anchor。`,
};

function goalHeadOf(goal: string): string {
  const flat: string = goal.replace(/\s+/g, ' ').trim();
  return flat.length <= 24 ? flat : `${flat.slice(0, 24)}…`;
}

interface PacingCheckOutcome {
  readonly errors: string[];
  readonly diagnostics: OutlineFieldDiagnostic[];
}

/**
 * Upstream rhythm rules over the paced turns:
 * 1) no two consecutive surge stages;
 * 2) per-tempo downtime floor (setup+cooldown share);
 * 3) cross-stage consecutive pressure/turn cap (surge exempt, 0 disables).
 */
function checkOutlinePacing(
  turns: readonly OutlineTurnBeat[],
  options: {
    readonly tempo: StageTempo;
    readonly previousTempo: StageTempo | null;
    readonly leadingPressureStreak: number;
    readonly maxConsecutivePressureTurns: number;
  },
): PacingCheckOutcome {
  const errors: string[] = [];
  const diagnostics: OutlineFieldDiagnostic[] = [];
  const { tempo, previousTempo } = options;

  if (tempo === 'surge' && previousTempo === 'surge') {
    const message: string =
      `不能连续两个高压型阶段：上一阶段已经是 ${describeStageTempo('surge')}，本阶段的 <stage_tempo> 请改成 aftermath（先把上一段的代价落地）或 mixed（松紧交替推进）。`;
    errors.push(message);
    diagnostics.push({
      field: 'tempo',
      path: 'stage_tempo',
      severity: 'error',
      message,
      repair: '把 <stage_tempo> 改成 aftermath 或 mixed，不要连续两个 surge 阶段。',
    });
  }

  const pacedTurns: OutlineTurnBeat[] = turns.filter((beat: OutlineTurnBeat): boolean =>
    isOutlineEnumValue('pacing', runtimeTurnField(beat, 'pacing')),
  );
  if (pacedTurns.length === 0) return { errors, diagnostics };

  const labels: string = pacedTurns
    .map((beat: OutlineTurnBeat, index: number): string => `第${index + 1}轮 ${runtimeTurnField(beat, 'pacing') ?? ''}`)
    .join('、');

  const floor: number = STAGE_TEMPO_DOWNTIME_FLOOR[tempo];
  const required: number = Math.ceil(pacedTurns.length * floor);
  if (required > 0) {
    const actual: number = pacedTurns.filter((beat: OutlineTurnBeat): boolean =>
      isDowntimePacing(runtimeTurnField(beat, 'pacing')),
    ).length;
    if (actual < required) {
      const message: string =
        `低压轮不足：本阶段形态是 ${describeStageTempo(tempo)}，本次规划的 ${pacedTurns.length} 轮里至少要有 ${required} 轮标为 setup 或 cooldown，实际只有 ${actual} 轮。请把其中 ${required - actual} 轮改成铺垫日常或余波消化——写关系推进、生活场景、情绪落地，不要再安排新的外部危机。当前各轮节奏：${labels}`;
      errors.push(message);
      diagnostics.push({
        field: 'pacing',
        path: 'turns',
        severity: 'error',
        message,
        repair: `把 ${required - actual} 轮改成 setup 或 cooldown（低压轮可成段安放，不必均匀分散）；若这段剧情本来就该一路高压，请把 <stage_tempo> 改成 surge（但上一阶段不能也是 surge）。`,
      });
    }
  }

  const limit: number = Number.isFinite(options.maxConsecutivePressureTurns)
    ? Math.max(0, Math.trunc(options.maxConsecutivePressureTurns))
    : 0;
  if (tempo === 'surge' || limit <= 0) return { errors, diagnostics };

  const inherited: number = Math.max(0, Math.trunc(Number.isFinite(options.leadingPressureStreak) ? options.leadingPressureStreak : 0));
  let streak = inherited;
  for (let index = 0; index < pacedTurns.length; index += 1) {
    const beat: OutlineTurnBeat = pacedTurns[index] as OutlineTurnBeat;
    streak = isPressureSidePacing(runtimeTurnField(beat, 'pacing')) ? streak + 1 : 0;
    if (streak > limit) {
      const turnNumber: number = index + 1;
      const inheritedNote: string = inherited > 0 ? `（其中 ${inherited} 轮来自前面已写完的剧情）` : '';
      const message: string =
        `连续高压轮超限：到第 ${turnNumber} 轮为止已经连续 ${streak} 轮都是 pressure 或 turn${inheritedNote}，上限是 ${limit} 轮。请在第 ${turnNumber} 轮之前安排一轮 setup 或 cooldown 让读者喘口气。当前各轮节奏：${labels}`;
      errors.push(message);
      diagnostics.push({
        field: 'pacing',
        path: `turns[${turnNumber - 1}].pacing`,
        severity: 'error',
        message,
        repair: `在第 ${turnNumber} 轮之前插入或改出一轮 setup / cooldown，先把连续高压压回 ${limit} 轮上限以内。`,
      });
      break;
    }
  }

  return { errors, diagnostics };
}

/**
 * Validates only the rhythm (pacing) rules of a rich outline. Explicit-call
 * semantics: tempo defaults to the outline's tempo, else `mixed`; the
 * consecutive-pressure cap defaults to upstream 8 unless overridden (0 off).
 */
export function validateStageOutlinePacing(
  outline: StageOutline,
  options?: StageOutlinePacingOptions,
): OutlineValidationResult {
  const rich: RichStageOutline = outline as RichStageOutline;
  const tempoField: string | undefined = typeof rich.tempo === 'string' ? rich.tempo : typeof rich.stageTempo === 'string' ? rich.stageTempo : undefined;
  const tempo: StageTempo =
    options?.tempo !== undefined
      ? options.tempo
      : isOutlineEnumValue('tempo', tempoField)
        ? (tempoField as StageTempo)
        : 'mixed';
  const turns: OutlineTurnBeat[] = listOutlineTurns(outline);
  const outcome: PacingCheckOutcome = checkOutlinePacing(turns, {
    tempo,
    previousTempo: options?.previousTempo ?? null,
    leadingPressureStreak: options?.leadingPressureStreak ?? 0,
    maxConsecutivePressureTurns: options?.maxConsecutivePressureTurns ?? DEFAULT_MAX_CONSECUTIVE_PRESSURE_TURNS,
  });
  return {
    valid: outcome.errors.length === 0,
    errors: outcome.errors,
    ...(outcome.diagnostics.length > 0 ? { diagnostics: outcome.diagnostics } : {}),
  };
}

/** Alias of {@link validateStageOutlinePacing}. */
export const validateOutlinePacing: (outline: StageOutline, options?: StageOutlinePacingOptions) => OutlineValidationResult =
  validateStageOutlinePacing;

// ─── Repair rendering ────────────────────────────────────────────────────────

const FIX_ATTRIBUTE_NAMES: Record<OutlineMissingFieldName, string> = {
  pacing: 'pacing',
  function: 'function',
  mainlineDelta: 'mainline',
  timeAdvance: 'time',
  timeAnchor: 'anchor',
  tempo: 'tempo',
  role: 'role',
};

/** Renders the incremental `<fix …/>` repair request for collected missing fields (upstream format). */
export function renderOutlineRepairRequest(
  missing: readonly OutlineMissingField[],
  prefixNodeCount = 0,
): string {
  const lines: string[] = [
    '你上一份大纲的结构已被接受，只有下列标记缺失或不是合法枚举值。只需补这些标记，不要重发整份大纲，不要改动任何 goal 正文：',
  ];
  const stageFields: string[] = [];
  const turnExamples: string[] = [];
  for (const item of missing) {
    const label: string = TURN_FIELD_LABELS[item.field];
    const fieldText: string = item.actual === undefined ? `缺 ${label}` : `${label} 写成了「${String(item.actual)}」`;
    if (item.nodeIndex === null) {
      lines.push(`- 阶段级：${fieldText}`);
      stageFields.push(`${FIX_ATTRIBUTE_NAMES[item.field]}="…"`);
      continue;
    }
    const nodeNumber: number = item.nodeIndex - prefixNodeCount + 1;
    const turnNumber: number = (item.turnIndex ?? 0) + 1;
    lines.push(`- 节点${nodeNumber} 第${turnNumber}轮（「${item.goalHead}」）：${fieldText}`);
    turnExamples.push(`<fix node="${nodeNumber}" turn="${turnNumber}" ${FIX_ATTRIBUTE_NAMES[item.field]}="…"/>`);
  }
  lines.push('回复格式，每条一行，只填标准枚举值：');
  const examples: string[] = [];
  if (stageFields.length > 0) examples.push(`<fix stage ${stageFields.join(' ')}/>`);
  for (const example of turnExamples) {
    if (!examples.includes(example)) examples.push(example);
  }
  lines.push(...examples);
  lines.push('例：<fix node="1" turn="2" function="daily_bond" time="overnight"/>');
  return lines.join('\n');
}

/** Renders the full-retry request: validation errors plus a minimal legal example (upstream format). */
export function renderOutlineRetryRequest(input: readonly string[] | OutlineValidationResult): string {
  const errors: readonly string[] = Array.isArray(input) ? input : (input as OutlineValidationResult).errors;
  const diagnostics: readonly OutlineFieldDiagnostic[] = Array.isArray(input)
    ? []
    : ((input as OutlineValidationResult).diagnostics ?? []);
  const lines: string[] = [
    '上次输出未通过校验，请按下列错误修正后重新输出完整标签（只输出标签，不要 <think>、不要 JSON）。',
    ...errors.map((error: string): string => `- ${error}`),
  ];
  const repairs: string[] = [];
  for (const diagnostic of diagnostics) {
    if (!repairs.includes(diagnostic.repair)) repairs.push(diagnostic.repair);
  }
  if (repairs.length > 0) {
    lines.push('修正要点：');
    for (const repair of repairs) lines.push(`- ${repair}`);
  }
  lines.push(
    '每个 <turn> 的写法示例：',
    '<turn pacing="setup" function="daily_bond" mainline="hold" time="overnight">两人在灶前分工做晚饭，她第一次把咸淡交给他决定</turn>',
    '<turn pacing="pressure" function="conflict" mainline="step" time="continuous">守卫在城门盘查信物，主角被迫交出一半银两换取放行</turn>',
    '阶段级标签示例：<stage_tempo>mixed</stage_tempo> <stage_role>development</stage_role>',
  );
  return lines.join('\n');
}

// ─── Incremental `<fix …/>` repair (CT-13, upstream outline-tags) ───────────

/** One `<fix …/>` instruction replying to {@link renderOutlineRepairRequest}. */
export interface OutlineFix {
  /** Stage-level fix (`<fix stage tempo="…"/>`). */
  readonly stage?: boolean;
  /** 1-based node number as written by the model (converted to 0-based on apply). */
  readonly node?: number;
  /** 1-based turn number within the node as written by the model. */
  readonly turn?: number;
  readonly pacing?: string;
  readonly function?: string;
  readonly mainlineDelta?: string;
  readonly timeAdvance?: string;
  readonly timeAnchor?: string;
  readonly tempo?: string;
  readonly role?: string;
}

function readFixNumber(attributes: string, name: string): number | undefined {
  const raw: string = readTagAttribute(attributes, [name]);
  if (!raw.trim()) return undefined;
  const parsed: number = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Parses every `<fix …/>` / `<fix …>` tag in a repair reply (plus bare `stage` flag). */
export function parseOutlineFixes(rawText: string): OutlineFix[] {
  if (typeof rawText !== 'string' || !rawText.trim()) return [];
  const fixes: OutlineFix[] = [];
  const pattern: RegExp = /<fix\b([^>]*)>/gi;
  let match: RegExpExecArray | null = pattern.exec(rawText);
  while (match !== null) {
    const attributes: string = match[1] ?? '';
    const pacingRaw: string = readTagAttribute(attributes, ATTRIBUTE_ALIASES.pacing);
    const functionRaw: string = readTagAttribute(attributes, ATTRIBUTE_ALIASES.function);
    const mainlineRaw: string = readTagAttribute(attributes, ATTRIBUTE_ALIASES.mainline);
    const timeRaw: string = readTagAttribute(attributes, ATTRIBUTE_ALIASES.time);
    const anchorRaw: string = readTagAttribute(attributes, ATTRIBUTE_ALIASES.anchor);
    const tempoRaw: string = readTagAttribute(attributes, ['tempo', 'stage_tempo', 'stageTempo']);
    const roleRaw: string = readTagAttribute(attributes, ['role', 'stage_role', 'stageRole']);
    const isStage: boolean = /(?:^|\s)stage(?:\s|=|$)/i.test(attributes);
    const node: number | undefined = readFixNumber(attributes, 'node');
    const turn: number | undefined = readFixNumber(attributes, 'turn');
    const fix: {
      stage?: boolean;
      node?: number;
      turn?: number;
      pacing?: string;
      function?: string;
      mainlineDelta?: string;
      timeAdvance?: string;
      timeAnchor?: string;
      tempo?: string;
      role?: string;
    } = {};
    if (isStage) fix.stage = true;
    if (node !== undefined) fix.node = node;
    if (turn !== undefined) fix.turn = turn;
    if (pacingRaw) fix.pacing = pacingRaw;
    if (functionRaw) fix.function = functionRaw;
    if (mainlineRaw) fix.mainlineDelta = mainlineRaw;
    if (timeRaw) fix.timeAdvance = timeRaw;
    if (anchorRaw) fix.timeAnchor = anchorRaw;
    if (tempoRaw) fix.tempo = tempoRaw;
    if (roleRaw) fix.role = roleRaw;
    if (Object.keys(fix).length > 0) fixes.push(fix);
    match = pattern.exec(rawText);
  }
  return fixes;
}

function applyFixToBeat(beat: OutlineTurnBeat, fix: OutlineFix): OutlineTurnBeat {
  const next: { -readonly [K in keyof OutlineTurnBeat]: OutlineTurnBeat[K] } = { ...beat };
  const rawInvalid: Partial<Record<OutlineTurnFieldName, string>> = { ...(beat.rawInvalid ?? {}) };
  let invalidChanged = false;
  const setEnum = <T extends string>(
    field: OutlineTurnFieldName,
    raw: string | undefined,
    kind: OutlineEnumKind,
    apply: (value: T) => void,
  ): void => {
    if (raw === undefined || !raw.trim()) return;
    const normalized: string | null = normalizeOutlineEnum(kind, raw);
    if (isOutlineEnumValue(kind, normalized)) {
      apply(normalized as T);
      if (rawInvalid[field] !== undefined) {
        delete rawInvalid[field];
        invalidChanged = true;
      }
    } else if (normalized !== null) {
      rawInvalid[field] = normalized;
      invalidChanged = true;
    }
  };
  setEnum<TurnPacing>('pacing', fix.pacing, 'pacing', (value: TurnPacing): void => {
    next.pacing = value;
  });
  setEnum<TurnFunction>('function', fix.function, 'function', (value: TurnFunction): void => {
    next.function = value;
  });
  setEnum<TurnMainlineDelta>('mainlineDelta', fix.mainlineDelta, 'mainline', (value: TurnMainlineDelta): void => {
    next.mainlineDelta = value;
    next.mainline = value;
  });
  setEnum<TurnTimeAdvance>('timeAdvance', fix.timeAdvance, 'time', (value: TurnTimeAdvance): void => {
    next.timeAdvance = value;
    next.time = value;
  });
  if (fix.timeAnchor !== undefined && fix.timeAnchor.trim().length > 0) {
    next.timeAnchor = fix.timeAnchor.trim();
    next.anchor = fix.timeAnchor.trim();
  }
  if (invalidChanged) {
    if (Object.keys(rawInvalid).length > 0) next.rawInvalid = rawInvalid;
    else delete next.rawInvalid;
  }
  return next;
}

/**
 * Applies parsed `<fix …/>` instructions to a planned outline by 1-based
 * node/turn position (stage fixes set tempo/role). Unknown positions and
 * unrecognized enum spellings are recorded as `rawInvalid` for the validator.
 */
export function applyOutlineFixes(outline: RichStageOutline, fixes: readonly OutlineFix[]): RichStageOutline {
  if (fixes.length === 0) return outline;
  let tempo: StageTempo | undefined = outline.tempo ?? outline.stageTempo;
  let role: StageRole | undefined = outline.role ?? outline.stageRole;
  const rawInvalid: { tempo?: string; role?: string } = { ...(outline.rawInvalid ?? {}) };
  let stageInvalidChanged = false;

  const flatTurns: OutlineTurnBeat[] = listOutlineTurns(outline).map((beat: OutlineTurnBeat): OutlineTurnBeat => ({ ...beat }));
  const nodesHasTurns: boolean = Array.isArray(outline.nodes) && outline.nodes.length > 0 &&
    outline.nodes.some((node: OutlineNode): boolean => node.turns.length > 0);
  // Flat index per (node, turn): nodes flatten in order when present.
  const nodeOffsets: number[] = [];
  if (nodesHasTurns && outline.nodes !== undefined) {
    let offset = 0;
    for (const node of outline.nodes) {
      nodeOffsets.push(offset);
      offset += node.turns.length;
    }
  }

  for (const fix of fixes) {
    if (fix.stage === true) {
      if (fix.tempo !== undefined && fix.tempo.trim()) {
        const normalized: string | null = normalizeOutlineEnum('tempo', fix.tempo);
        if (isOutlineEnumValue('tempo', normalized)) {
          tempo = normalized as StageTempo;
          if (rawInvalid.tempo !== undefined) { delete rawInvalid.tempo; stageInvalidChanged = true; }
        } else if (normalized !== null) {
          rawInvalid.tempo = normalized;
          stageInvalidChanged = true;
        }
      }
      if (fix.role !== undefined && fix.role.trim()) {
        const normalized: string | null = normalizeOutlineEnum('role', fix.role);
        if (isOutlineEnumValue('role', normalized)) {
          role = normalized as StageRole;
          if (rawInvalid.role !== undefined) { delete rawInvalid.role; stageInvalidChanged = true; }
        } else if (normalized !== null) {
          rawInvalid.role = normalized;
          stageInvalidChanged = true;
        }
      }
      continue;
    }
    if (fix.node === undefined || fix.turn === undefined) continue;
    const nodeIndex: number = fix.node - 1;
    const turnIndexWithinNode: number = fix.turn - 1;
    let flatIndex: number;
    if (nodeOffsets.length > 0) {
      const base: number | undefined = nodeOffsets[nodeIndex];
      if (base === undefined) continue;
      flatIndex = base + turnIndexWithinNode;
    } else {
      flatIndex = turnIndexWithinNode;
    }
    const beat: OutlineTurnBeat | undefined = flatTurns[flatIndex];
    if (beat === undefined) continue;
    flatTurns[flatIndex] = applyFixToBeat(beat, fix);
  }

  const nextNodes: OutlineNode[] | undefined = outline.nodes?.map((node: OutlineNode, nodeIndex: number): OutlineNode => {
    const base: number = nodeOffsets.length > 0 ? (nodeOffsets[nodeIndex] ?? 0) : 0;
    return {
      title: node.title,
      goal: node.goal,
      turns: node.turns.map((beat: OutlineTurnBeat, turnIndex: number): OutlineTurnBeat => {
        const fixedBeat: OutlineTurnBeat | undefined = nodeOffsets.length > 0 ? flatTurns[base + turnIndex] : undefined;
        return fixedBeat !== undefined ? { ...fixedBeat } : { ...beat };
      }),
    };
  });

  const hasRichTurns: boolean = flatTurns.some((beat: OutlineTurnBeat): boolean => beatHasRichData(beat));
  return {
    ...outline,
    ...(tempo !== undefined ? { tempo, stageTempo: tempo } : {}),
    ...(role !== undefined ? { role, stageRole: role } : {}),
    ...(stageInvalidChanged && Object.keys(rawInvalid).length > 0 ? { rawInvalid } : {}),
    ...(outline.turns !== undefined || hasRichTurns ? { turns: flatTurns } : {}),
    ...(nextNodes !== undefined && nextNodes.length > 0 ? { nodes: nextNodes } : {}),
  };
}

/** Renders the cross-stage pacing state injected into the outline prompt (upstream `$PACING_CONTEXT`). */
export function renderOutlinePacingContext(
  context: StageOutlinePacingContext,
  maxConsecutivePressureTurns = DEFAULT_MAX_CONSECUTIVE_PRESSURE_TURNS,
): string {
  const limit: number = Number.isFinite(maxConsecutivePressureTurns)
    ? Math.max(0, Math.trunc(maxConsecutivePressureTurns))
    : 0;
  const streak: number = Math.max(0, Math.trunc(Number.isFinite(context.leadingPressureStreak) ? context.leadingPressureStreak : 0));
  const lines: string[] = [];
  lines.push(
    context.previousTempo === null
      ? '这是本次续写任务的第一个阶段，前面没有任何已写剧情。'
      : `上一阶段的节奏形态是 ${describeStageTempo(context.previousTempo)}。`,
  );
  lines.push(
    streak > 0
      ? `截至目前，故事已经连续 ${streak} 轮没有出现低压轮（setup / cooldown）。`
      : '截至目前，最近写完的一轮是低压轮，读者刚喘过一口气。',
  );
  if (context.previousTempo === 'surge') {
    lines.push('因为上一阶段是高压型，本阶段的 <stage_tempo> 只能选 aftermath 或 mixed，不能再选 surge——这是上一段整段高压的代价。');
  } else {
    lines.push('本阶段的 <stage_tempo> 四档都可以选，选哪一档取决于总纲里本卷台阶推进到了哪一步。');
  }
  if (limit > 0) {
    const remaining: number = Math.max(0, limit - streak);
    lines.push(
      streak >= limit
        ? `连续高压轮上限是 ${limit} 轮，已经用满：除非本阶段选 surge，否则本阶段第一轮必须是 setup 或 cooldown。`
        : `连续高压轮上限是 ${limit} 轮（surge 阶段豁免这条），本阶段开头最多还能接着写 ${remaining} 轮高压。`,
    );
  }
  return lines.join('\n');
}

// ─── Validation ──────────────────────────────────────────────────────────────

/**
 * Validates a `StageOutline` for structural completeness (legacy contract,
 * unchanged messages/order) plus — when rich V39 fields are present — enum
 * legality, missing-field diagnostics, contradictory combos, long-time
 * anchors, and rhythm rules. Pacing rules run when a pacing option is given,
 * `strictPacing` is set, or the outline declares a valid `<stage_tempo>`.
 */
export function validateStageOutline(outline: StageOutline, options?: ValidateStageOutlineOptions): OutlineValidationResult {
  const errors: string[] = [];
  const diagnostics: OutlineFieldDiagnostic[] = [];
  const missing: OutlineMissingField[] = [];
  const v39Active: boolean =
    options?.v39Mode === true || options?.v39OutlineMode === true || options?.enforceV39Pacing === true;
  const strict: boolean = options?.strict === true || options?.strictPacing === true || v39Active;

  if (!Number.isInteger(outline.stageIndex) || outline.stageIndex < 0) {
    errors.push('stageIndex must be a non-negative integer');
  }
  if (typeof outline.title !== 'string' || outline.title.trim().length === 0) {
    errors.push('title must be a non-empty string');
  }
  if (typeof outline.goal !== 'string' || outline.goal.trim().length === 0) {
    errors.push('goal must be a non-empty string');
  }

  const validBeats: string[] = Array.isArray(outline.beats)
    ? outline.beats.filter((beat: string): boolean => typeof beat === 'string' && beat.trim().length > 0)
    : [];
  if (validBeats.length < 1) {
    errors.push('beats must contain at least 1 non-empty entry');
  }

  if (!Number.isInteger(outline.targetTurns) || outline.targetTurns < 1) {
    errors.push('targetTurns must be an integer >= 1');
  }

  const rich: RichStageOutline = (outline ?? {}) as RichStageOutline;
  const turns: OutlineTurnBeat[] = Array.isArray(outline.beats) ? listOutlineTurns(outline) : [];
  const hasRichTurns: boolean =
    (Array.isArray(rich.turns) && rich.turns.length > 0) || (Array.isArray(rich.nodes) && rich.nodes.length > 0);
  const tempoRuntime: string | undefined =
    typeof rich.tempo === 'string' ? rich.tempo : typeof rich.stageTempo === 'string' ? rich.stageTempo : undefined;
  const roleRuntime: string | undefined =
    typeof rich.role === 'string' ? rich.role : typeof rich.stageRole === 'string' ? rich.stageRole : undefined;
  const tempoValid: boolean = isOutlineEnumValue('tempo', tempoRuntime);
  const roleValid: boolean = isOutlineEnumValue('role', roleRuntime);

  const pushDiagnostic = (
    field: string,
    path: string,
    severity: 'error' | 'warning',
    message: string,
    repair: string,
    actual?: string,
  ): void => {
    diagnostics.push({
      field,
      path,
      severity,
      message,
      repair,
      ...(actual !== undefined ? { actual } : {}),
    });
    if (severity === 'error') errors.push(message);
  };

  // Stage-size turn range (CT-14): a real validation error when a size/range
  // is supplied, or when V39 outline mode is active (default standard range).
  const explicitRange: ContinuationTurnRange | undefined = options?.turnRange ?? options?.targetTurnRange;
  const rangeRequested: boolean =
    explicitRange !== undefined || options?.stageSize !== undefined || v39Active;
  if (rangeRequested) {
    let effectiveRange: ContinuationTurnRange | undefined = explicitRange;
    if (effectiveRange === undefined) {
      try {
        effectiveRange = resolveContinuationTurnRange(
          options?.stageSize,
          options?.customTurnMin ?? undefined,
          options?.customTurnMax ?? undefined,
        );
      } catch (rangeError) {
        const message: string = rangeError instanceof Error ? rangeError.message : '阶段规模非法';
        const detail: string = rangeError instanceof OutlineValidationError ? rangeError.errors.join('; ') : message;
        pushDiagnostic(
          'stageSize',
          'stageSize',
          'error',
          `stageSize invalid: ${detail}`,
          '把阶段规模改成 short（3–5 轮）、standard（6–10 轮）、long（11–20 轮）或 custom（显式整数上下限，1–50）。',
          options?.stageSize === undefined ? undefined : String(options.stageSize),
        );
        effectiveRange = undefined;
      }
    }
    if (
      effectiveRange !== undefined &&
      Number.isInteger(outline.targetTurns) &&
      outline.targetTurns >= 1 &&
      (outline.targetTurns < effectiveRange.min || outline.targetTurns > effectiveRange.max)
    ) {
      pushDiagnostic(
        'targetTurns',
        'targetTurns',
        'error',
        `targetTurns 超出阶段规模范围：必须在 ${effectiveRange.min} 到 ${effectiveRange.max} 之间（actual: ${outline.targetTurns}）`,
        `把本阶段的 <turn> 总数调整到 ${effectiveRange.min}-${effectiveRange.max} 轮之间：太少就拆细现有内容，太多就把装不下的部分留给下一个阶段。`,
        String(outline.targetTurns),
      );
    }
  }

  // Stage-level enums.
  if (rich.rawInvalid?.tempo !== undefined || (tempoRuntime !== undefined && !tempoValid)) {
    const actual: string = rich.rawInvalid?.tempo ?? tempoRuntime ?? '';
    pushDiagnostic(
      'tempo',
      'stage_tempo',
      'error',
      `tempo must be one of buildup / mixed / surge / aftermath in stage_tempo (actual: "${actual}")`,
      '把 <stage_tempo> 改成 buildup / mixed / surge / aftermath 之一。',
      actual,
    );
    missing.push({ field: 'tempo', nodeIndex: null, turnIndex: null, goalHead: '', actual, defaulted: false });
  }
  if (rich.rawInvalid?.role !== undefined || (roleRuntime !== undefined && !roleValid)) {
    const actual: string = rich.rawInvalid?.role ?? roleRuntime ?? '';
    pushDiagnostic(
      'role',
      'stage_role',
      'error',
      `role must be one of setup / development / escalation / turn / payoff / aftermath in stage_role (actual: "${actual}")`,
      '把 <stage_role> 改成 setup / development / escalation / turn / payoff / aftermath 之一。',
      actual,
    );
    missing.push({ field: 'role', nodeIndex: null, turnIndex: null, goalHead: '', actual, defaulted: false });
  }
  if (hasRichTurns && tempoRuntime === undefined && rich.rawInvalid?.tempo === undefined) {
    missing.push({ field: 'tempo', nodeIndex: null, turnIndex: null, goalHead: '', defaulted: false });
    pushDiagnostic(
      'tempo',
      'stage_tempo',
      strict ? 'error' : 'warning',
      'tempo (stage_tempo) is missing; declare buildup / mixed / surge / aftermath so rhythm floors can be checked',
      '补 <stage_tempo>buildup / mixed / surge / aftermath</stage_tempo>：先定阶段形态，再排每轮松紧。',
    );
  }

  // Per-turn fields.
  if (hasRichTurns) {
    turns.forEach((beat: OutlineTurnBeat, index: number): void => {
      const goalHead: string = goalHeadOf(typeof beat.goal === 'string' ? beat.goal : '');
      const nodeIndex: number | null = typeof beat.nodeIndex === 'number' ? beat.nodeIndex : 0;
      const pathBase: string = `turns[${index}]`;

      const fieldSpecs: ReadonlyArray<{
        readonly field: OutlineMissingFieldName;
        readonly turnField: OutlineTurnFieldName;
        readonly runtime: string | undefined;
        readonly rawInvalid: string | undefined;
        readonly values: readonly string[];
      }> = [
        { field: 'pacing', turnField: 'pacing', runtime: runtimeTurnField(beat, 'pacing'), rawInvalid: beat.rawInvalid?.pacing, values: TURN_PACINGS },
        { field: 'function', turnField: 'function', runtime: runtimeTurnField(beat, 'function'), rawInvalid: beat.rawInvalid?.function, values: TURN_FUNCTIONS },
        {
          field: 'mainlineDelta',
          turnField: 'mainlineDelta',
          runtime: runtimeTurnField(beat, 'mainlineDelta'),
          rawInvalid: beat.rawInvalid?.mainlineDelta,
          values: TURN_MAINLINE_DELTAS,
        },
        {
          field: 'timeAdvance',
          turnField: 'timeAdvance',
          runtime: runtimeTurnField(beat, 'timeAdvance'),
          rawInvalid: beat.rawInvalid?.timeAdvance,
          values: TURN_TIME_ADVANCES,
        },
      ];

      for (const spec of fieldSpecs) {
        const invalidActual: string | undefined =
          spec.rawInvalid !== undefined ? spec.rawInvalid : spec.runtime !== undefined && !spec.values.includes(spec.runtime) ? spec.runtime : undefined;
        if (invalidActual !== undefined) {
          pushDiagnostic(
            spec.field,
            `${pathBase}.${spec.turnField}`,
            'error',
            `${spec.turnField} must be one of ${spec.values.join(' / ')} at ${pathBase} (actual: "${invalidActual}")`,
            FIELD_REPAIR[spec.turnField](pathBase),
            invalidActual,
          );
          missing.push({
            field: spec.field,
            nodeIndex,
            turnIndex: index,
            goalHead,
            actual: invalidActual,
            defaulted: spec.field !== 'pacing',
          });
          continue;
        }
        if (spec.runtime === undefined) {
          const isPacing: boolean = spec.field === 'pacing';
          missing.push({ field: spec.field, nodeIndex, turnIndex: index, goalHead, defaulted: !isPacing });
          pushDiagnostic(
            spec.field,
            `${pathBase}.${spec.turnField}`,
            isPacing && strict ? 'error' : 'warning',
            `${spec.turnField} is missing at ${pathBase} (「${goalHead}」)`,
            FIELD_REPAIR[spec.turnField](pathBase),
          );
        }
      }

      const pacingValue: string | undefined = runtimeTurnField(beat, 'pacing');
      const functionValue: string | undefined = runtimeTurnField(beat, 'function');
      const mainlineValue: string | undefined = runtimeTurnField(beat, 'mainlineDelta');
      const timeValue: string | undefined = runtimeTurnField(beat, 'timeAdvance');
      const anchorValue: string | undefined = runtimeTurnAnchor(beat);

      if (timeValue !== undefined && LONG_TIME_ADVANCE_VALUES.includes(timeValue) && anchorValue === undefined) {
        missing.push({ field: 'timeAnchor', nodeIndex, turnIndex: index, goalHead, defaulted: true });
        pushDiagnostic(
          'timeAnchor',
          `${pathBase}.timeAnchor`,
          'error',
          `time is "${timeValue}" at ${pathBase} but anchor is missing; long time spans require a relative time anchor`,
          `给 ${pathBase} 补 anchor（如 anchor="入城后的第七天"），与 time="${timeValue}" 的跨度相容。`,
        );
      }

      if (pacingValue === 'setup' && functionValue === 'conflict') {
        pushDiagnostic(
          'function',
          `${pathBase}.function`,
          strict ? 'error' : 'warning',
          `setup turns cannot carry the conflict function at ${pathBase} (actual: "conflict")`,
          `把 ${pathBase} 的 function 从 conflict 改成与 setup 相容的功能（如 daily_bond / preparation / transition），或把 pacing 改成 pressure。`,
          'conflict',
        );
      }
      if (
        (pacingValue === 'setup' || pacingValue === 'cooldown') &&
        mainlineValue === 'milestone' &&
        !(functionValue === 'payoff' && roleRuntime === 'payoff')
      ) {
        pushDiagnostic(
          'mainlineDelta',
          `${pathBase}.mainlineDelta`,
          strict ? 'error' : 'warning',
          `downtime turns cannot advance mainline by milestone at ${pathBase} (actual: "milestone")`,
          `把 ${pathBase} 的 mainline 从 milestone 降为 hold / micro / step，或把这一轮改成 payoff 收束轮。`,
          'milestone',
        );
      }
    });
  }

  // Rhythm rules.
  const pacingRequested: boolean =
    options?.pacing !== undefined || options?.pacingContext !== undefined || strict || tempoValid || v39Active;
  if (pacingRequested && hasRichTurns) {
    const tempo: StageTempo =
      options?.pacing?.tempo ?? (tempoValid ? (tempoRuntime as StageTempo) : 'mixed');
    const outcome: PacingCheckOutcome = checkOutlinePacing(turns, {
      tempo,
      previousTempo:
        options?.pacing?.previousTempo ?? options?.pacingContext?.previousTempo ?? options?.previousTempo ?? null,
      leadingPressureStreak:
        options?.pacing?.leadingPressureStreak ?? options?.pacingContext?.leadingPressureStreak ?? options?.leadingPressureStreak ?? 0,
      maxConsecutivePressureTurns:
        options?.pacing?.maxConsecutivePressureTurns ??
        options?.maxConsecutivePressureTurns ??
        DEFAULT_MAX_CONSECUTIVE_PRESSURE_TURNS,
    });
    for (const diagnostic of outcome.diagnostics) diagnostics.push(diagnostic);
    for (const error of outcome.errors) errors.push(error);
  }

  return {
    valid: errors.length === 0,
    errors,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
    ...(missing.length > 0 ? { missing } : {}),
  };
}

/**
 * Parses a `StageOutline` prioritizing:
 * 1. `d681465c` XML tags (`<stage_title>`, `<stage_goal>`, `<node>`, `<turn>`)
 * 2. JSON object (fenced or bare)
 * 3. Structured Markdown list
 */
export function parseOutlineFromAiResponse(rawText: string, stageIndex: number): RichStageOutline | null {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return null;
  }

  // Candidates in priority order: XML (primary per d681465c), JSON, Markdown.
  // A structurally incomplete higher-priority candidate must not block a
  // valid lower-priority one; when nothing validates, the first candidate is
  // returned so callers surface specific validation errors (legacy contract).
  const candidates: RichStageOutline[] = [];

  const xmlOutline: RichStageOutline | null = parseOutlineFromXmlTags(rawText, stageIndex);
  if (xmlOutline !== null) candidates.push(xmlOutline);

  const jsonCandidates: string[] = extractJsonCandidates(rawText);
  for (const candidate of jsonCandidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed)) {
        const outline: RichStageOutline | null = parseOutlineFromJsonObject(parsed, stageIndex);
        if (outline !== null) candidates.push(outline);
      }
    } catch {
      // Fall through to markdown parser.
    }
  }

  const markdownOutline: RichStageOutline | null = parseOutlineFromMarkdown(rawText, stageIndex);
  if (markdownOutline !== null) candidates.push(markdownOutline);

  if (candidates.length === 0) return null;
  const firstValid: RichStageOutline | undefined = candidates.find(
    (candidate: RichStageOutline): boolean => validateStageOutline(candidate).valid,
  );
  return firstValid ?? (candidates[0] as RichStageOutline);
}

/**
 * Requests a stage outline from `aiGateway` using the `cont-<sessionId>`
 * namespace, forwarding optional `presetId`, custom `outlinePrompt` (or
 * multi-role `promptSegments` rendered with the full planning context), and
 * the cross-stage pacing context.
 *
 * Retry/repair loop (CT-13, upstream planner): transient gateway failures are
 * retried up to `maxRetries`/`internalAiRetryLimit` (default 3) without
 * mutating the prefix; validation failures append the raw reply plus
 * structured diagnostics (`renderOutlineRetryRequest`) to the transcript and
 * regenerate; after each generation, up to 2 incremental `<fix …/>` repair
 * rounds fill missing markers before any rethrow.
 */
function normalizeOutlineRetryLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_OUTLINE_INTERNAL_AI_RETRY_LIMIT;
  return Math.max(0, Math.trunc(value));
}

function normalizeOutlineRepairRounds(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return CONTINUATION_OUTLINE_REPAIR_ROUNDS;
  return Math.min(CONTINUATION_OUTLINE_REPAIR_ROUNDS, Math.max(0, Math.trunc(value)));
}

function isAbortLikeOutlineError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true;
  if (error instanceof Error && (error.name === 'AbortError' || /abort/i.test(error.message))) return true;
  return false;
}

function mergeOutlinePlanningContext(options: PlanStageOutlineOptions): OutlinePlanningContext {
  const merged: { -readonly [K in keyof OutlinePlanningContext]: OutlinePlanningContext[K] } = {
    ...(options.outlineContext ?? {}),
  };
  const directKeys: readonly (keyof OutlinePlanningContext)[] = [
    'storyArc', 'storyArcText', 'storyArcOverview',
    'worldbookContext', 'worldbookText', 'worldbook',
    'storyTail', 'recentTurns', 'storyOverview', 'chronicleSummary',
    'hooksLedger', 'hooksText', 'infoGap', 'infoGapText',
    'chronology', 'chronologyText', 'constraints', 'activeConstraints',
    'previousStages', 'completedPreviousStages', 'stageHistory',
    'completedPrefixTurns', 'completedStagePart', 'replanInstruction',
    'remainingTurns', 'wordBudget', 'stageWordBudget', 'pacingState',
    'userRequirements', 'originInstruction', 'userInput',
  ];
  for (const key of directKeys) {
    const value: OutlineContextSlotValue | undefined = options[key] as OutlineContextSlotValue | undefined;
    if (value !== undefined) merged[key] = value;
  }
  if (options.materialsText !== undefined && merged.materialsText === undefined) {
    merged.materialsText = options.materialsText;
  }
  return merged;
}

function resolvePlannerTurnRange(
  options: PlanStageOutlineOptions,
  v39RangeActive: boolean,
): ContinuationTurnRange | undefined {
  const explicit: ContinuationTurnRange | undefined = options.turnRange ?? options.targetTurnRange;
  if (explicit !== undefined) {
    if (
      !Number.isInteger(explicit.min) || !Number.isInteger(explicit.max) ||
      explicit.min < 1 || explicit.max > 50 || explicit.min > explicit.max
    ) {
      throw new OutlineValidationError(['自定义轮数范围必须由两个整数构成，且在 1 到 50 之间']);
    }
    return { min: explicit.min, max: explicit.max };
  }
  if (options.stageSize !== undefined) {
    return resolveContinuationTurnRange(
      options.stageSize,
      options.customTurnMin ?? undefined,
      options.customTurnMax ?? undefined,
    );
  }
  if (v39RangeActive) return resolveContinuationTurnRange(undefined);
  return undefined;
}

export async function planContinuationStageOutline(
  options: PlanStageOutlineOptions,
): Promise<RichStageOutline> {
  const {
    sessionId,
    stageIndex,
    prompt,
    presetId,
    aiGateway,
    signal,
    pacingContext,
    previousTempo,
    leadingPressureStreak,
    maxConsecutivePressureTurns,
    strictPacing,
  } = options;

  const v39RangeActive: boolean = options.v39Mode === true || options.v39OutlineMode === true;
  const effectivePacingContext: StageOutlinePacingContext | undefined =
    pacingContext ??
    (previousTempo !== undefined || leadingPressureStreak !== undefined
      ? { previousTempo: previousTempo ?? null, leadingPressureStreak: leadingPressureStreak ?? 0 }
      : undefined);
  const turnRange: ContinuationTurnRange | undefined = resolvePlannerTurnRange(options, v39RangeActive);
  const planningContext: OutlinePlanningContext = mergeOutlinePlanningContext(options);
  const placeholders: Record<string, string> = buildOutlinePlanningPlaceholders({
    context: planningContext,
    prompt,
    materialsText: options.materialsText,
    ...(effectivePacingContext !== undefined ? { pacingContext: effectivePacingContext } : {}),
    ...(maxConsecutivePressureTurns !== undefined ? { maxConsecutivePressureTurns } : {}),
    ...(turnRange !== undefined ? { turnRange } : {}),
  });
  for (const [key, value] of Object.entries(options.placeholders ?? {})) {
    placeholders[key] = value === null || value === undefined ? '' : String(value);
  }
  const contextSections: OutlineContextSection[] = renderOutlinePlanningContextSections(planningContext, {
    ...(effectivePacingContext !== undefined ? { pacingContext: effectivePacingContext } : {}),
    ...(maxConsecutivePressureTurns !== undefined ? { maxConsecutivePressureTurns } : {}),
    ...(turnRange !== undefined ? { turnRange } : {}),
  });

  let baseMessages: AiChatMessage[];
  let trailingPrefill: RenderedContinuationPromptMessageV39 | undefined;
  const promptSegments: readonly ContinuationPromptSegmentV39[] | undefined =
    options.promptSegments ?? options.outlinePromptSegments;
  if (promptSegments !== undefined) {
    const rendered = renderContinuationPromptSegments(promptSegments, placeholders);
    const split = extractTrailingPromptPrefill(rendered.messages);
    trailingPrefill = split.trailingPrefill;
    baseMessages = split.messages.map((message: RenderedContinuationPromptMessageV39): AiChatMessage => ({
      role: message.role,
      content: message.content,
    }));
    const renderedBlob: string = baseMessages.map((message: AiChatMessage): string => message.content).join('\n');
    const extraSections: string[] = [];
    const materialsTrimmed: string = options.materialsText?.trim() ?? '';
    if (materialsTrimmed.length > 0 && !renderedBlob.includes(materialsTrimmed)) {
      extraSections.push(`## Reference Materials\n${materialsTrimmed}`);
    }
    for (const section of contextSections) {
      if (!renderedBlob.includes(section.text)) {
        extraSections.push(`${section.heading}\n${section.text}`);
      }
    }
    if (extraSections.length > 0) {
      baseMessages.push({ role: 'user', content: extraSections.join('\n\n') });
    }
    const promptTrimmed: string = prompt.trim();
    if (promptTrimmed.length > 0 && !renderedBlob.includes(promptTrimmed)) {
      baseMessages.push({ role: 'user', content: `## Planning Request (Stage ${stageIndex})\n${promptTrimmed}` });
    }
  } else {
    const userSections: string[] = [];
    if (options.materialsText && options.materialsText.trim().length > 0) {
      userSections.push(`## Reference Materials\n${options.materialsText.trim()}`);
    }
    for (const section of contextSections) {
      userSections.push(`${section.heading}\n${section.text}`);
    }
    userSections.push(`## Planning Request (Stage ${stageIndex})\n${prompt.trim()}`);
    const systemPrompt: string = options.outlinePrompt?.trim() || DEFAULT_OUTLINE_SYSTEM_PROMPT;
    baseMessages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userSections.join('\n\n') },
    ];
  }

  const maxRetries: number = normalizeOutlineRetryLimit(options.maxRetries ?? options.internalAiRetryLimit);
  const maxRepairRounds: number = normalizeOutlineRepairRounds(options.maxRepairRounds);
  const retryDelayMs: number = options.retryDelayMs !== undefined
    ? Math.max(0, options.retryDelayMs)
    : Math.max(0, options.retryDelaySeconds ?? 0) * 1000;
  const wait: (ms: number) => Promise<void> = options.wait ??
    ((ms: number): Promise<void> => new Promise<void>((resolve: () => void): void => { setTimeout(resolve, ms); }));

  const callModel = async (messages: readonly AiChatMessage[]): Promise<string> => {
    const completion = await aiGateway.complete({
      namespace: `cont-${sessionId}`,
      role: 'continuation',
      ...(presetId ? { presetId } : {}),
      messages: trailingPrefill !== undefined
        ? [...messages, { role: trailingPrefill.role, content: trailingPrefill.content }]
        : [...messages],
      signal,
    });
    return completion.content;
  };

  const hasPacingOptions: boolean =
    effectivePacingContext !== undefined || maxConsecutivePressureTurns !== undefined || strictPacing === true || v39RangeActive;
  const validatePlanned = (candidate: RichStageOutline): OutlineValidationResult => validateStageOutline(candidate, {
    ...(strictPacing === true ? { strictPacing: true } : {}),
    ...(options.v39Mode === true ? { v39Mode: true } : {}),
    ...(options.v39OutlineMode === true ? { v39OutlineMode: true } : {}),
    ...(turnRange !== undefined ? { turnRange } : {}),
    ...(hasPacingOptions
      ? {
          pacing: {
            ...(effectivePacingContext !== undefined ? { previousTempo: effectivePacingContext.previousTempo, leadingPressureStreak: effectivePacingContext.leadingPressureStreak } : {}),
            ...(maxConsecutivePressureTurns !== undefined ? { maxConsecutivePressureTurns } : {}),
          },
        }
      : {}),
  });

  const transcript: AiChatMessage[] = [];
  let lastError: unknown;
  let lastRaw = '';

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const rawText: string = await callModel([...baseMessages, ...transcript]);
      lastRaw = rawText;
      const parsed: RichStageOutline | null = parseOutlineFromAiResponse(rawText, stageIndex);
      if (parsed === null) {
        throw new OutlineValidationError(['failed to parse stage outline from AI response'], rawText);
      }

      let planned: RichStageOutline = parsed;
      let validation: OutlineValidationResult = validatePlanned(planned);

      // Incremental repair: structure is usable but markers are missing —
      // ask only for the missing `<fix …/>` markers (up to 2 rounds) instead
      // of regenerating the whole outline right away.
      const repairTranscript: AiChatMessage[] = [
        { role: 'assistant', content: rawText.trim() || '(空输出)' },
      ];
      let repairRound = 0;
      while (
        repairRound < maxRepairRounds &&
        validation.missing !== undefined &&
        validation.missing.length > 0
      ) {
        repairTranscript.push({ role: 'user', content: renderOutlineRepairRequest(validation.missing) });
        const reply: string = await callModel([...baseMessages, ...transcript, ...repairTranscript]);
        repairTranscript.push({ role: 'assistant', content: reply.trim() || '(空输出)' });
        repairRound += 1;
        const fixes: OutlineFix[] = parseOutlineFixes(reply);
        if (fixes.length > 0) {
          planned = applyOutlineFixes(planned, fixes);
        } else {
          const reparsed: RichStageOutline | null = /<node(\s[^>]*)?>/i.test(reply)
            ? parseOutlineFromAiResponse(reply, stageIndex)
            : null;
          if (reparsed === null) break;
          planned = reparsed;
          lastRaw = reply;
        }
        validation = validatePlanned(planned);
      }

      if (!validation.valid) {
        throw new OutlineValidationError(validation.errors, lastRaw, undefined, {
          ...(validation.diagnostics !== undefined ? { diagnostics: validation.diagnostics } : {}),
          ...(validation.missing !== undefined ? { missing: validation.missing } : {}),
        });
      }

      const beats: string[] = planned.beats.map((b: string): string => b.trim()).filter((b: string): boolean => b.length > 0);
      const richTurns: OutlineTurnBeat[] | undefined =
        planned.turns !== undefined
          ? planned.turns.map((beat: OutlineTurnBeat): OutlineTurnBeat => ({ ...beat, goal: beat.goal.trim() })).filter((beat: OutlineTurnBeat): boolean => beat.goal.length > 0)
          : undefined;
      const richNodes: OutlineNode[] | undefined =
        planned.nodes !== undefined
          ? planned.nodes.map((node: OutlineNode): OutlineNode => ({
              title: node.title,
              goal: node.goal,
              turns: node.turns
                .map((beat: OutlineTurnBeat): OutlineTurnBeat => ({ ...beat, goal: beat.goal.trim() }))
                .filter((beat: OutlineTurnBeat): boolean => beat.goal.length > 0),
            }))
          : undefined;

      return {
        stageIndex,
        title: planned.title.trim(),
        goal: planned.goal.trim(),
        beats,
        targetTurns: planned.targetTurns,
        status: 'awaiting_review',
        ...(planned.tempo !== undefined ? { tempo: planned.tempo, stageTempo: planned.stageTempo ?? planned.tempo } : {}),
        ...(planned.role !== undefined ? { role: planned.role, stageRole: planned.stageRole ?? planned.role } : {}),
        ...(planned.timeSpanGoal !== undefined ? { timeSpanGoal: planned.timeSpanGoal } : {}),
        ...(richTurns !== undefined && richTurns.length > 0 ? { turns: richTurns } : {}),
        ...(richNodes !== undefined && richNodes.length > 0 ? { nodes: richNodes } : {}),
      };
    } catch (error) {
      if (isAbortLikeOutlineError(error, signal)) throw error;
      lastError = error;
      if (attempt >= maxRetries) break;
      if (error instanceof OutlineValidationError) {
        transcript.push({ role: 'assistant', content: lastRaw.trim() || '(空输出)' });
        const feedback: OutlineValidationResult = {
          valid: false,
          errors: [...error.errors],
          ...(error.diagnostics !== undefined ? { diagnostics: [...error.diagnostics] } : {}),
          ...(error.missing !== undefined ? { missing: [...error.missing] } : {}),
        };
        transcript.push({ role: 'user', content: renderOutlineRetryRequest(feedback) });
      } else if (retryDelayMs > 0) {
        await wait(retryDelayMs);
      }
    }
  }

  if (lastError instanceof OutlineValidationError) throw lastError;
  if (lastError !== undefined) throw lastError;
  throw new OutlineValidationError(['failed to parse stage outline from AI response'], lastRaw);
}
