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
import { ContinuationHostGenerationBridge } from '../../domain/continuation/host-generation-bridge';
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

type ExtendedContinuationService = {
  updateStageOutline?: (sessionId: string, outline: StageOutline) => ContinuationSessionState;
  clearAll?: () => void;
};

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
    const sessionId = currentSession.value.sessionId;
    busy.value = true;
    try {
      const updated = await bridge.runtime.services.continuation.startOrResume(
        sessionId,
        async (instruction: string, signal: AbortSignal) => {
          try {
            const host = bridge.runtime.services.host;
            // Prefer native SillyTavern host send chain when input/send controls are available.
            if (
              host.isHostReady()
              && typeof host.setSendTextareaValue === 'function'
              && typeof host.triggerSend === 'function'
            ) {
              const chatId = host.getChatId() ?? '';
              const genBridge = new ContinuationHostGenerationBridge({ host });
              const sent = host.setSendTextareaValue(instruction) && host.triggerSend();
              if (sent) {
                const attemptId = `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
                genBridge.armPendingTurn({
                  chatId,
                  sessionId,
                  stageIndex: currentSession.value?.currentStageIndex ?? 0,
                  turnIndex: currentSession.value?.currentTurnInStage ?? 0,
                  attemptId,
                  loopTags: currentSettings.value.loopTags,
                  minGenerationTokens: currentSettings.value.minGenerationTokens,
                  retryDelaySeconds: currentSettings.value.retryDelaySeconds,
                  generationRetryLimit: currentSettings.value.generationRetryLimit,
                  retryCount: 0,
                  autoNextStage: currentSettings.value.autoNextStage,
                  maxAutomaticStages: currentSettings.value.maxAutomaticStages,
                  loopDelaySeconds: currentSettings.value.loopDelaySeconds,
                });
                const hostResult = await new Promise<{ ok: boolean; output?: string; error?: string }>((resolve) => {
                  const finish = (outcome: { ok: boolean; output?: string; error?: string }): void => {
                    cleanup();
                    genBridge.dispose();
                    resolve(outcome);
                  };
                  const onAbort = (): void => {
                    void genBridge.onGenerationStopped({ chatId });
                    finish({ ok: false, error: '续写任务已终止。' });
                  };
                  if (signal.aborted) {
                    finish({ ok: false, error: '续写任务已终止。' });
                    return;
                  }
                  const offEnded = typeof host.onHostEvent === 'function'
                    ? host.onHostEvent('GENERATION_ENDED', () => {
                        void genBridge.onGenerationEnded({ chatId }).then(res => {
                          if (res.action === 'confirmed') {
                            const chat = host.getChat();
                            let latest = '';
                            for (let i = chat.length - 1; i >= 0; i -= 1) {
                              const msg = chat[i];
                              if (msg && !msg.is_user && !msg.is_system) {
                                latest = String(msg.mes ?? '');
                                break;
                              }
                            }
                            finish({ ok: true, output: latest });
                          } else if (res.action === 'exhausted') {
                            finish({ ok: false, error: `续写生成校验耗尽（${res.reason}）。` });
                          }
                        });
                      })
                    : () => {};
                  const offStopped = typeof host.onHostEvent === 'function'
                    ? host.onHostEvent('GENERATION_STOPPED', () => {
                        void genBridge.onGenerationStopped({ chatId }).then(() => {
                          finish({ ok: false, error: '宿主生成已停止。' });
                        });
                      })
                    : () => {};
                  const cleanup = (): void => {
                    signal.removeEventListener('abort', onAbort);
                    offEnded();
                    offStopped();
                  };
                  signal.addEventListener('abort', onAbort, { once: true });
                });
                return hostResult;
              }
              genBridge.dispose();
            }

            // Fallback to internal AI gateway when host send controls are unavailable.
            const completion = await bridge.runtime.services.ai.complete({
              namespace: `cont-turn-${sessionId}`,
              role: 'continuation',
              messages: [
                {
                  role: 'system',
                  content: '请根据续写指令直接创作本轮正文内容，保持叙事连贯与人物语气一致。',
                },
                {
                  role: 'user',
                  content: instruction,
                },
              ],
              signal,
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
                  {
                    is_user: false,
                    is_system: false,
                    mes: text,
                    send_date: Date.now(),
                  },
                ]);
              } catch {
                // Host append is best-effort; still keep generated turn output in session logs.
              }
            }
            return { ok: true, output: text };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { ok: false, error: message || '续写正文生成失败。' };
          }
        },
      );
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

  async function acceptOutline(
    outline: unknown,
    options: { autoContinue?: boolean } = {},
  ): Promise<boolean> {
    const bridge = getUiBridge();
    if (!bridge || !currentSession.value) return false;
    let approvedOk = false;
    busy.value = true;
    try {
      const extCont = bridge.runtime.services.continuation as unknown as ExtendedContinuationService;
      const fallbackIdx = currentSession.value.currentStageIndex;
      const existingOutline = currentSession.value.outlines[fallbackIdx];
      const normalized = normalizeEditedOutline(
        outline,
        existingOutline?.stageIndex ?? fallbackIdx,
        existingOutline?.status ?? 'awaiting_review',
      );
      if (normalized && typeof extCont.updateStageOutline === 'function') {
        currentSession.value = extCont.updateStageOutline(currentSession.value.sessionId, normalized);
      }
      const approved = bridge.runtime.services.continuation.approveOutline(currentSession.value.sessionId);
      currentSession.value = approved;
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
      const extCont = bridge.runtime.services.continuation as unknown as ExtendedContinuationService;
      if (typeof extCont.updateStageOutline === 'function') {
        currentSession.value = extCont.updateStageOutline(currentSession.value.sessionId, normalized);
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
      const msg = error instanceof Error ? error.message : '保存大纲失败';
      toast.error(msg, { muteable: false });
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function clearData(): Promise<boolean> {
    stopEpoch += 1;
    const bridge = getUiBridge();
    if (bridge) {
      const extCont = bridge.runtime.services.continuation as unknown as ExtendedContinuationService;
      if (typeof extCont.clearAll === 'function') {
        extCont.clearAll();
      } else if (currentSession.value) {
        bridge.runtime.services.continuation.pause(currentSession.value.sessionId);
      }
      const existingPersisted = readSectionFromSettings<unknown>(CONTINUATION_SESSION_SECTION_KEY, undefined);
      if (existingPersisted !== undefined) {
        await writeSectionToSettings<null>(CONTINUATION_SESSION_SECTION_KEY, () => null, null);
      }
    }
    currentSession.value = null;
    originInstruction.value = '';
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
