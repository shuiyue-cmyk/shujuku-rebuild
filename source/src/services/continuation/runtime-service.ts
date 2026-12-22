/**
 * Multi-stage continuation workflow runtime.
 *
 * Each narrative stage runs planning -> drafting -> final review through an
 * injected `AiCompletionPort`, enforces `ContinuationAgentRunBudgetSettings`,
 * honors pause / resume / abort, and projects structured outputs plus pending
 * fix cards through the continuation session service.
 */

import type {
  AiCompletionRequest,
  AiCompletionResponse,
  ChatCompletionMessage,
} from '../../core/types/ai';
import {
  AGENT_PENDING_FIX_SOURCES,
  STAGE_ROLES,
  STAGE_TEMPOS,
  STAGE_TURN_FUNCTIONS,
  STAGE_TURN_MAINLINE_DELTAS,
  STAGE_TURN_PACINGS,
  STAGE_TURN_TIME_ADVANCES,
  type AgentPendingFix,
  type AgentPendingFixSource,
  type AgentPendingFixViolation,
  type ContinuationAgentApiPresetRole,
  type ContinuationAgentRunBudgetSettings,
  type ContinuationError,
  type ContinuationErrorPhase,
  type ContinuationSessionState,
  type ContinuationSettings,
  type ContinuationStageStatus,
  type ContinuationStopReason,
  type ContinuationTaskStatus,
  type ContinuationWritableModuleId,
  type PendingFixCard,
  type StageNode,
  type StageOutline,
  type StageRole,
  type StageTempo,
  type StageTurn,
  type StageTurnFunction,
  type StageTurnMainlineDelta,
  type StageTurnPacing,
  type StageTurnTimeAdvance,
} from '../../core/types/continuation';
import { abortableDelay, combineAbortSignals, createAbortError } from '../../core/utils/abort';
import { deepClone, extractJsonFromText, isPlainObject } from '../../core/utils/json';
import { stripThinkingTags } from '../../core/utils/text';
import {
  ContinuationMaterialsService,
  isContinuationWritableModule,
  type ContinuationMaterialCollection,
} from './materials-service';
import {
  ContinuationSessionService,
  getStageActiveOutline,
  type ContinuationFinalReviewIssue,
  type ContinuationFinalReviewResult,
  type ContinuationSessionDraft,
} from './session-service';

// ─── AI port & prompts ──────────────────────────────────────────────────────

export interface AiCompletionPort {
  complete(request: AiCompletionRequest): Promise<AiCompletionResponse>;
}

export type ContinuationWorkflowPhase = 'planning' | 'drafting' | 'final_review';

const PHASE_AGENTS: Readonly<Record<ContinuationWorkflowPhase, ContinuationAgentApiPresetRole>> = {
  planning: 'outline',
  drafting: 'main',
  final_review: 'finalReviewer',
};

const PHASE_NAMESPACES: Readonly<Record<ContinuationWorkflowPhase, `cont-${string}`>> = {
  planning: 'cont-outline',
  drafting: 'cont-draft',
  final_review: 'cont-final-review',
};

export interface ContinuationPromptBuildInput {
  phase: ContinuationWorkflowPhase;
  agentName: ContinuationAgentApiPresetRole;
  stageNumber: number;
  originInstruction: string;
  settings: ContinuationSettings;
  materialsText: string;
  outline: StageOutline | null;
  draftText: string;
  validationError?: string;
}

export type ContinuationPromptBuilder = (input: ContinuationPromptBuildInput) => readonly ChatCompletionMessage[];

/** Resolves the API preset name for an agent role from continuation settings. */
export function resolveContinuationPresetName(
  settings: ContinuationSettings | null | undefined,
  role: ContinuationAgentApiPresetRole,
): string | undefined {
  if (!settings) return undefined;
  const choice = settings.agentApiPresets?.[role];
  if (choice) {
    if (choice.mode === 'fixed') {
      const name = String(choice.presetName ?? '').trim();
      return name || undefined;
    }
    if (choice.mode === 'current') return undefined;
  }
  if (settings.apiPresetMode === 'fixed') {
    const name = String(settings.fixedApiPresetName ?? '').trim();
    return name || undefined;
  }
  return undefined;
}

function joinPromptParts(parts: Array<string | null | undefined>): string {
  return parts.map(part => (part ?? '').trim()).filter(Boolean).join('\n\n');
}

