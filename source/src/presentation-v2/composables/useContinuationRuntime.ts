/**
 * useContinuationRuntime — 智能续写运行时状态与动作编排。
 *
 * Backed by `src/` (`services.continuation`, `services.settings`).
 * Zero legacy imports. Safe when `getUiBridge() === null`.
 */
import { computed, getCurrentInstance, onBeforeUnmount, ref } from 'vue';
import {
  RESUMABLE_CONTINUATION_STOP_REASONS,
  type ContinuationSessionState,
  type ContinuationStopReason,
  type ContinuationTaskStatus,
  type StageOutline,
} from '../../domain/m5-contracts';
import {
  V39_AGENT_PROMPT_SEGMENTS,
  buildV39DefaultContinuationOutlinePrompt,
  validatePromptSegments as validateDomainPromptSegments,
  type ContinuationPromptSegmentV39,
} from '../../domain/continuation/default-prompts-v39';
import {
  validateStageOutline,
  type StageRole,
  type StageTempo,
} from '../../domain/continuation/outline-planner';
import {
  getCurrentChatId,
  getUiBridge,
  notifyContinuationSessionChanged,
  readSectionFromSettings,
  writeSectionToSettings,
} from '../../ui-bridge/runtime-context';
import type { ContinuationPromptKind } from '../../ui-bridge/v3-extra-facades';
import { useToastStore } from '../stores/toast-store';

/** 连续高压轮上限的可配置上界。 */
export const CONTINUATION_MAX_CONSECUTIVE_PRESSURE_TURNS_MAX_UI_ACU = 20;

export const CONTINUATION_AGENT_PROMPT_KEYS_UI = [
  'main',
  'arcArchitect',
  'maintainer',
  'mainlinePlanner',
  'beatPlanner',
  'reviewer',
  'finalReviewer',
  'webResearcher',
  'instructionComposer',
  'requirementsMaintainer',
] as const;

export type ContinuationAgentPromptKey_UI = (typeof CONTINUATION_AGENT_PROMPT_KEYS_UI)[number];

export interface ContinuationPromptSegmentView {
  role: string;
  content: string;
  enabled?: boolean;
  deletable?: boolean;
  pinned?: boolean;
}

export type ContinuationStageRoleView = StageRole;

export interface ContinuationPromptBundle_ACU {
  outlinePrompt: ContinuationPromptSegmentView[];
  agentPrompts: Record<ContinuationAgentPromptKey_UI, ContinuationPromptSegmentView[]>;
}

export interface ContinuationSettingsView {
  stageSize: 'short' | 'standard' | 'long' | 'custom';
  customTurnMin: number | null;
  customTurnMax: number | null;
  storyArcVolumePlan: string;
  customStoryArcVolumeCount: number | null;
  outlinePreview: boolean;
  autoNextStage: boolean;
  maxAutomaticStages: number;
  loopTags: string;
  loopDelaySeconds: number;
  totalDurationMinutes: number;
  retryDelaySeconds: number;
  generationRetryLimit: number;
  internalAiRetryLimit: number;
  minGenerationTokens: number;
  maxConsecutivePressureTurns: number;
  storyWindowFloors: number;
  agentHistoryTokenBudget: number;
  storyTailFloors: number;
  agentReadTokenBudget: number | string;
  agentReadFallbackTokens: number;
  finalReview: Record<string, unknown>;
  workflow: Record<string, unknown>;
  webResearch: Record<string, unknown>;
  contextExtractRules: Array<{ start: string; end: string }>;
  contextExcludeRules: Array<{ start: string; end: string }>;
  agentRunBudget: Record<string, unknown>;
  apiPresetMode: 'current' | 'fixed';
  fixedApiPresetName: string;
  promptCacheEnabled: boolean;
  agentApiPresets: Record<string, { mode: 'inherit' | 'current' | 'fixed'; presetName: string } | string>;
  outlinePrompt: ContinuationPromptSegmentView[];
  agentPrompts: Record<ContinuationAgentPromptKey_UI, ContinuationPromptSegmentView[]>;
  promptForceDefaultVersion?: string;
}

export type ContinuationStageTempoView = 'buildup' | 'mixed' | 'surge' | 'aftermath';
export type ContinuationTurnPacingView = 'setup' | 'pressure' | 'turn' | 'cooldown';

export interface ContinuationTurnView {
  id: string;
  goal: string;
  instruction: string;
  pacing: ContinuationTurnPacingView;
  function?: string;
  mainlineDelta?: string;
  timeAdvance?: string;
  timeAnchor?: string;
  inferred?: string[];
}

export interface ContinuationNodeView {
  id: string;
  title: string;
  goal: string;
  suggestedTurns: number;
  turns: ContinuationTurnView[];
}

export interface ContinuationRevisionView {
  revision: number;
  createdAt: number;
  reason: 'initial' | 'auto_next_stage' | 'manual_replan';
  replanInstruction: string;
  frozen: boolean;
  outline: {
    schemaVersion: 1;
    title: string;
    goal: string;
    role?: ContinuationStageRoleView;
    stageRole?: ContinuationStageRoleView;
    timeSpanGoal?: string;
    tempo: ContinuationStageTempoView;
    totalTurns: number;
    nodes: ContinuationNodeView[];
  };
}

export interface ContinuationStageView {
  stageId: string;
  stageNumber: number;
  activeRevision: number;
  completedTurns: number;
  status: string;
  activeNodeIndex: number;
  activeTurnIndex: number;
  revisions: ContinuationRevisionView[];
}

export interface ContinuationTaskView {
  taskId: string;
  originInstruction: string;
  status: ContinuationTaskStatus;
  createdAt: number;
  updatedAt: number;
  runStartedAt: number | null;
  deadlineAt: number | null;
  runStageCount: number;
  stopReason: ContinuationStopReason | null;
  lastError: { message: string } | null;
  activeStageId: string | null;
  pendingHostTurn: {
    status: string;
    retryCount: number;
    identity: {
      chatIdentity: string;
      taskId: string;
      stageId: string;
      revision: number;
      nodeId: string;
      turnId: string;
      attemptId: string;
    };
    capture: {
      capturedAt: number;
      capturedChatLength: number;
      capturedAiFloorCount: number;
      generationSeq: number | null;
    };
  } | null;
  timeline: Array<{
    id: string;
    at: number;
    kind: string;
    stageId?: string;
    revision?: number;
    nodeId?: string;
    turnId?: string;
  }>;
  stages: ContinuationStageView[];
}

const CONTINUATION_SETTINGS_SECTION_KEY = 'continuationSettings';
const CONTINUATION_SESSION_SECTION_KEY = 'continuationSession';

const PROMPT_KIND_TO_AGENT_KEY: Readonly<Record<string, ContinuationAgentPromptKey_UI>> = {
  main: 'main',
  agent_main: 'main',
  arcArchitect: 'arcArchitect',
  agent_arc: 'arcArchitect',
  maintainer: 'maintainer',
  agent_maintainer: 'maintainer',
  mainlinePlanner: 'mainlinePlanner',
  agent_mainline: 'mainlinePlanner',
  agent_planner: 'mainlinePlanner',
  beatPlanner: 'beatPlanner',
  agent_beat: 'beatPlanner',
  reviewer: 'reviewer',
  agent_reviewer: 'reviewer',
  finalReviewer: 'finalReviewer',
  agent_final_reviewer: 'finalReviewer',
  webResearcher: 'webResearcher',
  agent_web_researcher: 'webResearcher',
  instructionComposer: 'instructionComposer',
  agent_instruction_composer: 'instructionComposer',
  agent_writer: 'instructionComposer',
  requirementsMaintainer: 'requirementsMaintainer',
  agent_requirements_maintainer: 'requirementsMaintainer',
};

type ContinuationTurnExecutorFn = (
  instruction: string,
  signal: AbortSignal,
) => Promise<{ ok: boolean; output?: string; error?: string; nonRetryable?: boolean }>;

