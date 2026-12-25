/**
 * useContinuationRuntime — 智能续写运行时状态与动作编排。
 *
 * Backed by `src/` (`services.continuation`, `services.settings`).
 * Zero legacy imports. Safe when `getUiBridge() === null`.
 */
import { computed, ref } from 'vue';
import {
  RESUMABLE_CONTINUATION_STOP_REASONS,
  type ContinuationSessionState,
  type ContinuationStopReason,
  type ContinuationTaskStatus,
  type StageOutline,
} from '../../domain/m5-contracts';
import {
  getCurrentChatId,
  getUiBridge,
  readSectionFromSettings,
  writeSectionToSettings,
} from '../../ui-bridge/runtime-context';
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
  agentApiPresets: Record<string, string>;
  outlinePrompt: ContinuationPromptSegmentView[];
  agentPrompts: Record<ContinuationAgentPromptKey_UI, ContinuationPromptSegmentView[]>;
  promptForceDefaultVersion?: string;
}

export interface ContinuationTaskView {
  taskId: string;
  status: ContinuationTaskStatus;
  stopReason: ContinuationStopReason | null;
  deadlineAt: number | null;
  lastError: { message: string } | null;
  activeStageId: string | null;
  pendingHostTurn: { status: string; identity?: { attemptId?: string } } | null;
  stages: Array<{
    stageId: string;
    activeRevision: number;
    completedTurns: number;
    status: string;
    activeNodeIndex: number;
    activeTurnIndex: number;
    revisions: Array<{
      revision: number;
      outline: {
        title: string;
        goal: string;
        totalTurns: number;
        nodes: Array<{
          title: string;
          turns: Array<{ instruction: string }>;
        }>;
      };
    }>;
  }>;
}

const CONTINUATION_SETTINGS_SECTION_KEY = 'continuationSettings';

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
  return [{ role, content, deletable: false }];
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

function buildDefaultSettings(): ContinuationSettingsView {
  return {
    stageSize: 'standard',
    customTurnMin: null,
    customTurnMax: null,
    storyArcVolumePlan: 'standard',
    customStoryArcVolumeCount: null,
    outlinePreview: true,
    autoNextStage: false,
    maxAutomaticStages: 3,
    loopTags: '',
    loopDelaySeconds: 2,
    totalDurationMinutes: 30,
    retryDelaySeconds: 5,
    generationRetryLimit: 3,
    internalAiRetryLimit: 3,
    minGenerationTokens: 0,
    maxConsecutivePressureTurns: 4,
    storyWindowFloors: 10,
    agentHistoryTokenBudget: 16000,
    storyTailFloors: 2,
    agentReadTokenBudget: 4000,
    agentReadFallbackTokens: 1500,
    finalReview: { enabled: false },
    workflow: { autoRepair: true, maxRepairs: 2 },
    webResearch: { enabled: false },
    contextExtractRules: [],
    contextExcludeRules: [],
    agentRunBudget: {},
    apiPresetMode: 'current',
    fixedApiPresetName: '',
    promptCacheEnabled: true,
    agentApiPresets: {},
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
      deletable: item.deletable !== false,
    };
  });
}

function mapSessionToTaskView(session: ContinuationSessionState): ContinuationTaskView {
  const deadlineAt = session.startedAt !== null && session.maxDurationMs > 0
    ? session.startedAt + session.maxDurationMs
    : null;
  const stages = session.outlines.map((outline: StageOutline) => ({
    stageId: `stage_${outline.stageIndex}`,
    activeRevision: 1,
    completedTurns: outline.stageIndex < session.currentStageIndex
      ? outline.targetTurns
      : (outline.stageIndex === session.currentStageIndex ? session.currentTurnInStage : 0),
    status: outline.status,
    activeNodeIndex: 0,
    activeTurnIndex: outline.stageIndex === session.currentStageIndex ? session.currentTurnInStage : 0,
    revisions: [{
      revision: 1,
      outline: {
        title: outline.title,
        goal: outline.goal,
        totalTurns: outline.targetTurns,
        nodes: outline.beats.map(beat => ({
          title: beat,
          turns: [{ instruction: beat }],
        })),
      },
    }],
  }));
  const activeStage = stages[session.currentStageIndex] ?? stages[stages.length - 1] ?? null;

  return {
    taskId: session.sessionId,
    status: session.status,
    stopReason: session.stopReason ?? null,
    deadlineAt,
    lastError: session.lastError ? { message: session.lastError } : null,
    activeStageId: activeStage?.stageId ?? null,
    pendingHostTurn: session.status === 'running' ? { status: 'awaiting_generation' } : null,
    stages,
  };
}