export function buildContinuationPhaseMessages(
  input: ContinuationPromptBuildInput,
): readonly ChatCompletionMessage[] {
  const outlineJson = input.outline ? JSON.stringify(input.outline, null, 2) : '';
  const validation = input.validationError ? `【上次校验错误】\n${input.validationError}` : '';
  const materials = input.materialsText ? `【参考资料】\n${input.materialsText}` : '';

  if (input.phase === 'planning') {
    const system =
      '你是 UnbirthDB 的续写阶段规划助手。请基于初始要求与参考资料规划下一阶段大纲，只输出 JSON（不要 Markdown 代码块）：' +
      '{"title":"阶段标题","goal":"阶段目标","tempo":"buildup|mixed|surge|aftermath","role":"setup|development|escalation|turn|payoff|aftermath",' +
      '"nodes":[{"title":"节点标题","goal":"节点目标","turns":[{"goal":"本轮目标","pacing":"setup|pressure|turn|cooldown"}]}]}。' +
      '节点与轮次编号由系统生成，不要输出 id 或计数。';
    const user = joinPromptParts([
      `【初始要求】\n${input.originInstruction}`,
      `当前阶段序号：${input.stageNumber}`,
      materials,
      validation,
    ]);
    return [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ];
  }

  if (input.phase === 'drafting') {
    const system =
      '你是续写正文起草助手。严格遵循阶段大纲与参考资料写出本阶段正文草稿；直接输出正文。' +
      '若需要同时登记待修复资料项，可输出 JSON：{"draft":"正文","pendingFixes":[{"module":"hooks|infoGap|constraints|storyArc|chronology|webRefs","violations":[{"path":"","message":""}],"lastError":"","completion":"partial|failed"}]}。';
    const user = joinPromptParts([
      `【初始要求】\n${input.originInstruction}`,
      `【当前阶段大纲】\n${outlineJson}`,
      materials,
      validation,
    ]);
    return [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ];
  }

  const system =
    '你是续写终审助手。检查正文草稿与大纲、参考资料的一致性，只输出 JSON：' +
    '{"approved":true,"summary":"终审结论","issues":[{"severity":"info|warning|error","module":"可选模块名","message":"问题描述"}],' +
    '"pendingFixes":[{"module":"hooks|infoGap|constraints|storyArc|chronology|webRefs","violations":[{"path":"","message":""}],"lastError":"","completion":"partial|failed","rangeStartIndex":0,"rangeEndIndex":0}]}。';
  const user = joinPromptParts([
    `【初始要求】\n${input.originInstruction}`,
    `【当前阶段大纲】\n${outlineJson}`,
    `【正文草稿】\n${input.draftText || '（无）'}`,
    materials,
    validation,
  ]);
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

// ─── Run budget ─────────────────────────────────────────────────────────────

export type ContinuationBudgetExhaustionReason =
  | 'maxIterations'
  | 'maxDelegations'
  | 'maxSameAgent'
  | 'maxConcurrent'
  | 'maxReads'
  | 'maxExtraReads';

const BUDGET_REASON_LABELS: Readonly<Record<ContinuationBudgetExhaustionReason, string>> = {
  maxIterations: '迭代次数上限',
  maxDelegations: '派工次数上限',
  maxSameAgent: '单代理调用上限',
  maxConcurrent: '并发上限',
  maxReads: '读取次数上限',
  maxExtraReads: '额外读取上限',
};

export interface ContinuationRunBudgetUsage {
  iterations: number;
  delegations: number;
  perAgent: Record<string, number>;
  reads: number;
  extraReads: number;
  concurrentPeak: number;
  limits: ContinuationAgentRunBudgetSettings;
  exhaustedReason: ContinuationBudgetExhaustionReason | null;
}

export type ContinuationBudgetReservation =
  | { ok: true }
  | { ok: false; reason: ContinuationBudgetExhaustionReason; agentName?: string };

export interface ContinuationRunBudget {
  /** Reserves one phase call; `scope` limits the per-agent cap to a single stage. */
  reserveIteration(agentName: string, scope?: string): ContinuationBudgetReservation;
  reserveRead(options?: { extra?: boolean }): ContinuationBudgetReservation;
  snapshot(): ContinuationRunBudgetUsage;
}

function positiveBudgetLimit(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

function nonNegativeBudgetLimit(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

export function normalizeContinuationRunBudgetLimits(
  limits?: Partial<ContinuationAgentRunBudgetSettings> | null,
): ContinuationAgentRunBudgetSettings {
  return {
    maxIterations: positiveBudgetLimit(limits?.maxIterations, 8),
    maxDelegations: positiveBudgetLimit(limits?.maxDelegations, 6),
    maxSameAgent: positiveBudgetLimit(limits?.maxSameAgent, 2),
    maxConcurrent: positiveBudgetLimit(limits?.maxConcurrent, 3),
    maxReads: nonNegativeBudgetLimit(limits?.maxReads, 8),
    maxExtraReads: nonNegativeBudgetLimit(limits?.maxExtraReads, 3),
  };
}

export function createContinuationRunBudget(
  limitsInput?: Partial<ContinuationAgentRunBudgetSettings> | null,
): ContinuationRunBudget {
  const limits = normalizeContinuationRunBudgetLimits(limitsInput);
  let iterations = 0;
  let delegations = 0;
  let reads = 0;
  let extraReads = 0;
  let concurrentPeak = 0;
  let exhaustedReason: ContinuationBudgetExhaustionReason | null = null;
  const perAgent: Record<string, number> = {};
  const perAgentByScope: Record<string, number> = {};

  const reject = (
    reason: ContinuationBudgetExhaustionReason,
    agentName?: string,
  ): ContinuationBudgetReservation => {
    if (!exhaustedReason) exhaustedReason = reason;
    return agentName ? { ok: false, reason, agentName } : { ok: false, reason };
  };

  return {
    reserveIteration(agentName: string, scope?: string): ContinuationBudgetReservation {
      if (iterations >= limits.maxIterations) return reject('maxIterations', agentName);
      if (delegations >= limits.maxDelegations) return reject('maxDelegations', agentName);
      const scopeKey = scope ? `${scope}\u001f${agentName}` : agentName;
      const usedInScope = perAgentByScope[scopeKey] ?? 0;
      if (usedInScope >= limits.maxSameAgent) return reject('maxSameAgent', agentName);
      if (1 > limits.maxConcurrent) return reject('maxConcurrent', agentName);
      iterations += 1;
      delegations += 1;
      perAgentByScope[scopeKey] = usedInScope + 1;
      perAgent[agentName] = (perAgent[agentName] ?? 0) + 1;
      concurrentPeak = Math.max(concurrentPeak, 1);
      return { ok: true };
    },
    reserveRead(options: { extra?: boolean } = {}): ContinuationBudgetReservation {
      if (reads >= limits.maxReads) return reject('maxReads');
      if (options.extra && extraReads >= limits.maxExtraReads) return reject('maxExtraReads');
      reads += 1;
      if (options.extra) extraReads += 1;
      return { ok: true };
    },
    snapshot(): ContinuationRunBudgetUsage {
      return {
        iterations,
        delegations,
        perAgent: { ...perAgent },
        reads,
        extraReads,
        concurrentPeak,
        limits: { ...limits },
        exhaustedReason,
      };
    },
  };
}

// ─── Response parsing & normalization ───────────────────────────────────────

export interface ContinuationParseContext {
  agentName: string;
  now: number;
}

export interface ContinuationPendingFixContext extends ContinuationParseContext {
  defaultSource?: AgentPendingFixSource;
  defaultCompletion?: 'partial' | 'failed';
}

function readTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readOptionalEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
): T | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new Error(`${field} 必须是字符串。`);
  const normalized = value.trim();
  if ((allowed as readonly string[]).includes(normalized)) return normalized as T;
  throw new Error(`${field} 取值非法：${normalized}`);
}

export function normalizeStageOutline(raw: unknown): StageOutline {
  if (!isPlainObject(raw)) throw new Error('大纲必须是 JSON 对象。');
  const title = readTrimmedString(raw.title);
  if (!title) throw new Error('大纲缺少 title。');
  const goal = readTrimmedString(raw.goal);
  if (!goal) throw new Error('大纲缺少 goal。');
  const tempo = readOptionalEnum<StageTempo>(raw.tempo, STAGE_TEMPOS, 'tempo');
  if (!tempo) throw new Error('大纲缺少 tempo。');
  const role = readOptionalEnum<StageRole>(raw.role, STAGE_ROLES, 'role');
  const timeSpanGoal = readTrimmedString(raw.timeSpanGoal) || undefined;
  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) {
    throw new Error('大纲至少需要一个 node。');
  }

  const nodes: StageNode[] = raw.nodes.map((rawNode, nodeIndex) => {
    if (!isPlainObject(rawNode)) throw new Error(`第 ${nodeIndex + 1} 个 node 必须是对象。`);
    const nodeTitle = readTrimmedString(rawNode.title);
    if (!nodeTitle) throw new Error(`第 ${nodeIndex + 1} 个 node 缺少 title。`);
    const nodeGoal = readTrimmedString(rawNode.goal);
    if (!nodeGoal) throw new Error(`第 ${nodeIndex + 1} 个 node 缺少 goal。`);
    if (!Array.isArray(rawNode.turns) || rawNode.turns.length === 0) {
      throw new Error(`node ${nodeIndex + 1} 至少需要一个 turn。`);
    }
    const turns: StageTurn[] = rawNode.turns.map((rawTurn, turnIndex) => {
      if (!isPlainObject(rawTurn)) {
        throw new Error(`node ${nodeIndex + 1} 第 ${turnIndex + 1} 个 turn 必须是对象。`);
      }
      const turnGoal = readTrimmedString(rawTurn.goal);
      if (!turnGoal) throw new Error(`node ${nodeIndex + 1} 第 ${turnIndex + 1} 个 turn 缺少 goal。`);
      const pacing = readOptionalEnum<StageTurnPacing>(rawTurn.pacing, STAGE_TURN_PACINGS, 'pacing');
      if (!pacing) throw new Error(`node ${nodeIndex + 1} 第 ${turnIndex + 1} 个 turn 缺少 pacing。`);
      const turnFunction = readOptionalEnum<StageTurnFunction>(rawTurn.function, STAGE_TURN_FUNCTIONS, 'function');
      const mainlineDelta = readOptionalEnum<StageTurnMainlineDelta>(
        rawTurn.mainlineDelta,
        STAGE_TURN_MAINLINE_DELTAS,
        'mainlineDelta',
      );
      const timeAdvance = readOptionalEnum<StageTurnTimeAdvance>(
        rawTurn.timeAdvance,
        STAGE_TURN_TIME_ADVANCES,
        'timeAdvance',
      );
      const timeAnchor = readTrimmedString(rawTurn.timeAnchor) || undefined;
      if (timeAdvance && ['weeks', 'months', 'years'].includes(timeAdvance) && !timeAnchor) {
        throw new Error(`timeAdvance 为 ${timeAdvance} 时必须提供 timeAnchor。`);
      }
      const turn: StageTurn = {
        id: readTrimmedString(rawTurn.id) || `node-${nodeIndex + 1}-turn-${turnIndex + 1}`,
        goal: turnGoal,
        pacing,
      };
      if (turnFunction) turn.function = turnFunction;
      if (mainlineDelta) turn.mainlineDelta = mainlineDelta;
      if (timeAdvance) turn.timeAdvance = timeAdvance;
      if (timeAnchor) turn.timeAnchor = timeAnchor;
      return turn;
    });
    const suggestedTurns =
      typeof rawNode.suggestedTurns === 'number' && Number.isFinite(rawNode.suggestedTurns) && rawNode.suggestedTurns > 0
        ? Math.floor(rawNode.suggestedTurns)
        : turns.length;
    return {
      id: readTrimmedString(rawNode.id) || `node-${nodeIndex + 1}`,
      title: nodeTitle,
      goal: nodeGoal,
      suggestedTurns,
      turns,
    };
  });

  const outline: StageOutline = {
    schemaVersion: 1,
    title,
    goal,
    tempo,
    totalTurns: nodes.reduce((sum, node) => sum + node.turns.length, 0),
    nodes,
  };
  if (role) outline.role = role;
  if (timeSpanGoal) outline.timeSpanGoal = timeSpanGoal;
  return outline;
}