interface ExtendedContinuationService {
  updateStageOutline?: (sessionId: string, outline: StageOutline, options?: { baseRevision?: number }) => ContinuationSessionState;
  saveActiveOutline?: (sessionId: string, outline: StageOutline, baseRevision?: number) => ContinuationSessionState;
  approveOutline?: (sessionId: string, options?: { outline?: StageOutline; baseRevision?: number; expectedStageIndex?: number }) => ContinuationSessionState;
  clearAll?: (chatId?: string | null) => void;
  startOrResumeWithHost?: (
    sessionId: string,
    signal?: AbortSignal,
    options?: { onStateChange?: (state: ContinuationSessionState) => void },
  ) => Promise<ContinuationSessionState>;
  confirmOutlineAndContinueWithHost?: (
    sessionId: string,
    signal?: AbortSignal,
    options?: { outline?: StageOutline; baseRevision?: number; expectedStageIndex?: number; onStateChange?: (state: ContinuationSessionState) => void },
  ) => Promise<ContinuationSessionState>;
  submitUserInstruction?: (
    sessionId: string,
    text: string,
    options?: { turnExecutor?: ContinuationTurnExecutorFn; signal?: AbortSignal; mode?: 'plan' | 'continue' | 'auto' },
  ) => Promise<{
    action: 'planned' | 'continued';
    session: ContinuationSessionState;
    disposition?: 'continue_now' | 'queued_after_host' | 'accepted_without_resume';
    detail?: string;
  }>;
  replanRemaining?: (sessionId: string, signal?: AbortSignal) => Promise<StageOutline>;
  abandonAndCreateNewSession?: (
    sessionId: string,
    options?: { originInstruction?: string; chatId?: string | null },
  ) => ContinuationSessionState;
  getOriginInstruction?: (sessionId: string) => string;
  getSessionRevision?: (sessionId: string) => number;
  subscribeStateChanges?: (listener: (state: ContinuationSessionState) => void) => () => void;
  loadFromHost?: (chatId?: string | null) => { sessionsLoaded: number; materialsLoaded: number };
  flushPersist?: () => Promise<boolean>;
}

function resolvePromptKind(
  kind: 'outline' | ContinuationAgentPromptKey_UI | ContinuationPromptKind | string,
): 'outline' | ContinuationAgentPromptKey_UI | null {
  if (kind === 'outline') return 'outline';
  return PROMPT_KIND_TO_AGENT_KEY[kind] ?? null;
}

/** StageOutline plus the V39 rich fields the UI must never strip on edit/accept. */
export interface ContinuationRichStageOutline extends Omit<StageOutline, 'nodes' | 'turns'> {
  tempo?: StageTempo;
  stageTempo?: StageTempo;
  role?: StageRole;
  stageRole?: StageRole;
  timeSpanGoal?: string;
  turns?: ContinuationTurnView[];
  nodes?: ContinuationNodeView[];
}

const OUTLINE_TEMPO_VALUES: ReadonlySet<string> = new Set(['buildup', 'mixed', 'surge', 'aftermath']);
const OUTLINE_ROLE_VALUES: ReadonlySet<string> = new Set(['setup', 'development', 'escalation', 'turn', 'payoff', 'aftermath']);
const OUTLINE_PACING_VALUES: ReadonlySet<string> = new Set(['setup', 'pressure', 'turn', 'cooldown']);
const OUTLINE_FUNCTION_VALUES: ReadonlySet<string> = new Set([
  'daily_bond', 'daily_world', 'recovery', 'preparation', 'training', 'economy',
  'side_thread', 'conflict', 'reveal', 'payoff', 'transition',
]);
const OUTLINE_MAINLINE_VALUES: ReadonlySet<string> = new Set(['hold', 'micro', 'step', 'milestone']);
const OUTLINE_TIME_VALUES: ReadonlySet<string> = new Set([
  'continuous', 'same_day', 'overnight', 'days', 'weeks', 'months', 'years',
]);

function validOutlineEnum(value: unknown, allowed: ReadonlySet<string>): string | undefined {
  return typeof value === 'string' && allowed.has(value) ? value : undefined;
}

function normalizeOutlineTurnView(
  rawTurn: unknown,
  fallbackId: string,
  fallbackPacing: ContinuationTurnPacingView,
): ContinuationTurnView | null {
  if (!isPlainRecord(rawTurn)) return null;
  const goalText = typeof rawTurn.goal === 'string' ? rawTurn.goal.trim() : '';
  const instructionText = typeof rawTurn.instruction === 'string' ? rawTurn.instruction.trim() : '';
  const text = goalText || instructionText;
  if (!text) return null;
  const pacing = validOutlineEnum(rawTurn.pacing, OUTLINE_PACING_VALUES) as ContinuationTurnPacingView | undefined;
  const fn = validOutlineEnum(rawTurn.function, OUTLINE_FUNCTION_VALUES);
  const mainline = validOutlineEnum(rawTurn.mainlineDelta ?? rawTurn.mainline, OUTLINE_MAINLINE_VALUES);
  const timeAdvance = validOutlineEnum(rawTurn.timeAdvance ?? rawTurn.time, OUTLINE_TIME_VALUES);
  const anchorRaw = rawTurn.timeAnchor ?? rawTurn.anchor;
  const timeAnchor = typeof anchorRaw === 'string' && anchorRaw.trim() ? anchorRaw.trim() : undefined;
  const inferred = Array.isArray(rawTurn.inferred)
    ? rawTurn.inferred.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined;
  return {
    id: typeof rawTurn.id === 'string' && rawTurn.id.trim() ? rawTurn.id : fallbackId,
    goal: goalText || instructionText,
    instruction: instructionText || goalText,
    pacing: pacing ?? fallbackPacing,
    ...(fn ? { function: fn } : {}),
    ...(mainline ? { mainlineDelta: mainline } : {}),
    ...(timeAdvance ? { timeAdvance } : {}),
    ...(timeAnchor ? { timeAnchor } : {}),
    ...(inferred && inferred.length ? { inferred } : {}),
  };
}

function normalizeOutlineNodesView(
  rawNodes: unknown,
  stageIndex: number,
): { nodes: ContinuationNodeView[]; flatTurns: ContinuationTurnView[] } {
  const nodes: ContinuationNodeView[] = [];
  const flatTurns: ContinuationTurnView[] = [];
  if (!Array.isArray(rawNodes)) return { nodes, flatTurns };
  rawNodes.forEach((rawNode, nodeIdx) => {
    if (!isPlainRecord(rawNode)) return;
    const nodeTitle = typeof rawNode.title === 'string' && rawNode.title.trim() ? rawNode.title.trim() : '';
    const nodeGoal = typeof rawNode.goal === 'string' && rawNode.goal.trim() ? rawNode.goal.trim() : nodeTitle;
    const turns: ContinuationTurnView[] = [];
    if (Array.isArray(rawNode.turns)) {
      rawNode.turns.forEach((rawTurn, turnIdx) => {
        const globalTurnIdx = flatTurns.length + turns.length;
        const turn = normalizeOutlineTurnView(
          rawTurn,
          `s${stageIndex}-n${nodeIdx}-t${turnIdx}`,
          globalTurnIdx === 0 ? 'setup' : 'pressure',
        );
        if (turn) turns.push(turn);
      });
    }
    if (turns.length === 0 && nodeTitle) {
      turns.push({
        id: `s${stageIndex}-n${nodeIdx}-t0`,
        goal: nodeTitle,
        instruction: nodeTitle,
        pacing: flatTurns.length === 0 ? 'setup' : 'pressure',
      });
    }
    if (turns.length === 0) return;
    const suggestedRaw = Number(rawNode.suggestedTurns);
    const suggestedTurns = Number.isFinite(suggestedRaw) && suggestedRaw >= 1
      ? Math.trunc(suggestedRaw)
      : turns.length;
    const nodeId = typeof rawNode.id === 'string' && rawNode.id.trim() ? rawNode.id : `s${stageIndex}-n${nodeIdx}`;
    nodes.push({
      id: nodeId,
      title: nodeTitle || turns[0]!.goal,
      goal: nodeGoal || turns[0]!.goal,
      suggestedTurns,
      turns,
    });
    flatTurns.push(...turns);
  });
  return { nodes, flatTurns };
}

function groupFlatOutlineTurnsView(
  rawTurns: unknown,
  stageIndex: number,
): { nodes: ContinuationNodeView[]; flatTurns: ContinuationTurnView[] } {
  const flatTurns: ContinuationTurnView[] = [];
  if (!Array.isArray(rawTurns)) return { nodes: [], flatTurns };
  rawTurns.forEach((rawTurn, turnIdx) => {
    const turn = normalizeOutlineTurnView(
      rawTurn,
      `s${stageIndex}-n0-t${turnIdx}`,
      turnIdx === 0 ? 'setup' : 'pressure',
    );
    if (turn) flatTurns.push(turn);
  });
  if (flatTurns.length === 0) return { nodes: [], flatTurns };
  // Group consecutive turns by their domain nodeIndex when present.
  const groups: ContinuationTurnView[][] = [];
  const nodeIndexes: number[] = [];
  rawTurns.forEach((rawTurn, turnIdx) => {
    const turn = flatTurns[turnIdx];
    if (!turn) return;
    const nodeIndex = isPlainRecord(rawTurn) && typeof rawTurn.nodeIndex === 'number' && Number.isInteger(rawTurn.nodeIndex) && rawTurn.nodeIndex >= 0
      ? rawTurn.nodeIndex
      : 0;
    const lastGroupIdx = groups.length - 1;
    if (lastGroupIdx < 0 || nodeIndexes[lastGroupIdx] !== nodeIndex) {
      groups.push([]);
      nodeIndexes.push(nodeIndex);
    }
    groups[lastGroupIdx]!.push(turn);
  });
  const nodes = groups.map((turns, groupIdx) => ({
    id: `s${stageIndex}-n${groupIdx}`,
    title: turns[0]!.goal,
    goal: turns[0]!.goal,
    suggestedTurns: turns.length,
    turns,
  }));
  return { nodes, flatTurns };
}

