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
import { validateStageOutline } from '../../domain/continuation/outline-planner';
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
}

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
    role?: undefined;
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
  ) => Promise<{ action: 'planned' | 'continued'; session: ContinuationSessionState }>;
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

function normalizeEditedOutline(
  raw: unknown,
  fallbackStageIndex: number,
  fallbackStatus: StageOutline['status'],
): StageOutline | null {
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

  let beats: string[] = [];
  if (Array.isArray(raw.beats)) {
    beats = raw.beats.map(item => String(item ?? '').trim()).filter(Boolean);
  } else if (Array.isArray(raw.nodes)) {
    for (const node of raw.nodes) {
      if (!isPlainRecord(node)) continue;
      if (Array.isArray(node.turns) && node.turns.length > 0) {
        for (const turn of node.turns) {
          if (!isPlainRecord(turn)) continue;
          const text = typeof turn.instruction === 'string'
            ? turn.instruction.trim()
            : (typeof turn.goal === 'string' ? turn.goal.trim() : '');
          if (text) beats.push(text);
        }
      } else if (typeof node.title === 'string' && node.title.trim()) {
        beats.push(node.title.trim());
      }
    }
  }
  if (beats.length === 0) {
    beats = [goal || title];
  }

  const rawTargetTurns = raw.targetTurns ?? raw.totalTurns;
  const parsedTurns = Number(rawTargetTurns);
  const targetTurns = Number.isFinite(parsedTurns) && parsedTurns >= 1
    ? Math.trunc(parsedTurns)
    : Math.max(1, beats.length);

  return {
    stageIndex,
    title,
    goal,
    beats,
    targetTurns,
    status,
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

function buildDefaultAgentPrompts(): Record<ContinuationAgentPromptKey_UI, ContinuationPromptSegmentView[]> {
  return {
    main: buildDefaultPromptSegments('system', '你是智能续写主 Agent。'),
    arcArchitect: buildDefaultPromptSegments('system', '你是故事总纲规划器。'),
    maintainer: buildDefaultPromptSegments('system', '你是资料维护器。'),
    mainlinePlanner: buildDefaultPromptSegments('system', '你是主线规划器。'),
    beatPlanner: buildDefaultPromptSegments('system', '你是节拍规划器。'),
    reviewer: buildDefaultPromptSegments('system', '你是审查器。'),
    finalReviewer: buildDefaultPromptSegments('system', '你是发送前终审器。'),
    webResearcher: buildDefaultPromptSegments('system', '你是资料检索器。'),
    instructionComposer: buildDefaultPromptSegments('system', '你是指令生成器。'),
    requirementsMaintainer: buildDefaultPromptSegments('system', '你是用户要求维护器。'),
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
    storyArcVolumePlan: 'standard',
    customStoryArcVolumeCount: null,
    outlinePreview: false,
    autoNextStage: true,
    maxAutomaticStages: 6,
    loopTags: '',
    loopDelaySeconds: 2,
    totalDurationMinutes: 0,
    retryDelaySeconds: 5,
    generationRetryLimit: 3,
    internalAiRetryLimit: 3,
    minGenerationTokens: 1000,
    maxConsecutivePressureTurns: 4,
    storyWindowFloors: 10,
    agentHistoryTokenBudget: 16000,
    storyTailFloors: 2,
    agentReadTokenBudget: 4000,
    agentReadFallbackTokens: 1500,
    finalReview: {
      enabled: false,
      readTokenBudget: '50%',
      maxExtraReads: 6,
    },
    workflow: {
      autoFixEnabled: true,
      autoFixMaxAttempts: 2,
      reviseLimit: 2,
      repairMaxExtraReads: 3,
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
    outlinePrompt: buildDefaultPromptSegments('system', '你是续写大纲规划器。'),
    agentPrompts: buildDefaultAgentPrompts(),
  };
}

function validatePromptSegments(raw: unknown): ContinuationPromptSegmentView[] {
  if (!Array.isArray(raw)) {
    throw new Error('提示词段必须是数组。');
  }
  return raw.map((item) => {
    if (!isPlainRecord(item) || typeof item.content !== 'string') {
      throw new Error('提示词段必须包含 content 字符串。');
    }
    return {
      role: typeof item.role === 'string' && item.role.trim() ? item.role.trim() : 'system',
      content: item.content,
      enabled: item.enabled !== false,
      deletable: item.deletable !== false,
    };
  });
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
  const stages: ContinuationStageView[] = session.outlines.map((outline: StageOutline) => {
    const isActive = outline.stageIndex === session.currentStageIndex;
    const completedTurns = outline.stageIndex < session.currentStageIndex
      ? outline.targetTurns
      : (isActive ? session.currentTurnInStage : 0);
    const frozen = outline.stageIndex < session.currentStageIndex
      || outline.status === 'completed'
      || (!isActive && outline.status !== 'awaiting_review' && outline.status !== 'planning');
    const nodes: ContinuationNodeView[] = outline.beats.map((beat, nodeIdx) => {
      const nodeId = `s${outline.stageIndex}-n${nodeIdx}`;
      const turn: ContinuationTurnView = {
        id: `${nodeId}-t0`,
        goal: beat,
        instruction: beat,
        pacing: nodeIdx === 0 ? 'setup' : 'pressure',
      };
      return { id: nodeId, title: beat, goal: beat, suggestedTurns: 1, turns: [turn] };
    });
    return {
      stageId: `stage_${outline.stageIndex}`,
      stageNumber: outline.stageIndex + 1,
      activeRevision: revision,
      completedTurns,
      status: outline.status,
      activeNodeIndex: isActive ? Math.min(session.currentTurnInStage, Math.max(0, nodes.length - 1)) : 0,
      activeTurnIndex: 0,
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
          tempo: 'mixed' as const,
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

  return {
    ...defaults,
    ...(stored as Partial<ContinuationSettingsView>),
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
    if (busy.value || session.status === 'running' || session.status === 'stopping_after_inflight') {
      // Interrupt the current run first (domain submit pauses + awaits it);
      // never plan concurrently with the runner.
      await stopTask();
    }
    busy.value = true;
    try {
      const ext = extService();
      if (typeof ext?.submitUserInstruction === 'function') {
        const result = await ext.submitUserInstruction(session.sessionId, trimmed, { mode: 'plan' });
        currentSession.value = result.session;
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
          notifyContinuationSessionChanged();
        }
      });
      if (epochAtStart === stopEpoch) {
        currentSession.value = updated;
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
      const validation = validateStageOutline(normalized);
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
          outline: normalized,
          expectedStageIndex: existingOutline?.stageIndex,
        });
      } else {
        if (typeof extCont?.updateStageOutline === 'function') {
          currentSession.value = extCont.updateStageOutline(currentSession.value.sessionId, normalized);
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
      const outlineValidation = validateStageOutline(normalized);
      if (!outlineValidation.valid) {
        toast.error(`大纲校验失败：${outlineValidation.errors.join('；')}`, { muteable: false });
        return false;
      }
      const extCont = extService();
      const baseRevision = base?.revision;
      if (typeof extCont?.saveActiveOutline === 'function') {
        currentSession.value = extCont.saveActiveOutline(
          currentSession.value.sessionId,
          normalized,
          baseRevision,
        );
      } else if (typeof extCont?.updateStageOutline === 'function') {
        currentSession.value = baseRevision !== undefined
          ? extCont.updateStageOutline(currentSession.value.sessionId, normalized, { baseRevision })
          : extCont.updateStageOutline(currentSession.value.sessionId, normalized);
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