export function parseStageOutlineResponse(text: string): StageOutline {
  const cleaned = stripThinkingTags(text ?? '').trim();
  if (!cleaned) throw new Error('大纲响应为空。');
  const parsed = extractJsonFromText<unknown>(cleaned);
  if (parsed === null || parsed === undefined) throw new Error('大纲响应中未找到合法 JSON。');
  let candidate: unknown = parsed;
  if (isPlainObject(parsed) && isPlainObject(parsed.outline)) candidate = parsed.outline;
  return normalizeStageOutline(candidate);
}

export function parseStageOutlineFromText(text: string): StageOutline | null {
  try {
    return parseStageOutlineResponse(text);
  } catch {
    return null;
  }
}

export function buildAgentPendingFix(input: {
  module: ContinuationWritableModuleId;
  agentName: string;
  violations: readonly AgentPendingFixViolation[];
  lastError?: string;
  source?: AgentPendingFixSource;
  completion?: 'partial' | 'failed';
  attempts?: number;
  firstFailedAtIndex?: number;
  rangeStartIndex?: number;
  rangeEndIndex?: number;
  acceptedKeys?: readonly string[];
  now: number;
  createdAt?: number;
}): AgentPendingFix {
  const violations = input.violations.map(violation => ({
    path: violation.path ?? '',
    message: violation.message,
  }));
  const lastError =
    input.lastError?.trim() ||
    violations.map(violation => violation.message).filter(Boolean).join('；') ||
    '资料条目未通过校验。';
  const rangeStartIndex = Math.max(0, Math.floor(input.rangeStartIndex ?? 0));
  const rangeEndIndex = Math.max(rangeStartIndex, Math.floor(input.rangeEndIndex ?? rangeStartIndex));
  return {
    module: input.module,
    agentName: input.agentName.trim() || '未记录角色',
    violations,
    attempts: Math.max(1, Math.floor(input.attempts ?? 1)),
    firstFailedAtIndex: Math.max(0, Math.floor(input.firstFailedAtIndex ?? 0)),
    lastError,
    source: input.source ?? 'contract_rejected',
    completion: input.completion ?? 'partial',
    rangeStartIndex,
    rangeEndIndex,
    acceptedKeys: input.acceptedKeys ? [...input.acceptedKeys] : [],
    createdAt: input.createdAt ?? input.now,
    updatedAt: input.now,
  };
}

export function normalizeContinuationPendingFix(
  raw: unknown,
  context: ContinuationPendingFixContext,
): AgentPendingFix | null {
  if (!isPlainObject(raw)) return null;
  const rawModule = readTrimmedString(raw.module);
  if (!isContinuationWritableModule(rawModule)) return null;

  const violations: AgentPendingFixViolation[] = [];
  if (Array.isArray(raw.violations)) {
    for (const item of raw.violations) {
      if (typeof item === 'string') {
        const message = item.trim();
        if (message) violations.push({ path: '', message });
        continue;
      }
      if (!isPlainObject(item)) continue;
      const message = readTrimmedString(item.message);
      if (!message) continue;
      violations.push({ path: readTrimmedString(item.path), message });
    }
  }
  const lastErrorRaw = readTrimmedString(raw.lastError);
  if (violations.length === 0 && lastErrorRaw) {
    violations.push({ path: '', message: lastErrorRaw });
  }

  const rawSource = readTrimmedString(raw.source);
  const source: AgentPendingFixSource = (AGENT_PENDING_FIX_SOURCES as readonly string[]).includes(rawSource)
    ? (rawSource as AgentPendingFixSource)
    : context.defaultSource ?? 'contract_rejected';
  const completion =
    raw.completion === 'failed' || raw.completion === 'partial'
      ? raw.completion
      : context.defaultCompletion ?? 'partial';
  const rangeStartIndex =
    typeof raw.rangeStartIndex === 'number' && Number.isFinite(raw.rangeStartIndex)
      ? Math.max(0, Math.floor(raw.rangeStartIndex))
      : 0;
  const rangeEndIndex =
    typeof raw.rangeEndIndex === 'number' && Number.isFinite(raw.rangeEndIndex)
      ? Math.max(rangeStartIndex, Math.floor(raw.rangeEndIndex))
      : rangeStartIndex;
  const acceptedKeys = Array.isArray(raw.acceptedKeys)
    ? raw.acceptedKeys.filter((key): key is string => typeof key === 'string')
    : [];

  return buildAgentPendingFix({
    module: rawModule,
    agentName: readTrimmedString(raw.agentName) || context.agentName,
    violations,
    lastError: lastErrorRaw,
    source,
    completion,
    attempts:
      typeof raw.attempts === 'number' && Number.isFinite(raw.attempts) && raw.attempts >= 1
        ? Math.floor(raw.attempts)
        : 1,
    firstFailedAtIndex:
      typeof raw.firstFailedAtIndex === 'number' && Number.isFinite(raw.firstFailedAtIndex)
        ? Math.floor(raw.firstFailedAtIndex)
        : 0,
    rangeStartIndex,
    rangeEndIndex,
    acceptedKeys,
    now: context.now,
  });
}