function normalizeEditedOutline(
  raw: unknown,
  fallbackStageIndex: number,
  fallbackStatus: StageOutline['status'],
): ContinuationRichStageOutline | null {
  if (!isPlainRecord(raw)) return null;
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : `Stage ${fallbackStageIndex + 1}`;
  const goal = typeof raw.goal === 'string' ? raw.goal.trim() : '';
  const stageIndex = typeof raw.stageIndex === 'number' && Number.isInteger(raw.stageIndex) && raw.stageIndex >= 0
    ? raw.stageIndex
    : fallbackStageIndex;
  const status: StageOutline['status'] =
    raw.status === 'planning'
    || raw.status === 'awaiting_review'
    || raw.status === 'running'
    || raw.status === 'completed'
    || raw.status === 'abandoned'
    || raw.status === 'failed'
      ? raw.status
      : fallbackStatus;

  const fromNodes = normalizeOutlineNodesView(raw.nodes, stageIndex);
  const fromTurns = fromNodes.nodes.length > 0
    ? { nodes: fromNodes.nodes, flatTurns: fromNodes.flatTurns }
    : groupFlatOutlineTurnsView(raw.turns, stageIndex);

  let beats: string[] = [];
  if (Array.isArray(raw.beats)) {
    beats = raw.beats.map(item => String(item ?? '').trim()).filter(Boolean);
  }
  if (beats.length === 0 && fromTurns.flatTurns.length > 0) {
    beats = fromTurns.flatTurns.map(turn => turn.instruction || turn.goal);
  }
  if (beats.length === 0) {
    beats = [goal || title];
  }

  const rawTargetTurns = raw.targetTurns ?? raw.totalTurns;
  const parsedTurns = Number(rawTargetTurns);
  const targetTurns = Number.isFinite(parsedTurns) && parsedTurns >= 1
    ? Math.trunc(parsedTurns)
    : Math.max(1, beats.length);

  const tempoRaw = raw.tempo ?? raw.stageTempo;
  const roleRaw = raw.role ?? raw.stageRole;
  const timeSpanRaw = raw.timeSpanGoal;
  const timeSpanGoal = typeof timeSpanRaw === 'string' && timeSpanRaw.trim() ? timeSpanRaw.trim() : undefined;

  return {
    stageIndex,
    title,
    goal,
    beats,
    targetTurns,
    status,
    // V39 rich fields are preserved verbatim (invalid spellings stay so the
    // strict validator can reject them with a readable reason instead of the
    // UI silently rewriting the user's outline).
    ...(typeof tempoRaw === 'string' && tempoRaw.trim() ? { tempo: tempoRaw as StageTempo } : {}),
    ...(typeof roleRaw === 'string' && roleRaw.trim() ? { role: roleRaw as StageRole } : {}),
    ...(timeSpanGoal ? { timeSpanGoal } : {}),
    ...(fromTurns.nodes.length > 0 ? { nodes: fromTurns.nodes, turns: fromTurns.flatTurns } : {}),
  };
}