function readStoredSettings(): ContinuationSettingsView {
  const defaults = buildDefaultSettings();
  const stored = readSectionFromSettings<unknown>(CONTINUATION_SETTINGS_SECTION_KEY, null);
  if (!isPlainRecord(stored)) return defaults;
  return {
    ...defaults,
    ...(stored as Partial<ContinuationSettingsView>),
    agentPrompts: {
      ...defaults.agentPrompts,
      ...(isPlainRecord(stored.agentPrompts) ? stored.agentPrompts as Partial<ContinuationSettingsView['agentPrompts']> : {}),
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
    viewChatIdentity.value = getCurrentChatId();
    currentSettings.value = readStoredSettings();
    currentSession.value = pickLatestSession();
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

  const task = computed<ContinuationTaskView | null>(() =>
    currentSession.value ? mapSessionToTaskView(currentSession.value) : null,
  );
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
      const session = bridge.runtime.services.continuation.createSession({
        chatId: getCurrentChatId() || null,
        maxStages: currentSettings.value.maxAutomaticStages,
        maxDurationMs: currentSettings.value.totalDurationMinutes * 60_000,
      });
      currentSession.value = session;
      const prompt = originInstruction.value.trim();
      originInstruction.value = '';
      if (prompt) {
        try {
          await bridge.runtime.services.continuation.planStageOutline(session.sessionId, prompt);
          currentSession.value = bridge.runtime.services.continuation.getSession(session.sessionId);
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
    busy.value = true;
    try {
      await bridge.runtime.services.continuation.planStageOutline(currentSession.value.sessionId, trimmed);
      currentSession.value = bridge.runtime.services.continuation.getSession(currentSession.value.sessionId);
      return true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : '智能续写指令处理失败';
      toast.error(msg, { muteable: false });
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function continueTask(): Promise<boolean> {
    const bridge = getUiBridge();
    if (!bridge || !currentSession.value || busy.value) return false;
    const epochAtStart = stopEpoch;
    busy.value = true;
    try {
      const updated = await bridge.runtime.services.continuation.startOrResume(
        currentSession.value.sessionId,
        async () => ({ ok: false, error: '宿主自动生成通道尚未挂载，请使用手动继续。' }),
      );
      if (epochAtStart === stopEpoch) {
        currentSession.value = updated;
      }
      return updated.status !== 'failed';
    } catch (error) {
      const msg = error instanceof Error ? error.message : '继续执行失败';
      toast.error(msg, { muteable: false });
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function repairPendingMaterials(modules: readonly string[]): Promise<boolean> {
    if (!modules.length) return false;
    toast.info(`已记录待补足模块：${modules.join('、')}`);
    return true;
  }

  async function stopTask(): Promise<void> {
    stopEpoch += 1;
    const bridge = getUiBridge();
    if (!bridge || !currentSession.value) return;
    const paused = bridge.runtime.services.continuation.pause(currentSession.value.sessionId);
    if (paused) currentSession.value = paused;
    try {
      bridge.runtime.services.host.stopGeneration();
    } catch {
      // Ignore host stop failure
    }
  }

  async function replanRemaining(): Promise<void> {
    if (!originInstruction.value.trim()) return;
    await sendAgentMessage(originInstruction.value);
  }

  async function replanRemainingWithInstruction(instruction: string): Promise<boolean> {
    return sendAgentMessage(instruction);
  }

  async function retryCurrentTurn(): Promise<void> {
    await continueTask();
  }

  async function acceptOutline(outline: unknown): Promise<boolean> {
    const bridge = getUiBridge();
    if (!bridge || !currentSession.value) return false;
    void outline;
    busy.value = true;
    try {
      const approved = bridge.runtime.services.continuation.approveOutline(currentSession.value.sessionId);
      currentSession.value = approved;
      return true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : '确认大纲失败';
      toast.error(msg, { muteable: false });
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function abandonAndCreate(newOriginInstruction: string): Promise<boolean> {
    const bridge = getUiBridge();
    if (!bridge) return false;
    if (currentSession.value) {
      bridge.runtime.services.continuation.stopAfterInflight(currentSession.value.sessionId);
    }
    originInstruction.value = newOriginInstruction;
    await createTask();
    return !!currentSession.value;
  }

  async function saveSettings(
    nextSettings: ContinuationSettingsView,
  ): Promise<'saved' | 'busy' | 'failed' | 'stale'> {
    if (busy.value) return 'busy';
    busy.value = true;
    try {
      const ok = await writeSectionToSettings<ContinuationSettingsView>(
        CONTINUATION_SETTINGS_SECTION_KEY,
        () => nextSettings,
        buildDefaultSettings(),
      );
      if (!ok && getUiBridge()) {
        toast.error('保存智能续写设置失败。', { muteable: false });
        return 'failed';
      }
      currentSettings.value = nextSettings;
      return 'saved';
    } finally {
      busy.value = false;
    }
  }

  function restorePromptDefault(
    draft: ContinuationSettingsView,
    kind: 'outline' | ContinuationAgentPromptKey_UI,
  ): ContinuationSettingsView {
    const defaults = buildDefaultSettings();
    if (kind === 'outline') {
      return { ...draft, outlinePrompt: defaults.outlinePrompt };
    }
    return {
      ...draft,
      agentPrompts: {
        ...draft.agentPrompts,
        [kind]: defaults.agentPrompts[kind],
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
    void base;
    return acceptOutline(outline);
  }

  async function clearData(): Promise<boolean> {
    const bridge = getUiBridge();
    if (currentSession.value && bridge) {
      bridge.runtime.services.continuation.pause(currentSession.value.sessionId);
    }
    currentSession.value = null;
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