export function normalizeContinuationPendingFixes(
  rawList: unknown,
  context: ContinuationPendingFixContext,
): AgentPendingFix[] {
  if (!Array.isArray(rawList)) return [];
  const fixes: AgentPendingFix[] = [];
  for (const raw of rawList) {
    const fix = normalizeContinuationPendingFix(raw, context);
    if (fix) fixes.push(fix);
  }
  return fixes;
}

export interface ParsedContinuationDraftResponse {
  draftText: string;
  pendingFixes: AgentPendingFix[];
}

export function parseContinuationDraftResponse(
  text: string,
  context: ContinuationParseContext,
): ParsedContinuationDraftResponse {
  const cleaned = stripThinkingTags(text ?? '').trim();
  if (!cleaned) throw new Error('正文草稿为空。');
  let draftText = cleaned;
  let pendingFixes: AgentPendingFix[] = [];

  if (cleaned.startsWith('{') || cleaned.startsWith('```')) {
    const parsed = extractJsonFromText<unknown>(cleaned);
    if (isPlainObject(parsed)) {
      const rawDraft = typeof parsed.draft === 'string' ? parsed.draft : parsed.text;
      if (typeof rawDraft !== 'string') throw new Error('正文草稿为空。');
      draftText = stripThinkingTags(rawDraft).trim();
      if (parsed.pendingFixes !== undefined) {
        pendingFixes = normalizeContinuationPendingFixes(parsed.pendingFixes, context);
      }
    }
  }

  if (!draftText) throw new Error('正文草稿为空。');
  return { draftText, pendingFixes };
}

export interface ParsedContinuationFinalReview {
  review: ContinuationFinalReviewResult;
  pendingFixes: AgentPendingFix[];
}

export function parseContinuationFinalReview(
  text: string,
  context: ContinuationParseContext,
): ParsedContinuationFinalReview {
  const cleaned = stripThinkingTags(text ?? '').trim();
  if (!cleaned) throw new Error('终审响应为空。');
  const parsed = extractJsonFromText<unknown>(cleaned);
  if (!isPlainObject(parsed)) throw new Error('终审响应不是合法 JSON 对象。');

  const issues: ContinuationFinalReviewIssue[] = [];
  if (Array.isArray(parsed.issues)) {
    for (const rawIssue of parsed.issues) {
      if (!isPlainObject(rawIssue)) continue;
      const message = readTrimmedString(rawIssue.message);
      if (!message) continue;
      const severity =
        rawIssue.severity === 'info' || rawIssue.severity === 'error' ? rawIssue.severity : 'warning';
      const issue: ContinuationFinalReviewIssue = { severity, message };
      const moduleName = readTrimmedString(rawIssue.module);
      if (moduleName) issue.module = moduleName;
      const issuePath = readTrimmedString(rawIssue.path);
      if (issuePath) issue.path = issuePath;
      issues.push(issue);
    }
  }

  const pendingFixes = parsed.pendingFixes !== undefined
    ? normalizeContinuationPendingFixes(parsed.pendingFixes, {
        ...context,
        defaultCompletion: 'failed',
      })
    : [];

  // Error-level review findings tied to a writable module also surface as pending fixes
  // unless the model already returned an explicit fix for that module.
  const explicitModules = new Set(pendingFixes.map(fix => fix.module));
  const issueGroups = new Map<ContinuationWritableModuleId, AgentPendingFixViolation[]>();
  for (const issue of issues) {
    if (issue.severity !== 'error') continue;
    if (!isContinuationWritableModule(issue.module)) continue;
    if (explicitModules.has(issue.module)) continue;
    const list = issueGroups.get(issue.module) ?? [];
    list.push({ path: issue.path ?? '', message: issue.message });
    issueGroups.set(issue.module, list);
  }
  for (const [module, violations] of issueGroups) {
    pendingFixes.push(
      buildAgentPendingFix({
        module,
        agentName: context.agentName,
        violations,
        lastError: violations.map(violation => violation.message).join('；'),
        source: 'contract_rejected',
        completion: 'failed',
        now: context.now,
      }),
    );
  }

  const approved = typeof parsed.approved === 'boolean'
    ? parsed.approved
    : !issues.some(issue => issue.severity === 'error');
  const summary = readTrimmedString(parsed.summary);
  return {
    review: { ran: true, approved, summary, issues, rawText: cleaned },
    pendingFixes,
  };
}

// ─── Runtime contracts ──────────────────────────────────────────────────────

export interface ContinuationRuntimeServiceOptions {
  ai: AiCompletionPort;
  session?: ContinuationSessionService;
  materials?: ContinuationMaterialsService;
  now?: () => number;
  idFactory?: (prefix: string) => string;
  buildMessages?: ContinuationPromptBuilder;
  defaultSettings?: ContinuationSettings;
}

export interface ContinuationRuntimeRunRequest {
  originInstruction?: string;
  settings?: ContinuationSettings;
  chatIdentity?: string;
  /** Pre-accepted outline; skips planning for the first executed stage. */
  outline?: StageOutline;
  /** Narrative stages to execute (default 1). Multi-stage runs honor autoNextStage/maxAutomaticStages. */
  stages?: number;
  materials?: ContinuationMaterialCollection;
  materialsText?: string;
  signal?: AbortSignal | null;
}

export interface ContinuationPhaseResult {
  phase: ContinuationWorkflowPhase;
  agentName: ContinuationAgentApiPresetRole;
  ok: boolean;
  aiCalls: number;
  error: ContinuationError | null;
}

export interface ContinuationRuntimeStageOutcome {
  stageNumber: number;
  stageId: string;
  status: ContinuationStageStatus;
  outline: StageOutline | null;
  draftText: string;
  draft: ContinuationSessionDraft | null;
  finalReview: ContinuationFinalReviewResult | null;
  pendingFixes: AgentPendingFix[];
  phases: ContinuationPhaseResult[];
  aiCalls: number;
}