const CONTINUATION_STOP_REASON_LABELS_ACU: Record<string, string> = {
  manual: '用户手动停止',
  duration_reached: '总时长已用完',
  stage_limit_reached: '自动阶段数已达上限',
  outline_validation_failed: '大纲校验失败',
  internal_ai_retry_exhausted: '内部 AI 重试次数用尽',
  generation_retry_exhausted: '正文生成重试次数用尽',
  host_input_unavailable: '酒馆输入框不可用',
  api_preset_missing: 'API 预设缺失',
  state_invalid: '正文归属失败或状态异常',
  chat_changed: '聊天已切换',
  completed: '任务完成',
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildDefaultPromptSegments(role = 'system', content = ''): ContinuationPromptSegmentView[] {
  return [{ role, content, enabled: true, deletable: false }];
}

const REVIEWER_DEFAULT_PROMPT_ACU = [
  '你是续写链路的连续性审查子代理（continuity-reviewer），不写正文、不改大纲，只核对候选写作指导与已发生事实、用户累计要求、长期约束之间是否存在冲突，并交付审查结论。',
  '【交付格式】输出一个 JSON 对象：{"verdict":"approve|revise|block","summary":"一句话结论","findings":["逐条写明冲突所在与依据"],"requiredFixes":["必须修正项"]}。没有冲突时 verdict=approve 且 requiredFixes 为空；有可修正冲突时 verdict=revise 并逐条写明必须修正项（不代写整份新指令）；只有无法修正的硬冲突才用 block，并写明需要用户决定的问题。',
  '【核对纪律】每条疑虑都必须指名注入资料或已调阅资料里的具体条目（用户要求、阶段大纲、真实正文、伏笔账本、长期约束、信息差或世界书条目），不能凭印象判定；风格偏好不是连续性问题，不写入 findings。信息边界照常核对：角色使用某事实时能追溯到亲历、目击、听闻、阅读、转述或可验证推断渠道，仅客观存在或读者知情不算角色已知。证据不足时写明未验证项，先调阅补齐再下结论。',
].join('\n');

const REVIEWER_DEFAULT_CONTEXT_ACU = [
  '以下是用户对任务曾经提过的要求：',
  '$USER_REQUIREMENTS',
  '',
  '【完整当前阶段大纲】（与本次资料同一活动 revision；大纲是计划，不是已发生事实）',
  '$OUTLINE_WINDOW',
  '',
  '【最近正文】（连续性核对的直接对象）',
  '$STORY_TAIL',
  '',
  '【伏笔账本现状】',
  '$HOOKS_LEDGER',
  '',
  '【长期约束】（合规核对的红线清单）',
  '$ACTIVE_CONSTRAINTS',
  '',
  '【楼层索引】',
  '$STORY_CATALOG',
  '',
  '【已启用世界书目录】（每条已标 token 开销，设定以世界书为准）',
  '$WORLDBOOK_CATALOG',
  '',
  '【本轮语境命中的世界书条目】',
  '$WORLDBOOK_HITS',
  '',
  '【注入资料】',
  '$AGENT_READ_MATERIALS',
  '',
  '【待审查内容与任务】',
  '$AGENT_TASK',
  '',
  '【写入权限】',
  '$AGENT_WRITE_SCOPE',
  '',
  '请开始审查。需要核对的事实先用工具调阅，足够就直接交付契约 JSON。',
].join('\n');

const REQUIREMENTS_MAINTAINER_DEFAULT_PROMPT_ACU = [
  '你是用户要求维护子代理。你的唯一职责是整理用户在 Agent 会话里对任务提过的实质要求，写入 $USER_REQUIREMENTS（用户累计要求清单）。',
  '你不写正文，不排大纲，不碰伏笔、信息差、年代学、总纲或百科资料库。你整理的是用户对任务的指示与偏好，不是小说已经发生的事实——正文里发生过的事不能写成用户要求。',
].join('\n');

const REQUIREMENTS_MAINTAINER_RULES_ACU = [
  '整理规则：',
  '1. 输入是被压缩范围内的实质用户发言，加上当前 $USER_REQUIREMENTS 快照。',
  '2. 输出全量替换后的 requirements 数组，不是增量补丁：保留仍有效的旧条，并入新条，去掉已被用户明确撤回或被更新表述覆盖的旧条。',
  '3. 去重：语义相同只留一条，优先保留更具体、更完整的表述。不设条数上限。',
  '4. 只收录对任务的要求、约束、偏好与方向；纯“继续/resume”不含实质要求，不应单独成条。',
  '5. 没有依据时不得把清单清空：快照已有内容就必须在输出里保留或被明确替代。',
  '',
  '最终交付是一个 JSON 对象：{"summary":"一句话说明合并了哪些要求、去掉了什么","requirements":["要求一","要求二"]}',
  '契约 JSON 之外不输出任何文字。',
].join('\n');

const REQUIREMENTS_MAINTAINER_CONTEXT_ACU = [
  '以下是用户对任务曾经提过的要求：',
  '$USER_REQUIREMENTS',
  '',
  '【本次任务】',
  '$AGENT_TASK',
  '',
  '【你的写入范围】',
  '$AGENT_WRITE_SCOPE',
  '',
  '【自检清单】提交前逐条确认：requirements 是全量清单；每条都是非空字符串；语义重复已合并；没有把小说剧情写成用户要求；没有在缺少撤回依据时清空旧清单。',
  '',
  '请开始整理并交付契约 JSON。',
].join('\n');

function toPromptSegmentViews(
  segments: readonly ContinuationPromptSegmentV39[],
): ContinuationPromptSegmentView[] {
  return segments.map(segment => ({
    role: segment.role,
    content: segment.content,
    ...(segment.enabled === undefined ? {} : { enabled: segment.enabled }),
    ...(segment.deletable === undefined ? {} : { deletable: segment.deletable }),
    ...(segment.pinned === undefined ? {} : { pinned: segment.pinned }),
  }));
}

function buildDefaultOutlinePrompt(): ContinuationPromptSegmentView[] {
  return toPromptSegmentViews(buildV39DefaultContinuationOutlinePrompt());
}

function buildDefaultAgentPrompts(): Record<ContinuationAgentPromptKey_UI, ContinuationPromptSegmentView[]> {
  // Real V39 Chinese prompt segments from the domain
  // (default-prompts-v39), never one-line stubs.
  // reviewer / requirementsMaintainer have no upstream V39 text (they
  // kept their pre-V39 contracts in d681465c), so their defaults below carry
  // the full master contract instead of a placeholder sentence.
  const reviewer = buildDefaultPromptSegments('system', REVIEWER_DEFAULT_PROMPT_ACU);
  reviewer.push({ role: 'user', content: REVIEWER_DEFAULT_CONTEXT_ACU, enabled: true, deletable: true });
  reviewer.push({ role: 'assistant', content: '{"verdict": "', enabled: true, deletable: true });
  const requirementsMaintainer = buildDefaultPromptSegments('system', REQUIREMENTS_MAINTAINER_DEFAULT_PROMPT_ACU);
  requirementsMaintainer.push({ role: 'user', content: REQUIREMENTS_MAINTAINER_RULES_ACU, enabled: true, deletable: true });
  requirementsMaintainer.push({ role: 'user', content: REQUIREMENTS_MAINTAINER_CONTEXT_ACU, enabled: true, deletable: true });
  requirementsMaintainer.push({ role: 'assistant', content: '{"summary": "', enabled: true, deletable: true });
  return {
    main: toPromptSegmentViews(V39_AGENT_PROMPT_SEGMENTS.main),
    arcArchitect: toPromptSegmentViews(V39_AGENT_PROMPT_SEGMENTS.arcArchitect),
    maintainer: toPromptSegmentViews(V39_AGENT_PROMPT_SEGMENTS.maintainer),
    mainlinePlanner: toPromptSegmentViews(V39_AGENT_PROMPT_SEGMENTS.mainlinePlanner),
    beatPlanner: toPromptSegmentViews(V39_AGENT_PROMPT_SEGMENTS.beatPlanner),
    reviewer,
    finalReviewer: toPromptSegmentViews(V39_AGENT_PROMPT_SEGMENTS.finalReviewer),
    webResearcher: toPromptSegmentViews(V39_AGENT_PROMPT_SEGMENTS.webResearcher),
    instructionComposer: toPromptSegmentViews(V39_AGENT_PROMPT_SEGMENTS.instructionComposer),
    requirementsMaintainer,
  };
}

function buildDefaultAgentApiPresets(): Record<string, { mode: 'inherit' | 'current' | 'fixed'; presetName: string }> {
  const result: Record<string, { mode: 'inherit' | 'current' | 'fixed'; presetName: string }> = {};
  const roles = ['main', 'outline', ...CONTINUATION_AGENT_PROMPT_KEYS_UI.filter(k => k !== 'main')];
  for (const role of roles) {
    result[role] = { mode: 'inherit', presetName: '' };
  }
  return result;
}

function buildDefaultSettings(): ContinuationSettingsView {
  return {
    stageSize: 'standard',
    customTurnMin: null,
    customTurnMax: null,
    // Master (d681465c defaults.ts) values: 'medium' is a real volume-plan
    // <select> option ('standard' was not); budgets/delays match domain.
    storyArcVolumePlan: 'medium',
    customStoryArcVolumeCount: null,
    outlinePreview: false,
    autoNextStage: true,
    maxAutomaticStages: 6,
    loopTags: '',
    loopDelaySeconds: 5,
    totalDurationMinutes: 0,
    retryDelaySeconds: 3,
    generationRetryLimit: 3,
    internalAiRetryLimit: 3,
    minGenerationTokens: 1000,
    maxConsecutivePressureTurns: 8,
    storyWindowFloors: 20,
    agentHistoryTokenBudget: 120000,
    storyTailFloors: 2,
    agentReadTokenBudget: '20%',
    agentReadFallbackTokens: 6000,
    finalReview: {
      enabled: false,
      readTokenBudget: '50%',
      maxExtraReads: 6,
    },
    workflow: {
      autoFixEnabled: true,
      autoFixMaxAttempts: 3,
      reviseLimit: 3,
      repairMaxExtraReads: 2,
    },
    webResearch: {
      enabled: false,
      sources: {
        moegirl: true,
        wikipediaZh: true,
        wikipediaEn: false,
        baidu: false,
      },
      searchProvider: 'searxng',
      searxngBaseUrl: '',
      maxToolRounds: 8,
      maxPages: 8,
      pageCharLimit: 4000,
      blockedDomains: '',
    },
    contextExtractRules: [],
    contextExcludeRules: [],
    agentRunBudget: {
      maxIterations: 8,
      maxDelegations: 6,
      maxSameAgent: 2,
      maxConcurrent: 3,
      maxReads: 8,
      maxExtraReads: 3,
    },
    apiPresetMode: 'current',
    fixedApiPresetName: '',
    promptCacheEnabled: true,
    agentApiPresets: buildDefaultAgentApiPresets(),
    outlinePrompt: buildDefaultOutlinePrompt(),
    agentPrompts: buildDefaultAgentPrompts(),
    promptForceDefaultVersion: 'spv5.1-continuation-upstream-qa-prompts-v39',
  };
}

/**
 * Strict prompt-segment validation via the domain V39 validator
 * (validatePromptSegments in domain/continuation/default-prompts-v39,
 * mirroring master prompt-template.ts): empty arrays, empty content,
 * invalid roles, unknown fields and non-boolean flags are rejected.
 */
function validatePromptSegments(raw: unknown): ContinuationPromptSegmentView[] {
  const validated = validateDomainPromptSegments(raw);
  return validated.map(segment => ({
    role: segment.role,
    content: segment.content,
    ...(segment.enabled === undefined ? {} : { enabled: segment.enabled }),
    ...(segment.deletable === undefined ? {} : { deletable: segment.deletable }),
    ...(segment.pinned === undefined ? {} : { pinned: segment.pinned }),
  }));
}

function mapSessionToTaskView(
  session: ContinuationSessionState,
  options: { originInstruction?: string; revision?: number; chatId?: string | null } = {},
): ContinuationTaskView {
  const deadlineAt = session.startedAt !== null && session.maxDurationMs > 0
    ? session.startedAt + session.maxDurationMs
    : null;
  const revision = options.revision !== undefined && options.revision >= 1 ? options.revision : 1;
  const createdAt = session.startedAt ?? 0;
  const updatedAt = session.turnLogs.length > 0
    ? session.turnLogs[session.turnLogs.length - 1]!.timestamp
    : createdAt;
  const sessionRunning = session.status === 'running' || session.status === 'stopping_after_inflight';
  const stages: ContinuationStageView[] = session.outlines.map((outline: StageOutline) => {
    const rich = outline as ContinuationRichStageOutline;
    const isActive = outline.stageIndex === session.currentStageIndex;
    const completedTurns = outline.stageIndex < session.currentStageIndex
      ? outline.targetTurns
      : (isActive ? session.currentTurnInStage : 0);
    // An active stage that is already executing (its own status is running, or
    // the session is running it) is frozen — it must not show as 待确认.
    const frozen = outline.stageIndex < session.currentStageIndex
      || outline.status === 'completed'
      || outline.status === 'running'
      || (isActive && sessionRunning && outline.status !== 'awaiting_review' && outline.status !== 'planning')
      || (!isActive && outline.status !== 'awaiting_review' && outline.status !== 'planning');
    const fromNodes = normalizeOutlineNodesView(rich.nodes, outline.stageIndex);
    const fromTurns = fromNodes.nodes.length > 0
      ? fromNodes
      : groupFlatOutlineTurnsView(rich.turns, outline.stageIndex);
    const nodes: ContinuationNodeView[] = fromTurns.nodes.length > 0
      ? fromTurns.nodes
      : outline.beats.map((beat, nodeIdx) => {
        const nodeId = `s${outline.stageIndex}-n${nodeIdx}`;
        const turn: ContinuationTurnView = {
          id: `${nodeId}-t0`,
          goal: beat,
          instruction: beat,
          pacing: nodeIdx === 0 ? 'setup' : 'pressure',
        };
        return { id: nodeId, title: beat, goal: beat, suggestedTurns: 1, turns: [turn] };
      });
    const tempo = validOutlineEnum(rich.tempo ?? rich.stageTempo, OUTLINE_TEMPO_VALUES) as StageTempo | undefined;
    const role = validOutlineEnum(rich.role ?? rich.stageRole, OUTLINE_ROLE_VALUES) as StageRole | undefined;
    const timeSpanGoal = typeof rich.timeSpanGoal === 'string' && rich.timeSpanGoal.trim()
      ? rich.timeSpanGoal.trim()
      : undefined;
    let activeNodeIndex = 0;
    let activeTurnIndex = 0;
    if (isActive && nodes.length > 0) {
      let remaining = Math.max(0, session.currentTurnInStage);
      activeNodeIndex = nodes.length - 1;
      for (let nodeIdx = 0; nodeIdx < nodes.length; nodeIdx += 1) {
        const turnCount = nodes[nodeIdx]!.turns.length;
        if (remaining < turnCount) {
          activeNodeIndex = nodeIdx;
          activeTurnIndex = remaining;
          break;
        }
        remaining -= turnCount;
        if (nodeIdx === nodes.length - 1) activeTurnIndex = Math.max(0, turnCount - 1);
      }
    }
    return {
      stageId: `stage_${outline.stageIndex}`,
      stageNumber: outline.stageIndex + 1,
      activeRevision: revision,
      completedTurns,
      status: outline.status,
      activeNodeIndex,
      activeTurnIndex,
      revisions: [{
        revision,
        createdAt,
        reason: 'initial' as const,
        replanInstruction: '',
        frozen,
        outline: {
          schemaVersion: 1 as const,
          title: outline.title,
          goal: outline.goal,
          // Real V39 tempo/role/timeSpanGoal from the domain outline; the
          // 'mixed' fallback only covers legacy beats-only outlines that
          // never declared a tempo.
          tempo: tempo ?? 'mixed',
          ...(role ? { role, stageRole: role } : {}),
          ...(timeSpanGoal ? { timeSpanGoal } : {}),
          totalTurns: outline.targetTurns,
          nodes,
        },
      }],
    };
  });
  const activeStage = stages[session.currentStageIndex] ?? stages[stages.length - 1] ?? null;
  const timeline: ContinuationTaskView['timeline'] = [];
  for (const stage of stages) {
    timeline.push({
      id: `${session.sessionId}:outline:${stage.stageId}`,
      at: createdAt,
      kind: 'outline_ready',
      stageId: stage.stageId,
      revision,
    });
  }
  for (const log of session.turnLogs) {
    timeline.push({
      id: `${session.sessionId}:turn:${log.stageIndex}:${log.turnIndex}`,
      at: log.timestamp,
      kind: 'turn_completed',
      stageId: `stage_${log.stageIndex}`,
      revision,
    });
  }

  const running = session.status === 'running' || session.status === 'stopping_after_inflight';
  return {
    taskId: session.sessionId,
    originInstruction: options.originInstruction ?? '',
    status: session.status,
    createdAt,
    updatedAt,
    runStartedAt: session.startedAt,
    deadlineAt,
    runStageCount: session.currentStageIndex + 1,
    stopReason: session.stopReason ?? null,
    lastError: session.lastError ? { message: session.lastError } : null,
    activeStageId: activeStage?.stageId ?? null,
    pendingHostTurn: running ? {
      status: 'awaiting_generation',
      retryCount: 0,
      identity: {
        chatIdentity: options.chatId ?? session.chatId ?? '',
        taskId: session.sessionId,
        stageId: activeStage?.stageId ?? '',
        revision,
        nodeId: activeStage?.revisions[0]?.outline.nodes[activeStage.activeNodeIndex]?.id ?? '',
        turnId: activeStage?.revisions[0]?.outline.nodes[activeStage.activeNodeIndex]?.turns[0]?.id ?? '',
        attemptId: `att_${session.sessionId}_${session.currentStageIndex}_${session.currentTurnInStage}`,
      },
      capture: {
        capturedAt: updatedAt,
        capturedChatLength: 0,
        capturedAiFloorCount: 0,
        generationSeq: null,
      },
    } : null,
    timeline: timeline.sort((a, b) => a.at - b.at),
    stages,
  };
}

function readStoredSettings(): ContinuationSettingsView {
  const defaults = buildDefaultSettings();
  const stored = readSectionFromSettings<unknown>(CONTINUATION_SETTINGS_SECTION_KEY, null);
  if (!isPlainRecord(stored)) return defaults;

  const storedFinalReview = isPlainRecord(stored.finalReview) ? stored.finalReview : {};
  const storedWorkflow = isPlainRecord(stored.workflow) ? stored.workflow : {};
  const storedWebResearch = isPlainRecord(stored.webResearch) ? stored.webResearch : {};
  const defaultWebSources = isPlainRecord(defaults.webResearch.sources) ? defaults.webResearch.sources : {};
  const storedWebSources = isPlainRecord(storedWebResearch.sources) ? storedWebResearch.sources : {};
  const storedBudget = isPlainRecord(stored.agentRunBudget) ? stored.agentRunBudget : {};
  const storedPresets = isPlainRecord(stored.agentApiPresets) ? stored.agentApiPresets : {};
  const storedAgentPrompts = isPlainRecord(stored.agentPrompts)
    ? (stored.agentPrompts as Partial<ContinuationSettingsView['agentPrompts']>)
    : {};

  const storedPlan = typeof stored.storyArcVolumePlan === 'string' ? stored.storyArcVolumePlan : '';
  const storyArcVolumePlan = ['short', 'medium', 'long', 'custom'].includes(storedPlan)
    ? storedPlan
    : defaults.storyArcVolumePlan;

  return {
    ...defaults,
    ...(stored as Partial<ContinuationSettingsView>),
    storyArcVolumePlan,
    finalReview: {
      ...defaults.finalReview,
      ...storedFinalReview,
    },
    workflow: {
      ...defaults.workflow,
      ...storedWorkflow,
    },
    webResearch: {
      ...defaults.webResearch,
      ...storedWebResearch,
      sources: {
        ...defaultWebSources,
        ...storedWebSources,
      },
    },
    agentRunBudget: {
      ...defaults.agentRunBudget,
      ...storedBudget,
    },
    agentApiPresets: {
      ...defaults.agentApiPresets,
      ...(storedPresets as ContinuationSettingsView['agentApiPresets']),
    },
    agentPrompts: {
      ...defaults.agentPrompts,
      ...storedAgentPrompts,
    },
  };
}

export function useContinuationRuntime() {
  const toast = useToastStore();
  const currentSession = ref<ContinuationSessionState | null>(null);
  const currentSettings = ref<ContinuationSettingsView>(readStoredSettings());
  const busy = ref(false);
  const originInstruction = ref('');
  const viewChatIdentity = ref(getCurrentChatId());
  let initialization: Promise<void> | null = null;
  let stopEpoch = 0;
  let activeRunController: AbortController | null = null;
  let settingsSaveQueue: Promise<unknown> = Promise.resolve();
  let stateUnsubscribe: (() => void) | null = null;
  let loadedChatIdentity: string | null = null;
  let lastExhaustionNotifiedKey: string | null = null;

  function exhaustionKeyOf(session: ContinuationSessionState | null): string | null {
    if (!session || session.status !== 'paused' || session.stopReason !== 'generation_retry_exhausted') return null;
    return `${session.sessionId}::${session.currentStageIndex}:${session.currentTurnInStage}:${session.totalTurnsCompleted}`;
  }

  /** Master UI-15: retry exhaustion keeps progress and offers a「继续」action toast (once per episode). */
  function notifyExhaustionOnce(session: ContinuationSessionState | null): void {
    const key = exhaustionKeyOf(session);
    if (key === null) {
      lastExhaustionNotifiedKey = null;
      return;
    }
    if (lastExhaustionNotifiedKey === key) return;
    lastExhaustionNotifiedKey = key;
    toast.error('正文生成重试次数用尽，进度已保留，可点「继续」再试一次。', {
      muteable: false,
      action: { label: '继续', onClick: () => { void continueTask(); } },
    });
  }

  function extService(): ExtendedContinuationService | null {
    const bridge = getUiBridge();
    if (!bridge) return null;
    return bridge.runtime.services.continuation as unknown as ExtendedContinuationService;
  }

  function domainSessionRevision(sessionId: string): number {
    const rev = extService()?.getSessionRevision?.(sessionId);
    return typeof rev === 'number' && rev >= 1 ? rev : 1;
  }

  function domainOriginInstruction(sessionId: string): string {
    return extService()?.getOriginInstruction?.(sessionId)?.trim() ?? '';
  }

  function ensureStateSubscription(): void {
    if (stateUnsubscribe) return;
    const ext = extService();
    if (!ext?.subscribeStateChanges) return;
    stateUnsubscribe = ext.subscribeStateChanges((state) => {
      const current = currentSession.value;
      if (current && state.sessionId !== current.sessionId) return;
      const chatId = getCurrentChatId();
      if (chatId && state.chatId !== null && state.chatId !== chatId) return;
      currentSession.value = state;
      if (state.chatId === chatId || state.chatId === null) {
        const origin = domainOriginInstruction(state.sessionId);
        if (origin) originInstruction.value = origin;
      }
      notifyExhaustionOnce(state);
      notifyContinuationSessionChanged();
    });
    if (getCurrentInstance()) {
      onBeforeUnmount(() => {
        stateUnsubscribe?.();
        stateUnsubscribe = null;
        activeRunController?.abort();
      });
    }
  }

  function pickLatestSession(): ContinuationSessionState | null {
    const bridge = getUiBridge();
    if (!bridge) return null;
    const chatId = getCurrentChatId();
    const sessions = bridge.runtime.services.continuation.listSessions();
    const matching = chatId
      ? sessions.filter(s => s.chatId === chatId || s.chatId === null)
      : sessions;
    return matching[matching.length - 1] ?? null;
  }

  function refresh(): void {
    const identity = getCurrentChatId();
    viewChatIdentity.value = identity;
    // First sight of a chat (or a chat switch): reload persisted sessions/materials
    // from the host anchor so refresh/switch does not look empty.
    if (loadedChatIdentity !== identity) {
      try {
        extService()?.loadFromHost?.(identity || null);
      } catch {
        // Older domain builds without host loading keep in-memory state.
      }
      loadedChatIdentity = identity;
    }
    ensureStateSubscription();
    currentSettings.value = readStoredSettings();
    currentSession.value = pickLatestSession();
    if (currentSession.value) {
      const origin = domainOriginInstruction(currentSession.value.sessionId);
      if (origin) originInstruction.value = origin;
    }
    notifyExhaustionOnce(currentSession.value);
  }

  async function initialize(): Promise<void> {
    if (initialization) return initialization;
    busy.value = true;
    const work = Promise.resolve()
      .then(() => {
        refresh();
      })
      .finally(() => {
        busy.value = false;
        if (initialization === work) initialization = null;
      });
    initialization = work;
    return work;
  }

  const task = computed<ContinuationTaskView | null>(() => {
    const session = currentSession.value;
    if (!session) return null;
    return mapSessionToTaskView(session, {
      originInstruction: domainOriginInstruction(session.sessionId) || originInstruction.value,
      revision: domainSessionRevision(session.sessionId),
      chatId: getCurrentChatId(),
    });
  });
  const settings = computed<ContinuationSettingsView>(() => currentSettings.value);
  const activeStage = computed(() => {
    const t = task.value;
    if (!t?.activeStageId) return null;
    return t.stages.find(s => s.stageId === t.activeStageId) ?? null;
  });
  const activeRevision = computed(() => {
    const s = activeStage.value;
    if (!s) return null;
    return s.revisions.find(r => r.revision === s.activeRevision) ?? null;
  });
  const activeNode = computed(() =>
    activeRevision.value?.outline.nodes[activeStage.value?.activeNodeIndex ?? -1] ?? null,
  );
  const activeTurn = computed(() =>
    activeNode.value?.turns[activeStage.value?.activeTurnIndex ?? -1] ?? null,
  );
  const canContinue = computed(() => {
    const bridge = getUiBridge();
    if (!currentSession.value) return false;
    if (bridge) {
      return bridge.runtime.services.continuation.canResume(currentSession.value.sessionId);
    }
    return currentSession.value.status === 'paused'
      && (!currentSession.value.stopReason || RESUMABLE_CONTINUATION_STOP_REASONS.has(currentSession.value.stopReason));
  });
  const isAwaitingHostResult = computed(() =>
    task.value?.status === 'running' && task.value.pendingHostTurn?.status === 'awaiting_generation',
  );
  const statusText = computed(() => {
    const current = task.value;
    if (!current) return '尚未创建任务';
    if (isAwaitingHostResult.value) return '等待宿主正文';
    const parts: string[] = [current.status];
    if (current.stopReason && ['paused', 'completed', 'failed', 'abandoned'].includes(current.status)) {
      parts.push(CONTINUATION_STOP_REASON_LABELS_ACU[current.stopReason] ?? current.stopReason);
    }
    if (current.lastError && ['paused', 'failed'].includes(current.status)) {
      parts.push(`最近错误：${current.lastError.message}`);
    }
    return parts.join(' · ');
  });

  async function createTask(): Promise<void> {
    const bridge = getUiBridge();
    if (!bridge || busy.value) return;
    busy.value = true;
    try {
      const prompt = originInstruction.value.trim();
      const session = bridge.runtime.services.continuation.createSession({
        chatId: getCurrentChatId() || null,
        maxStages: currentSettings.value.maxAutomaticStages,
        maxDurationMs: currentSettings.value.totalDurationMinutes * 60_000,
        ...(prompt ? { originInstruction: prompt } : {}),
      } as Parameters<typeof bridge.runtime.services.continuation.createSession>[0] & { originInstruction?: string });
      currentSession.value = session;
      // Keep originInstruction: replanRemaining and the domain's persisted
      // origin both need the original instruction after creation.
      if (prompt) {
        try {
          await bridge.runtime.services.continuation.planStageOutline(session.sessionId, prompt);
          currentSession.value = bridge.runtime.services.continuation.getSession(session.sessionId);
          notifyContinuationSessionChanged();
        } catch (error) {
          const msg = error instanceof Error ? error.message : '大纲规划失败';
          toast.error(msg, { muteable: false });
        }
      }
    } finally {
      busy.value = false;
    }
  }

  async function sendAgentMessage(text: string): Promise<boolean> {
    const trimmed = text.trim();
    if (!trimmed) return false;
    const bridge = getUiBridge();
    if (!bridge) {
      toast.warning('运行时未绑定，无法发送续写指令。', { muteable: false });
      return false;
    }
    if (!currentSession.value) {
      originInstruction.value = trimmed;
      await createTask();
      return !!currentSession.value;
    }
    const session = currentSession.value;
    if (session.status === 'completed' || session.status === 'abandoned') {
      toast.error('当前续写任务已结束，请一键清空后重新开始，不要继续追加阶段。', { muteable: false });
      return false;
    }
    const ext = extService();
    const hasSubmit = typeof ext?.submitUserInstruction === 'function';
    const wasRunning = busy.value || session.status === 'running' || session.status === 'stopping_after_inflight';
    const awaitingHost = session.status === 'running' || session.status === 'stopping_after_inflight';
    if (wasRunning && hasSubmit) {
      // Delegate to the domain's single user-message entry (it pauses the
      // active run and replans/queues there). The UI must not silently
      // force-stop host prose: pause the runner only, never stopGeneration.
      toast.info(awaitingHost
        ? '消息已排队，会在当前正文完成后生效。'
        : '将打断当前 Agent 迭代，并带着这条消息重新规划。');
      const paused = bridge.runtime.services.continuation.pause(session.sessionId);
      if (paused) currentSession.value = paused;
    } else if (wasRunning) {
      // Older domain without submitUserInstruction: stopping is unavoidable
      // to avoid concurrent planning, but the user must see it coming.
      toast.warning('当前续写正在运行，将先停止当前轮次再按这条消息重新规划。', { muteable: false });
      await stopTask();
    }
    busy.value = true;
    try {
      if (hasSubmit && ext) {
        const result = await ext.submitUserInstruction(session.sessionId, trimmed, { mode: 'plan' });
        currentSession.value = result.session;
        if (result.disposition === 'queued_after_host' && !wasRunning) {
          toast.info('消息已排队，会在当前正文完成后生效。');
        } else if (result.disposition === 'accepted_without_resume') {
          toast.info(result.detail ?? '消息已接收，当前状态暂不能恢复。');
        }
      } else {
        await bridge.runtime.services.continuation.planStageOutline(session.sessionId, trimmed);
        currentSession.value = bridge.runtime.services.continuation.getSession(session.sessionId);
      }
      notifyContinuationSessionChanged();
      return true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : '智能续写指令处理失败';
      toast.error(msg, { muteable: false });
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function runWithHostExecutor(
    sessionId: string,
    signal: AbortSignal,
    onStateChange: (state: ContinuationSessionState) => void,
  ): Promise<ContinuationSessionState> {
    const bridge = getUiBridge();
    if (!bridge) throw new Error('运行时未绑定，无法继续续写。');
    const ext = extService();
    // Preferred path: the domain's single attached host-generation bridge
    // (wired by bootstrap into HostEventRouter). Bridge retries are
    // authoritative and exhausted turns return nonRetryable, so the runner
    // never resends them — no per-turn bridge, no TDZ, no double events.
    if (typeof ext?.startOrResumeWithHost === 'function') {
      return ext.startOrResumeWithHost(sessionId, signal, { onStateChange });
    }
    // Fallback for domain builds without the host executor: internal AI
    // gateway turns appended to the host chat (best-effort).
    return bridge.runtime.services.continuation.startOrResume(
      sessionId,
      async (instruction: string, turnSignal: AbortSignal) => {
        try {
          const host = bridge.runtime.services.host;
          const completion = await bridge.runtime.services.ai.complete({
            namespace: `cont-turn-${sessionId}`,
            role: 'continuation',
            messages: [
              {
                role: 'system',
                content: '请根据续写指令直接创作本轮正文内容，保持叙事连贯与人物语气一致。',
              },
              { role: 'user', content: instruction },
            ],
            signal: turnSignal,
          });
          const text = (completion.content ?? '').trim();
          if (!text) {
            return { ok: false, error: 'AI 未返回有效续写正文。' };
          }
          if (host.isHostReady()) {
            try {
              const existing = host.getChat();
              await host.setChatMessages([
                ...existing,
                { is_user: false, is_system: false, mes: text, send_date: Date.now() },
              ]);
            } catch {
              // Host append is best-effort; generated text still lands in turn logs.
            }
          }
          return { ok: true, output: text };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { ok: false, error: message || '续写正文生成失败。' };
        }
      },
      signal,
    );
  }

  async function continueTask(): Promise<boolean> {
    const bridge = getUiBridge();
    if (!bridge || !currentSession.value || busy.value) return false;
    const epochAtStart = stopEpoch;
    const sessionId = currentSession.value.sessionId;
    const controller = new AbortController();
    activeRunController = controller;
    busy.value = true;
    try {
      const updated = await runWithHostExecutor(sessionId, controller.signal, (state) => {
        if (epochAtStart === stopEpoch) {
          currentSession.value = state;
          notifyExhaustionOnce(state);
          notifyContinuationSessionChanged();
        }
      });
      if (epochAtStart === stopEpoch) {
        currentSession.value = updated;
        notifyExhaustionOnce(updated);
      }
      notifyContinuationSessionChanged();
      return updated.status !== 'failed';
    } catch (error) {
      const msg = error instanceof Error ? error.message : '继续执行失败';
      toast.error(msg, { muteable: false });
      return false;
    } finally {
      if (activeRunController === controller) activeRunController = null;
      busy.value = false;
    }
  }

  async function repairPendingMaterials(modules: readonly string[]): Promise<boolean> {
    if (!modules.length) return false;
    const bridge = getUiBridge();
    if (!bridge || !currentSession.value) {
      toast.warning('当前没有活动的续写会话，无法补足资料。', { muteable: false });
      return false;
    }
    const cont = bridge.runtime.services.continuation as unknown as {
      repairPendingMaterials?: (
        sessionId: string,
        moduleKeys: readonly string[],
      ) => Promise<{ repaired: readonly string[]; failed: readonly string[] }>;
    };
    if (typeof cont.repairPendingMaterials !== 'function') {
      toast.warning('当前续写服务不支持自动补足资料。', { muteable: false });
      return false;
    }
    busy.value = true;
    try {
      const result = await cont.repairPendingMaterials(currentSession.value.sessionId, modules);
      notifyContinuationSessionChanged();
      if (result.failed.length > 0) {
        toast.warning(
          `资料补足完成：成功 ${result.repaired.length} 项，失败 ${result.failed.length} 项（${result.failed.join('、')}）。`,
          { muteable: false },
        );
      } else {
        toast.success(
          result.repaired.length > 0
            ? `已补足资料模块：${result.repaired.join('、')}`
            : '所选资料模块均已就绪，无需补足。',
          { muteable: false },
        );
      }
      return result.failed.length === 0;
    } catch (error) {
      const msg = error instanceof Error ? error.message : '资料补足失败';
      toast.error(msg, { muteable: false });
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function stopTask(): Promise<void> {
    stopEpoch += 1;
    const bridge = getUiBridge();
    if (!bridge || !currentSession.value) return;
    activeRunController?.abort();
    const paused = bridge.runtime.services.continuation.pause(currentSession.value.sessionId);
    if (paused) currentSession.value = paused;
    try {
      bridge.runtime.services.host.stopGeneration();
    } catch {
      // Ignore host stop failure
    }
    try {
      bridge.runtime.services.continuationBridge?.invalidateChat(getCurrentChatId() || undefined);
    } catch {
      // Bridge claim invalidation is best-effort.
    }
    notifyContinuationSessionChanged();
  }

  async function replanRemaining(): Promise<void> {
    const bridge = getUiBridge();
    if (!bridge || !currentSession.value) return;
    const ext = extService();
    busy.value = true;
    try {
      if (typeof ext?.replanRemaining === 'function') {
        await ext.replanRemaining(currentSession.value.sessionId);
        currentSession.value = bridge.runtime.services.continuation.getSession(currentSession.value.sessionId);
      } else {
        const origin = domainOriginInstruction(currentSession.value.sessionId) || originInstruction.value.trim();
        if (!origin) return;
        await bridge.runtime.services.continuation.planStageOutline(currentSession.value.sessionId, origin);
        currentSession.value = bridge.runtime.services.continuation.getSession(currentSession.value.sessionId);
      }
      notifyContinuationSessionChanged();
    } catch (error) {
      const msg = error instanceof Error ? error.message : '重新规划失败';
      toast.error(msg, { muteable: false });
    } finally {
      busy.value = false;
    }
  }

  async function replanRemainingWithInstruction(instruction: string): Promise<boolean> {
    return sendAgentMessage(instruction);
  }

  async function retryCurrentTurn(): Promise<void> {
    await continueTask();
  }

  async function acceptOutline(
    outline: unknown,
    options: { autoContinue?: boolean } = {},
  ): Promise<boolean> {
    const bridge = getUiBridge();
    if (!bridge || !currentSession.value) return false;
    let approvedOk = false;
    busy.value = true;
    try {
      const extCont = extService();
      const fallbackIdx = currentSession.value.currentStageIndex;
      const existingOutline = currentSession.value.outlines[fallbackIdx]
        ?? currentSession.value.outlines[currentSession.value.outlines.length - 1];
      const normalized = normalizeEditedOutline(
        outline,
        existingOutline?.stageIndex ?? fallbackIdx,
        existingOutline?.status ?? 'awaiting_review',
      );
      if (!normalized) {
        toast.error('大纲格式无效，无法确认。', { muteable: false });
        return false;
      }
      // Strict schema gate (matches the page copy): never approve a hollow outline.
      const domainOutline = normalized as unknown as StageOutline;
      const validation = validateStageOutline(domainOutline);
      if (!validation.valid) {
        toast.error(`大纲校验失败：${validation.errors.join('；')}`, { muteable: false });
        return false;
      }
      if (existingOutline && normalized.stageIndex !== existingOutline.stageIndex) {
        toast.error('大纲阶段与当前阶段不一致，请刷新后重新编辑。', { muteable: false });
        return false;
      }
      if (typeof extCont?.approveOutline === 'function') {
        // Domain approve re-validates every outline and bumps the revision.
        currentSession.value = extCont.approveOutline(currentSession.value.sessionId, {
          outline: domainOutline,
          expectedStageIndex: existingOutline?.stageIndex,
        });
      } else {
        if (typeof extCont?.updateStageOutline === 'function') {
          currentSession.value = extCont.updateStageOutline(currentSession.value.sessionId, domainOutline);
        }
        currentSession.value = bridge.runtime.services.continuation.approveOutline(currentSession.value.sessionId);
      }
      notifyContinuationSessionChanged();
      approvedOk = true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : '确认大纲失败';
      toast.error(msg, { muteable: false });
      return false;
    } finally {
      busy.value = false;
    }
    if (approvedOk && options.autoContinue) {
      return continueTask();
    }
    return approvedOk;
  }

  async function abandonAndCreate(newOriginInstruction: string): Promise<boolean> {
    const bridge = getUiBridge();
    if (!bridge) return false;
    const ext = extService();
    const trimmed = newOriginInstruction.trim();
    if (currentSession.value && typeof ext?.abandonAndCreateNewSession === 'function') {
      await stopTask();
      const created = ext.abandonAndCreateNewSession(currentSession.value.sessionId, {
        originInstruction: trimmed || undefined,
        chatId: getCurrentChatId() || null,
      });
      currentSession.value = created;
      originInstruction.value = trimmed || domainOriginInstruction(created.sessionId);
      if (trimmed) {
        busy.value = true;
        try {
          await bridge.runtime.services.continuation.planStageOutline(created.sessionId, trimmed);
          currentSession.value = bridge.runtime.services.continuation.getSession(created.sessionId);
          notifyContinuationSessionChanged();
        } catch (error) {
          const msg = error instanceof Error ? error.message : '大纲规划失败';
          toast.error(msg, { muteable: false });
        } finally {
          busy.value = false;
        }
      }
      return !!currentSession.value;
    }
    if (currentSession.value) {
      bridge.runtime.services.continuation.stopAfterInflight(currentSession.value.sessionId);
    }
    originInstruction.value = newOriginInstruction;
    await createTask();
    return !!currentSession.value;
  }

  async function saveSettings(
    nextSettings: ContinuationSettingsView,
    expectedChatId?: string,
  ): Promise<'saved' | 'busy' | 'failed' | 'stale'> {
    // Settings persistence is independent of the continuation run `busy`
    // flag: saves are serialized on their own queue and the domain re-reads
    // settings per run, so a mid-run edit lands immediately and applies
    // from the next turn (never a fake "busy retry forever" loop).
    const run = async (): Promise<'saved' | 'failed' | 'stale'> => {
      if (expectedChatId !== undefined && expectedChatId !== getCurrentChatId()) {
        return 'stale';
      }
      const ok = await writeSectionToSettings<ContinuationSettingsView>(
        CONTINUATION_SETTINGS_SECTION_KEY,
        () => nextSettings,
        buildDefaultSettings(),
      );
      if (!ok && getUiBridge()) {
        toast.error('保存智能续写设置失败。', { muteable: false });
        return 'failed';
      }
      if (expectedChatId !== undefined && expectedChatId !== getCurrentChatId()) {
        return 'stale';
      }
      currentSettings.value = nextSettings;
      return 'saved';
    };
    const queued = settingsSaveQueue.then(run, run);
    settingsSaveQueue = queued.then((): undefined => undefined, (): undefined => undefined);
    return queued;
  }

  function restorePromptDefault(
    draft: ContinuationSettingsView,
    kind: 'outline' | ContinuationAgentPromptKey_UI | ContinuationPromptKind,
  ): ContinuationSettingsView {
    const defaults = buildDefaultSettings();
    const resolved = resolvePromptKind(kind);
    if (!resolved) {
      return draft;
    }
    if (resolved === 'outline') {
      return { ...draft, outlinePrompt: defaults.outlinePrompt };
    }
    return {
      ...draft,
      agentPrompts: {
        ...draft.agentPrompts,
        [resolved]: defaults.agentPrompts[resolved],
      },
    };
  }

  function parsePromptBundle(text: string): ContinuationPromptBundle_ACU {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error('导入文件不是合法的 JSON。');
    }
    if (!isPlainRecord(raw)) {
      throw new Error('提示词 JSON 必须是对象（含 outlinePrompt 与 agentPrompts）。');
    }
    if (!isPlainRecord(raw.agentPrompts)) {
      throw new Error('提示词 JSON 缺少 agentPrompts 对象。');
    }
    const knownAgentKeys: ReadonlySet<string> = new Set(CONTINUATION_AGENT_PROMPT_KEYS_UI);
    const unknownAgentKey = Object.keys(raw.agentPrompts).find(key => !knownAgentKeys.has(key));
    if (unknownAgentKey) {
      throw new Error(`提示词 JSON 包含未知 Agent 提示词组：${unknownAgentKey}。`);
    }
    const defaults = buildDefaultAgentPrompts();
    const outlinePrompt = validatePromptSegments(raw.outlinePrompt);
    const agentPrompts = {} as Record<ContinuationAgentPromptKey_UI, ContinuationPromptSegmentView[]>;
    for (const key of CONTINUATION_AGENT_PROMPT_KEYS_UI) {
      agentPrompts[key] = raw.agentPrompts[key] !== undefined
        ? validatePromptSegments(raw.agentPrompts[key])
        : defaults[key];
    }
    return { outlinePrompt, agentPrompts };
  }

  async function saveActiveOutline(
    outline: unknown,
    base?: { stageId: string; revision: number } | null,
  ): Promise<boolean> {
    const bridge = getUiBridge();
    if (!bridge || !currentSession.value) return false;
    busy.value = true;
    try {
      const stageMatch = base?.stageId ? /^stage_(\d+)$/.exec(base.stageId) : null;
      const targetStageIndex = stageMatch
        ? Number(stageMatch[1])
        : currentSession.value.currentStageIndex;
      const existingOutline = currentSession.value.outlines.find(o => o.stageIndex === targetStageIndex)
        ?? currentSession.value.outlines[currentSession.value.currentStageIndex];
      const normalized = normalizeEditedOutline(
        outline,
        existingOutline?.stageIndex ?? targetStageIndex,
        existingOutline?.status ?? 'awaiting_review',
      );
      if (!normalized) {
        toast.error('大纲格式无效，无法保存。', { muteable: false });
        return false;
      }
      const domainOutline = normalized as unknown as StageOutline;
      const outlineValidation = validateStageOutline(domainOutline);
      if (!outlineValidation.valid) {
        toast.error(`大纲校验失败：${outlineValidation.errors.join('；')}`, { muteable: false });
        return false;
      }
      const extCont = extService();
      const baseRevision = base?.revision;
      if (typeof extCont?.saveActiveOutline === 'function') {
        currentSession.value = extCont.saveActiveOutline(
          currentSession.value.sessionId,
          domainOutline,
          baseRevision,
        );
      } else if (typeof extCont?.updateStageOutline === 'function') {
        currentSession.value = baseRevision !== undefined
          ? extCont.updateStageOutline(currentSession.value.sessionId, domainOutline, { baseRevision })
          : extCont.updateStageOutline(currentSession.value.sessionId, domainOutline);
      }
      if (
        currentSession.value.status === 'awaiting_outline_review'
        || currentSession.value.status === 'drafting'
      ) {
        currentSession.value = bridge.runtime.services.continuation.approveOutline(currentSession.value.sessionId);
      }
      notifyContinuationSessionChanged();
      return true;
    } catch (error) {
      const raw = error instanceof Error ? error.message : '保存大纲失败';
      const msg = /stale/i.test(raw) ? '底稿已过期：大纲已被更新，请放弃草稿后基于最新大纲重新编辑。' : raw;
      toast.error(msg, { muteable: false });
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function clearData(): Promise<boolean> {
    stopEpoch += 1;
    activeRunController?.abort();
    activeRunController = null;
    const bridge = getUiBridge();
    const chatId = getCurrentChatId() || null;
    if (bridge) {
      const extCont = extService();
      if (typeof extCont?.clearAll === 'function') {
        // Scoped clear: only the current chat's sessions/materials (P1-8).
        extCont.clearAll(chatId);
      } else if (currentSession.value) {
        bridge.runtime.services.continuation.pause(currentSession.value.sessionId);
      }
      try {
        bridge.runtime.services.continuationBridge?.invalidateChat(chatId ?? undefined);
      } catch {
        // Best-effort claim invalidation.
      }
      const existingPersisted = readSectionFromSettings<unknown>(CONTINUATION_SESSION_SECTION_KEY, undefined);
      if (existingPersisted !== undefined) {
        await writeSectionToSettings<null>(CONTINUATION_SESSION_SECTION_KEY, () => null, null);
      }
      try {
        await extCont?.flushPersist?.();
      } catch {
        // Persist flush is best-effort on clear.
      }
    }
    currentSession.value = null;
    originInstruction.value = '';
    loadedChatIdentity = getCurrentChatId();
    notifyContinuationSessionChanged();
    toast.success('已清空续写任务、会话记录与本地资料，正文未改动。');
    return true;
  }

  return {
    clearData,
    parsePromptBundle,
    restorePromptDefault,
    saveActiveOutline,
    sendAgentMessage,
    activeStage,
    activeNode,
    activeRevision,
    activeTurn,
    abandonAndCreate,
    acceptOutline,
    busy,
    canContinue,
    chatIdentity: viewChatIdentity,
    settingsIdentity: viewChatIdentity,
    createTask,
    continueTask,
    initialize,
    isAwaitingHostResult,
    originInstruction,
    repairPendingMaterials,
    refresh,
    replanRemaining,
    replanRemainingWithInstruction,
    retryCurrentTurn,
    saveSettings,
    statusText,
    settings,
    stopTask,
    task,
  };
}