export interface ContinuationRuntimeRunResult {
  ok: boolean;
  status: ContinuationTaskStatus;
  stopReason: ContinuationStopReason | null;
  aborted: boolean;
  paused: boolean;
  awaitingOutlineReview: boolean;
  stages: ContinuationRuntimeStageOutcome[];
  pendingFixCards: PendingFixCard[];
  budget: ContinuationRunBudgetUsage;
  error: ContinuationError | null;
  session: ContinuationSessionState;
}

interface ActiveRunState {
  controller: AbortController;
  paused: boolean;
  aborted: boolean;
}

type RunControl =
  | { kind: 'paused' }
  | { kind: 'aborted' }
  | { kind: 'budget'; reason: ContinuationBudgetExhaustionReason; phase: ContinuationWorkflowPhase }
  | { kind: 'error'; error: ContinuationError; stopReason: ContinuationStopReason };

type PhaseCallResult<T> =
  | { kind: 'ok'; value: T; aiCalls: number }
  | { kind: 'stopped'; stop: 'paused' | 'aborted'; aiCalls: number }
  | { kind: 'budget'; reason: ContinuationBudgetExhaustionReason; aiCalls: number }
  | { kind: 'error'; error: ContinuationError; stopReason: ContinuationStopReason; aiCalls: number };

interface PhaseCallOptions<T> {
  run: ActiveRunState;
  budget: ContinuationRunBudget;
  settings: ContinuationSettings;
  signal: AbortSignal;
  externalSignal?: AbortSignal | null;
  phase: ContinuationWorkflowPhase;
  errorPhase: ContinuationErrorPhase;
  validationStopReason: ContinuationStopReason;
  stageNumber: number;
  originInstruction: string;
  materialsText: string;
  outline: StageOutline | null;
  draftText: string;
  parse: (text: string, response: AiCompletionResponse) => T;
}

function createRuntimeError(
  code: string,
  message: string,
  phase: ContinuationErrorPhase,
  retryable: boolean,
  details?: Record<string, unknown>,
): ContinuationError {
  return details ? { code, message, phase, retryable, details } : { code, message, phase, retryable };
}

function readStopState(run: ActiveRunState, externalSignal?: AbortSignal | null): 'paused' | 'aborted' | null {
  if (run.aborted || externalSignal?.aborted) return 'aborted';
  if (run.paused) return 'paused';
  return null;
}

function phaseToErrorPhase(phase: ContinuationWorkflowPhase): ContinuationErrorPhase {
  if (phase === 'planning') return 'outline_call';
  if (phase === 'drafting') return 'turn_call';
  return 'agent_loop';
}

export class ContinuationRuntimeService {
  private readonly ai: AiCompletionPort;
  private readonly session: ContinuationSessionService;
  private readonly materials: ContinuationMaterialsService;
  private readonly now: () => number;
  private readonly idFactory: (prefix: string) => string;
  private readonly buildMessages?: ContinuationPromptBuilder;
  private readonly defaultSettings?: ContinuationSettings;
  private activeRun: ActiveRunState | null = null;

  constructor(options: ContinuationRuntimeServiceOptions) {
    this.ai = options.ai;
    this.now = options.now ?? (() => Date.now());
    this.idFactory = options.idFactory ?? ((prefix: string) => `${prefix}-${Math.random().toString(36).slice(2, 10)}`);
    this.session =
      options.session ??
      new ContinuationSessionService({ now: this.now, idFactory: this.idFactory });
    this.materials = options.materials ?? new ContinuationMaterialsService();
    this.buildMessages = options.buildMessages;
    this.defaultSettings = options.defaultSettings;
  }

  getSession(): ContinuationSessionService {
    return this.session;
  }

  getMaterials(): ContinuationMaterialsService {
    return this.materials;
  }

  hasActiveRun(): boolean {
    return this.activeRun !== null;
  }

  // ─── Control ──────────────────────────────────────────────────────────────

  pause(): boolean {
    const run = this.activeRun;
    if (!run) {
      return false;
    }
    if (run.paused || run.aborted) return false;
    run.paused = true;
    run.controller.abort(createAbortError('续写已暂停。'));
    return true;
  }

  abort(): boolean {
    const run = this.activeRun;
    if (!run) {
      const status = this.session.getStatus();
      if (this.session.getTaskId() && status !== 'completed' && status !== 'abandoned') {
        this.session.markPaused({ stopReason: 'manual', error: null });
        return true;
      }
      return false;
    }
    if (run.aborted) return false;
    run.aborted = true;
    run.controller.abort(createAbortError('续写已中止。'));
    return true;
  }

  // ─── Public entry points ──────────────────────────────────────────────────

  async run(request: ContinuationRuntimeRunRequest): Promise<ContinuationRuntimeRunResult> {
    if (this.activeRun) {
      return this.immediateFailure(
        'CONTINUATION_RUN_IN_PROGRESS',
        '已有续写运行在进行中。',
        'agent_loop',
        request.settings?.agentRunBudget ?? this.session.getSettings()?.agentRunBudget,
      );
    }
    if (request.chatIdentity) this.session.setChatIdentity(request.chatIdentity);
    const settings = this.resolveSettings(request);
    if (!settings) {
      return this.immediateFailure('CONTINUATION_SETTINGS_MISSING', '缺少续写设置。', 'load');
    }
    const origin = String(request.originInstruction ?? '').trim();
    if (!origin) {
      return this.immediateFailure('CONTINUATION_ORIGIN_REQUIRED', '续写任务需要非空的初始要求。', 'load', settings.agentRunBudget);
    }

    let presetOutline: StageOutline | undefined;
    if (request.outline) {
      try {
        presetOutline = normalizeStageOutline(request.outline);
      } catch (error) {
        const runtimeError = createRuntimeError(
          'CONTINUATION_OUTLINE_INVALID',
          error instanceof Error ? error.message : String(error),
          'outline_validate',
          false,
        );
        this.session.startTask({ originInstruction: origin, settings });
        this.session.markFailed(runtimeError, 'outline_validation_failed');
        return this.failureFromSession(runtimeError, settings.agentRunBudget);
      }
    }

    this.session.startTask({ originInstruction: origin, settings });
    this.session.saveDraft({
      stageNumber: 1,
      outline: presetOutline ?? null,
      text: '',
      planningCompleted: Boolean(presetOutline),
      draftingCompleted: false,
      finalReviewCompleted: false,
    });
    return this.executeStages({
      settings,
      originInstruction: origin,
      materialsText: this.resolveMaterialsText(request),
      startStageNumber: 1,
      stageCount: this.resolveStageCount(request.stages, settings),
      presetOutline,
      externalSignal: request.signal,
    });
  }

  async resume(request: ContinuationRuntimeRunRequest = {}): Promise<ContinuationRuntimeRunResult> {
    if (this.activeRun) {
      return this.immediateFailure(
        'CONTINUATION_RUN_IN_PROGRESS',
        '已有续写运行在进行中。',
        'agent_loop',
        request.settings?.agentRunBudget ?? this.session.getSettings()?.agentRunBudget,
      );
    }
    if (request.chatIdentity) this.session.setChatIdentity(request.chatIdentity);
    const settings = this.resolveSettings(request);
    if (!settings) {
      return this.immediateFailure('CONTINUATION_SETTINGS_MISSING', '缺少续写设置。', 'load');
    }
    if (!this.session.getTaskId()) {
      return this.immediateFailure(
        'CONTINUATION_NOTHING_TO_RESUME',
        '没有可继续的续写任务。',
        'load',
        settings.agentRunBudget,
      );
    }

    let presetOutline: StageOutline | undefined;
    if (request.outline) {
      try {
        presetOutline = normalizeStageOutline(request.outline);
      } catch (error) {
        const runtimeError = createRuntimeError(
          'CONTINUATION_OUTLINE_INVALID',
          error instanceof Error ? error.message : String(error),
          'outline_validate',
          false,
        );
        this.session.markFailed(runtimeError, 'outline_validation_failed');
        return this.failureFromSession(runtimeError, settings.agentRunBudget);
      }
    }

    const draft = this.session.getDraft();
    const stages = this.session.getStages();
    const currentStageNumber =
      draft?.stageNumber ??
      (stages.length > 0 ? Math.max(...stages.map(stage => stage.stageNumber)) : 1);
    const currentStage = this.session.getStageByNumber(currentStageNumber);
    const draftIncomplete =
      draft !== null &&
      (!draft.planningCompleted ||
        !draft.draftingCompleted ||
        (settings.finalReview.enabled && !draft.finalReviewCompleted));
    const stageIncomplete =
      currentStage !== null &&
      currentStage.status !== 'completed' &&
      currentStage.status !== 'abandoned';
    const awaitingReview = this.session.getStatus() === 'awaiting_outline_review';

    if (draftIncomplete || stageIncomplete || awaitingReview) {
      return this.executeStages({
        settings,
        originInstruction: draft?.originInstruction ?? this.session.getOriginInstruction(),
        materialsText: this.resolveMaterialsText(request),
        startStageNumber: currentStageNumber,
        stageCount: 1,
        presetOutline,
        externalSignal: request.signal,
      });
    }

    const requestedNext = Math.max(0, Math.floor(Number(request.stages) || 0));
    if (requestedNext <= 0) {
      return this.immediateFailure(
        'CONTINUATION_NOTHING_TO_RESUME',
        '当前没有待继续的续写阶段。',
        'load',
        settings.agentRunBudget,
      );
    }
    const nextStageNumber = Math.max(
      draft?.stageNumber ?? 0,
      ...stages.map(stage => stage.stageNumber),
      0,
    ) + 1;
    return this.executeStages({
      settings,
      originInstruction: this.session.getOriginInstruction(),
      materialsText: this.resolveMaterialsText(request),
      startStageNumber: nextStageNumber,
      stageCount: this.resolveStageCount(requestedNext, settings),
      presetOutline,
      externalSignal: request.signal,
    });
  }

  // ─── Internal workflow ────────────────────────────────────────────────────

  private resolveSettings(request: ContinuationRuntimeRunRequest): ContinuationSettings | null {
    if (request.settings) return deepClone(request.settings);
    const saved = this.session.getSettings();
    if (saved) return saved;
    return this.defaultSettings ? deepClone(this.defaultSettings) : null;
  }

  private resolveStageCount(requested: number | undefined, settings: ContinuationSettings): number {
    const maxAutomatic = Math.max(1, Math.floor(Number(settings.maxAutomaticStages) || 1));
    const requestedStages = requested === undefined
      ? 1
      : Math.max(1, Math.floor(Number(requested) || 1));
    if (requestedStages > 1 && !settings.autoNextStage) return 1;
    return Math.min(requestedStages, maxAutomatic);
  }

  private resolveMaterialsText(request: ContinuationRuntimeRunRequest): string {
    if (typeof request.materialsText === 'string') return request.materialsText;
    if (request.materials) return this.materials.format(request.materials);
    return '';
  }

  private immediateFailure(
    code: string,
    message: string,
    phase: ContinuationErrorPhase,
    budgetLimits?: ContinuationAgentRunBudgetSettings | null,
  ): ContinuationRuntimeRunResult {
    const error = createRuntimeError(code, message, phase, false);
    const state = this.session.captureState();
    return {
      ok: false,
      status: state.status ?? 'failed',
      stopReason: state.stopReason,
      aborted: false,
      paused: false,
      awaitingOutlineReview: false,
      stages: [],
      pendingFixCards: this.session.getPendingFixCards(),
      budget: createContinuationRunBudget(budgetLimits).snapshot(),
      error,
      session: state,
    };
  }

  private failureFromSession(
    error: ContinuationError,
    budgetLimits?: ContinuationAgentRunBudgetSettings | null,
  ): ContinuationRuntimeRunResult {
    const state = this.session.captureState();
    return {
      ok: false,
      status: state.status ?? 'failed',
      stopReason: state.stopReason,
      aborted: false,
      paused: false,
      awaitingOutlineReview: false,
      stages: [],
      pendingFixCards: this.session.getPendingFixCards(),
      budget: createContinuationRunBudget(budgetLimits).snapshot(),
      error,
      session: state,
    };
  }

  private async callPhaseWithRetries<T>(
    options: PhaseCallOptions<T>,
  ): Promise<PhaseCallResult<T>> {
    const {
      run,
      budget,
      settings,
      signal,
      externalSignal,
      phase,
      validationStopReason,
      stageNumber,
      originInstruction,
      materialsText,
      outline,
      draftText,
      parse,
    } = options;
    const agentName = PHASE_AGENTS[phase];
    const maxAttempts = 1 + Math.max(0, Math.floor(Number(settings.internalAiRetryLimit) || 0));
    const retryDelayMs = Math.max(0, Number(settings.retryDelaySeconds) || 0) * 1000;
    const builder = this.buildMessages ?? buildContinuationPhaseMessages;
    let aiCalls = 0;
    let validationError: string | undefined;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const stoppedBefore = readStopState(run, externalSignal);
      if (stoppedBefore) return { kind: 'stopped', stop: stoppedBefore, aiCalls };

      const reservation = budget.reserveIteration(agentName, `stage-${stageNumber}`);
      if (reservation.ok === false) return { kind: 'budget', reason: reservation.reason, aiCalls };
      aiCalls += 1;

      const messages = builder({
        phase,
        agentName,
        stageNumber,
        originInstruction,
        settings,
        materialsText,
        outline: outline ? deepClone(outline) : null,
        draftText,
        validationError,
      });
      const request: AiCompletionRequest = {
        messages,
        presetName: resolveContinuationPresetName(settings, agentName),
        signal,
        namespace: PHASE_NAMESPACES[phase],
      };
      if (settings.promptCacheEnabled) request.promptCacheKey = `continuation:${agentName}`;

      let response: AiCompletionResponse;
      try {
        response = await this.ai.complete(request);
      } catch (error) {
        const stoppedAfter = readStopState(run, externalSignal);
        if (stoppedAfter) return { kind: 'stopped', stop: stoppedAfter, aiCalls };
        const message = error instanceof Error ? error.message : String(error);
        if (attempt < maxAttempts - 1) {
          if (retryDelayMs > 0) await abortableDelay(retryDelayMs, signal);
          const stoppedAfterDelay = readStopState(run, externalSignal);
          if (stoppedAfterDelay) return { kind: 'stopped', stop: stoppedAfterDelay, aiCalls };
          continue;
        }
        return {
          kind: 'error',
          error: createRuntimeError(
            'CONTINUATION_AI_CALL_FAILED',
            `续写 AI 调用失败：${message}`,
            options.errorPhase,
            true,
            { attempt: attempt + 1, phase },
          ),
          stopReason: 'internal_ai_retry_exhausted',
          aiCalls,
        };
      }

      const stoppedAfter = readStopState(run, externalSignal);
      if (stoppedAfter) return { kind: 'stopped', stop: stoppedAfter, aiCalls };

      try {
        const value = parse(response.text ?? '', response);
        return { kind: 'ok', value, aiCalls };
      } catch (error) {
        validationError = error instanceof Error ? error.message : String(error);
        if (attempt < maxAttempts - 1) {
          if (retryDelayMs > 0) await abortableDelay(retryDelayMs, signal);
          const stoppedAfterDelay = readStopState(run, externalSignal);
          if (stoppedAfterDelay) return { kind: 'stopped', stop: stoppedAfterDelay, aiCalls };
          continue;
        }
        return {
          kind: 'error',
          error: createRuntimeError(
            'CONTINUATION_RESPONSE_VALIDATION_FAILED',
            `续写响应校验失败：${validationError}`,
            options.errorPhase,
            true,
            { attempt: attempt + 1, phase, validationError },
          ),
          stopReason: validationStopReason,
          aiCalls,
        };
      }
    }

    return {
      kind: 'error',
      error: createRuntimeError(
        'CONTINUATION_RESPONSE_VALIDATION_FAILED',
        '续写响应校验失败。',
        options.errorPhase,
        true,
        { phase },
      ),
      stopReason: validationStopReason,
      aiCalls,
    };
  }

  private async executeStages(params: {
    settings: ContinuationSettings;
    originInstruction: string;
    materialsText: string;
    startStageNumber: number;
    stageCount: number;
    presetOutline?: StageOutline;
    externalSignal?: AbortSignal | null;
  }): Promise<ContinuationRuntimeRunResult> {
    const { settings, originInstruction, materialsText, startStageNumber, stageCount, externalSignal } = params;
    const session = this.session;
    const budget = createContinuationRunBudget(settings.agentRunBudget);
    const controller = new AbortController();
    const run: ActiveRunState = { controller, paused: false, aborted: false };
    const signal = externalSignal
      ? combineAbortSignals([externalSignal, controller.signal])
      : controller.signal;
    this.activeRun = run;

    const outcomes: ContinuationRuntimeStageOutcome[] = [];
    let control: RunControl | null = null;
    let awaitingOutlineReview = false;

    const pushPhaseRecord = (
      outcome: ContinuationRuntimeStageOutcome,
      phase: ContinuationWorkflowPhase,
      result: PhaseCallResult<unknown>,
    ): void => {
      outcome.aiCalls += result.aiCalls;
      outcome.phases.push({
        phase,
        agentName: PHASE_AGENTS[phase],
        ok: result.kind === 'ok',
        aiCalls: result.aiCalls,
        error: result.kind === 'error' ? deepClone(result.error) : null,
      });
    };

    const controlFromFailure = (result: Exclude<PhaseCallResult<unknown>, { kind: 'ok' }>, phase: ContinuationWorkflowPhase): RunControl => {
      if (result.kind === 'stopped') return result.stop === 'aborted' ? { kind: 'aborted' } : { kind: 'paused' };
      if (result.kind === 'budget') return { kind: 'budget', reason: result.reason, phase };
      return { kind: 'error', error: result.error, stopReason: result.stopReason };
    };

    const ensureRunningStage = (
      stageNumber: number,
      outline: StageOutline,
    ): ReturnType<ContinuationSessionService['createStage']> => {
      let stage = session.getStageByNumber(stageNumber);
      if (!stage) {
        stage = session.createStage({ stageNumber, outline, status: 'running' });
      } else {
        const activeOutline = getStageActiveOutline(stage);
        const sameOutline = JSON.stringify(activeOutline) === JSON.stringify(outline);
        if (!sameOutline) {
          stage = session.acceptStageOutline(stage.stageId, outline) ?? stage;
        } else if (stage.status !== 'running') {
          stage = session.acceptStageOutline(stage.stageId) ?? stage;
        }
      }
      session.setActiveStage(stage.stageId);
      return stage;
    };

    try {
      const initialStop = readStopState(run, externalSignal);
      if (initialStop) {
        control = initialStop === 'aborted' ? { kind: 'aborted' } : { kind: 'paused' };
      }

      for (let offset = 0; offset < stageCount && !control; offset += 1) {
        const stageNumber = startStageNumber + offset;
        const existingDraft = session.getDraft();
        const continuingDraft =
          existingDraft !== null &&
          existingDraft.stageNumber === stageNumber &&
          (existingDraft.planningCompleted ||
            existingDraft.draftingCompleted ||
            existingDraft.finalReviewCompleted ||
            existingDraft.outline !== null ||
            Boolean(existingDraft.text));

        if (!continuingDraft) {
          session.saveDraft({
            stageNumber,
            outline: null,
            text: '',
            planningCompleted: false,
            draftingCompleted: false,
            finalReviewCompleted: false,
          });
        }
        session.markRunning();

        const outcome: ContinuationRuntimeStageOutcome = {
          stageNumber,
          stageId: '',
          status: 'planning',
          outline: null,
          draftText: '',
          draft: null,
          finalReview: null,
          pendingFixes: [],
          phases: [],
          aiCalls: 0,
        };
        outcomes.push(outcome);

        let draft = session.getDraft() as ContinuationSessionDraft;
        let outline: StageOutline | null = draft.outline;
        const preset = offset === 0 ? params.presetOutline : undefined;

        if (preset) {
          outline = deepClone(preset);
          session.saveDraft({
            outline,
            planningCompleted: true,
            draftingCompleted: false,
            finalReviewCompleted: false,
            text: '',
          });
          draft = session.getDraft() as ContinuationSessionDraft;
        }

        // ── Planning ──
        if (!outline || !draft.planningCompleted) {
          const result = await this.callPhaseWithRetries({
            run,
            budget,
            settings,
            signal,
            externalSignal,
            phase: 'planning',
            errorPhase: 'outline_call',
            validationStopReason: 'outline_validation_failed',
            stageNumber,
            originInstruction,
            materialsText,
            outline: null,
            draftText: '',
            parse: (text) => parseStageOutlineResponse(text),
          });
          pushPhaseRecord(outcome, 'planning', result);
          if (result.kind !== 'ok') {
            control = controlFromFailure(result, 'planning');
            break;
          }
          outline = result.value;
          session.saveDraft({
            outline,
            planningCompleted: true,
            draftingCompleted: false,
            finalReviewCompleted: false,
            text: '',
          });
          draft = session.getDraft() as ContinuationSessionDraft;
          outcome.outline = deepClone(outline);

          if (settings.outlinePreview) {
            let previewStage = session.getStageByNumber(stageNumber);
            if (!previewStage) {
              previewStage = session.createStage({ stageNumber, outline, status: 'awaiting_review' });
            } else {
              previewStage = session.acceptStageOutline(previewStage.stageId, outline) ?? previewStage;
              previewStage = session.setStageStatus(previewStage.stageId, 'awaiting_review') ?? previewStage;
            }
            session.setActiveStage(previewStage.stageId);
            session.markAwaitingOutlineReview();
            outcome.stageId = previewStage.stageId;
            outcome.status = 'awaiting_review';
            outcome.draft = session.getDraft();
            awaitingOutlineReview = true;
            break;
          }
        }

        if (!outline) {
          control = {
            kind: 'error',
            error: createRuntimeError('CONTINUATION_OUTLINE_MISSING', '续写阶段缺少大纲。', 'outline_validate', false),
            stopReason: 'outline_validation_failed',
          };
          break;
        }

        outcome.outline = deepClone(outline);
        const stage = ensureRunningStage(stageNumber, outline);
        outcome.stageId = stage.stageId;
        outcome.status = 'running';

        // ── Drafting ──
        if (!draft.draftingCompleted) {
          const result = await this.callPhaseWithRetries({
            run,
            budget,
            settings,
            signal,
            externalSignal,
            phase: 'drafting',
            errorPhase: 'turn_call',
            validationStopReason: 'internal_ai_retry_exhausted',
            stageNumber,
            originInstruction,
            materialsText,
            outline,
            draftText: '',
            parse: (text) => parseContinuationDraftResponse(text, { agentName: PHASE_AGENTS.drafting, now: this.now() }),
          });
          pushPhaseRecord(outcome, 'drafting', result);
          if (result.kind !== 'ok') {
            control = controlFromFailure(result, 'drafting');
            break;
          }
          const parsed = result.value;
          if (parsed.pendingFixes.length > 0) {
            session.registerPendingFixes(parsed.pendingFixes);
            outcome.pendingFixes.push(...deepClone(parsed.pendingFixes));
          }
          session.saveDraft({ text: parsed.draftText, draftingCompleted: true });
          draft = session.getDraft() as ContinuationSessionDraft;
        }
        outcome.draftText = draft.text;

        // ── Final review ──
        if (settings.finalReview.enabled) {
          if (!draft.finalReviewCompleted) {
            const result = await this.callPhaseWithRetries({
              run,
              budget,
              settings,
              signal,
              externalSignal,
              phase: 'final_review',
              errorPhase: 'agent_loop',
              validationStopReason: 'internal_ai_retry_exhausted',
              stageNumber,
              originInstruction,
              materialsText,
              outline,
              draftText: draft.text,
              parse: (text) =>
                parseContinuationFinalReview(text, { agentName: PHASE_AGENTS.final_review, now: this.now() }),
            });
            pushPhaseRecord(outcome, 'final_review', result);
            if (result.kind !== 'ok') {
              control = controlFromFailure(result, 'final_review');
              break;
            }
            const parsed = result.value;
            if (parsed.pendingFixes.length > 0) {
              session.registerPendingFixes(parsed.pendingFixes);
              outcome.pendingFixes.push(...deepClone(parsed.pendingFixes));
            }
            session.setFinalReview(parsed.review);
            outcome.finalReview = deepClone(parsed.review);
            session.saveDraft({ finalReviewCompleted: true });
          } else {
            const review = session.getFinalReview();
            outcome.finalReview = review ?? { ran: true, approved: true, summary: '', issues: [] };
          }
        } else {
          session.saveDraft({ finalReviewCompleted: true });
          outcome.finalReview = {
            ran: false,
            skippedReason: 'disabled',
            approved: true,
            summary: '',
            issues: [],
          };
        }

        // ── Stage completion ──
        session.completeStage(stage.stageId);
        outcome.status = 'completed';
        outcome.draft = session.getDraft();
      }

      // ── Finalization ──
      let failureError: ContinuationError | null = null;
      let aborted = false;
      let paused = false;

      if (control) {
        const lastOutcome = outcomes[outcomes.length - 1];
        if (control.kind === 'aborted') {
          aborted = true;
          if (lastOutcome && lastOutcome.status !== 'completed') {
            lastOutcome.status = 'abandoned';
            if (lastOutcome.stageId) session.setStageStatus(lastOutcome.stageId, 'abandoned');
          }
          session.markPaused({ stopReason: 'manual', error: null });
        } else if (control.kind === 'paused') {
          paused = true;
          session.markPaused({ stopReason: null, error: null });
        } else if (control.kind === 'budget') {
          paused = true;
          failureError = createRuntimeError(
            'CONTINUATION_RUN_BUDGET_EXHAUSTED',
            `续写运行预算已耗尽：${BUDGET_REASON_LABELS[control.reason]}`,
            phaseToErrorPhase(control.phase),
            false,
            { reason: control.reason, usage: budget.snapshot() },
          );
          session.markPaused({ stopReason: null, error: failureError });
        } else {
          failureError = control.error;
          if (lastOutcome) {
            lastOutcome.status = 'failed';
            if (lastOutcome.stageId) session.setStageStatus(lastOutcome.stageId, 'failed');
          }
          session.markFailed(control.error, control.stopReason);
        }
      } else if (awaitingOutlineReview) {
        // Session status was already set to awaiting_outline_review.
      } else if (outcomes.length > 0 && outcomes.every(outcome => outcome.status === 'completed')) {
        session.markCompleted();
      }

      const state = session.captureState();
      return {
        ok: !failureError && !aborted,
        status: state.status ?? 'failed',
        stopReason: state.stopReason,
        aborted,
        paused,
        awaitingOutlineReview,
        stages: outcomes,
        pendingFixCards: session.getPendingFixCards(),
        budget: budget.snapshot(),
        error: failureError,
        session: state,
      };
    } finally {
      if (this.activeRun === run) this.activeRun = null;
    }
  }
}
