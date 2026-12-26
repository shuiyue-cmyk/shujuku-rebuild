/**
 * ContinuationPage — 仅验证会话 UI 到 runtime composable 的派发。
 * 宿主发送归属由 useContinuationRuntime 的独立测试覆盖。
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { createApp, nextTick, reactive, ref, watch } from 'vue';
import { useDialogStore } from '../../src/presentation-v2/stores/dialog-store';

const mountedApps = new Set<{ unmount: () => void }>();
const chatTick = ref(0);
const chatMutationTick = ref(0);
const materialsReload = vi.fn();
const settingsIdentity = ref('chat-a');
let currentChatIdentity = 'chat-a';
const task = ref<any>(null);
const activeStage = ref<any>(null);
const activeRevision = ref<any>(null);
const activeNode = ref<any>(null);
const activeTurn = ref<any>(null);
const materialsSnapshot = ref<any>(null);
const settings = ref<any>(null);
const busy = ref(false);
const canContinue = ref(false);
const awaitingHostResult = ref(false);
const originInstruction = ref('');
const statusText = ref('尚未创建任务');
const initialize = vi.fn(async () => undefined);
const refresh = vi.fn();
const continueTask = vi.fn(async () => undefined);
const retryCurrentTurn = vi.fn(async () => undefined);
const stopTask = vi.fn(async () => undefined);
const sendAgentMessage = vi.fn(async () => true);
const saveActiveOutline = vi.fn(async () => true);
const clearData = vi.fn(async () => true);
const acceptOutline = vi.fn(async () => true);
const saveSettings = vi.fn(async () => 'saved' as const);
const restorePromptDefault = vi.fn((draft: any) => draft);
const requirementModule = reactive({ draft: '[]', dirty: false, error: '', saving: false });
const materialsUpdateDraft = vi.fn((module: string, value: string) => {
  if (module !== 'userRequirements') return;
  requirementModule.draft = value;
  requirementModule.dirty = true;
});
const materialsSave = vi.fn(async (module: string) => {
  if (module === 'userRequirements') requirementModule.error = '资料快照写盘失败，已还原楼层字段';
  return false;
});
const materialsDiscard = vi.fn();

vi.mock('../../src/presentation-v2/composables/useContinuationRuntime', () => ({
  useContinuationRuntime: () => ({
    activeStage, activeRevision, activeNode, activeTurn, busy, canContinue, continueTask, initialize,
    isAwaitingHostResult: awaitingHostResult, originInstruction, refresh,
    retryCurrentTurn, acceptOutline, sendAgentMessage, saveActiveOutline, clearData, restorePromptDefault,
    saveSettings, settings, settingsIdentity, statusText, stopTask, task,
  }),
  // 连续高压轮上限输入框的上界常量：组件从 composable 取，mock 缺了它会整页渲染失败。
  CONTINUATION_MAX_CONSECUTIVE_PRESSURE_TURNS_MAX_UI_ACU: 20,
}));
vi.mock('../../src/presentation-v2/composables/useContinuationMaterials', () => ({
  useContinuationMaterials: () => ({
    snapshot: materialsSnapshot,
    loadError: ref(''),
    modules: { userRequirements: requirementModule },
    reload: materialsReload,
    save: materialsSave,
    discard: materialsDiscard,
    updateDraft: materialsUpdateDraft,
  }),
}));
let mockSessions: any[] = [];
const sessionListeners = new Set<() => void>();
const notifyMockSessions = () => {
  for (const listener of [...sessionListeners]) listener();
};

vi.mock('../../src/ui-bridge/runtime-context', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/ui-bridge/runtime-context')>();
  return {
    ...actual,
    getCurrentChatId: () => currentChatIdentity,
    getUiBridge: () => ({
      runtime: {
        services: {
          host: { getChatId: () => currentChatIdentity },
          settings: {
            getActiveIsolationCode: () => '',
            getActiveProfile: () => ({ activeApiPresetId: '', sections: { apiPresets: [] } }),
            listApiPresets: () => [],
            resolveApiPreset: () => null,
          },
          continuation: {
            listSessions: () => mockSessions,
          },
        },
      },
    }),
    onContinuationSessionChanged: (listener: () => void) => {
      sessionListeners.add(listener);
      return () => { sessionListeners.delete(listener); };
    },
    notifyContinuationSessionChanged: () => notifyMockSessions(),
  };
});
vi.mock('../../src/presentation-v2/composables/useChatChangedListener', () => ({
  useChatChangedTick: () => chatTick,
  watchChatChanged_ACU: (cb) => { watch(chatTick, () => (cb as () => void)()); },
  useChatMutationTick: () => chatMutationTick,
}));

function setTask(status = 'paused', pending = false): void {
  task.value = {
    taskId: 'task-1', originInstruction: '让主角找到出口', status, stopReason: null,
    activeStageId: 'stage-1', stages: [
      {
        stageId: 'stage-1', stageNumber: 1, status: 'running', activeRevision: 2, activeNodeIndex: 1, activeTurnIndex: 0,
        completedTurns: 2, revisions: [{
        revision: 2, reason: 'initial', frozen: true,
          outline: {
            title: '逃离计划', goal: '让主角找到出口', tempo: 'mixed', role: 'development', timeSpanGoal: '三日内', totalTurns: 4,
            nodes: [
              { id: 'node-1', title: '摸清出口守卫', goal: '确认守卫换班规律', suggestedTurns: 2, turns: [
                { id: 'turn-1', goal: '观察守卫换班并熟悉巡逻习惯', pacing: 'setup', function: 'daily_world', mainlineDelta: 'hold', timeAdvance: 'same_day' },
                { id: 'turn-2', goal: '用假线索试探守卫', pacing: 'pressure', function: 'conflict', mainlineDelta: 'step', timeAdvance: 'continuous' },
              ] },
              { id: 'node-2', title: '夺取钥匙', goal: '利用换班空隙夺取钥匙', suggestedTurns: 2, turns: [
                { id: 'turn-3', goal: '趁换班夺取钥匙', pacing: 'turn', function: 'reveal', mainlineDelta: 'milestone', timeAdvance: 'overnight' },
                { id: 'turn-4', goal: '三日后伤势恢复并带着钥匙撤离', pacing: 'cooldown', function: 'recovery', mainlineDelta: 'hold', timeAdvance: 'days', timeAnchor: '取得钥匙后的第三日' },
              ] },
            ],
          },
      }],
      },
      {
        stageId: 'stage-0', stageNumber: 0, status: 'completed', activeRevision: 2, activeNodeIndex: 0, activeTurnIndex: 0,
        completedTurns: 2, revisions: [
          { revision: 1, reason: 'initial', frozen: true, outline: { title: '旧版试探', goal: '找到守卫弱点', tempo: 'opening', totalTurns: 2, nodes: [] } },
          { revision: 2, reason: 'replan', frozen: true, outline: { title: '最终试探', goal: '确认换班规律', tempo: 'opening', totalTurns: 2, nodes: [] } },
        ],
      },
    ], timeline: [],
    pendingHostTurn: pending ? { status: 'awaiting_generation' } : null,
  };
  materialsSnapshot.value = { storyArc: [{ id: 'VOL-01', scope: 'volume', title: '禁区试探', status: 'active', retired: false }], revisions: { storyArc: 1 } };
  activeStage.value = task.value.stages[0];
  activeRevision.value = task.value.stages[0].revisions[0];
  canContinue.value = status === 'paused';
  awaitingHostResult.value = pending;
  statusText.value = pending ? '等待宿主正文' : status;
}

async function mountPage() {
  const Page = (await import('../../src/presentation-v3/pages/ContinuationPage.vue')).default;
  const portal = document.createElement('div');
  portal.id = 'ub-portal';
  document.body.appendChild(portal);
  const el = document.createElement('div');
  document.body.appendChild(el);
  // 与测试代码共享同一个 pinia 实例，测试里 useDialogStore() 拿到的才是页面用的那个 store。
  const pinia = createPinia();
  setActivePinia(pinia);
  const app = createApp(Page);
  app.use(pinia);
  const originalUnmount = app.unmount.bind(app);
  app.unmount = () => {
    mountedApps.delete(app);
    originalUnmount();
  };
  mountedApps.add(app);
  app.mount(el);
  await nextTick();
  return { app, el };
}

function buttonByText(el: Element, text: string): HTMLButtonElement | undefined {
  return Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent?.includes(text));
}

function typeInto(textarea: HTMLTextAreaElement, value: string): void {
  textarea.value = value;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

/** 设置分组默认折叠且按需挂载：断言折叠区内容前先全部展开。 */
async function expandAllGroups(el: Element): Promise<void> {
  for (const head of el.querySelectorAll<HTMLButtonElement>('.ub-disc__head[aria-expanded="false"]')) head.click();
  await nextTick();
}

/** 会话输入框：页面里还有大纲/资料编辑框，按会话自己的类名定位。 */
function chatInput(el: Element): HTMLTextAreaElement {
  return el.querySelector<HTMLTextAreaElement>('.ub-cchat__input')!;
}

/**
 * 首次发送（task=null）会先弹高 RPM 风险确认框（5 秒倒计时）。
 * 页面测试不挂 AcuDialogHost，直接驱动 dialog store：推进 5 秒后确认。
 * 需要调用方已开启 fake timers。
 */
async function passFirstSendRpmConfirm(): Promise<void> {
  const dialog = useDialogStore();
  expect(dialog.active?.kind).toBe('confirm');
  // 倒计时未归零时提交被 store 硬性拒绝。
  dialog.submitActive();
  expect(dialog.active?.kind).toBe('confirm');
  await vi.advanceTimersByTimeAsync(5000);
  dialog.submitActive();
  expect(dialog.active).toBeNull();
}

beforeEach(() => {
  document.body.innerHTML = '';
  task.value = null;
  setActivePinia(createPinia());
  activeStage.value = null;
  activeRevision.value = null;
  activeNode.value = null;
  activeTurn.value = null;
  materialsSnapshot.value = null;
  settings.value = null;
  busy.value = false;
  canContinue.value = false;
  awaitingHostResult.value = false;
  originInstruction.value = '';
  statusText.value = '尚未创建任务';
  chatTick.value = 0;
  chatMutationTick.value = 0;
  mockSessions = [];
  sessionListeners.clear();
  Object.assign(requirementModule, { draft: '[]', dirty: false, error: '', saving: false });
  currentChatIdentity = 'chat-a';
  settingsIdentity.value = 'chat-a';
  vi.clearAllMocks();
  sendAgentMessage.mockResolvedValue(true);
});

function setSettings(): void {
  settings.value = {
    stageSize: 'standard', customTurnMin: null, customTurnMax: null,
    storyArcVolumePlan: 'medium', customStoryArcVolumeCount: null,
    outlinePreview: false, autoNextStage: true, maxAutomaticStages: 6,
    loopTags: '', loopDelaySeconds: 5, totalDurationMinutes: 0,
    retryDelaySeconds: 3, generationRetryLimit: 3, internalAiRetryLimit: 3, minGenerationTokens: 1000,
    storyWindowFloors: 20, storyTailFloors: 2, agentHistoryTokenBudget: 120000, maxConsecutivePressureTurns: 8,
    agentReadTokenBudget: '30%', agentReadFallbackTokens: 6000,
    finalReview: { enabled: false, readTokenBudget: '50%', maxExtraReads: 6 },
    webResearch: { enabled: false, sources: { moegirl: true, wikipediaZh: true, wikipediaEn: false, baidu: false }, searchProvider: 'searxng', searxngBaseUrl: '', maxToolRounds: 8, maxPages: 8, pageCharLimit: 4000, blockedDomains: '' },
    agentRunBudget: { maxIterations: 8, maxDelegations: 6, maxSameAgent: 2, maxConcurrent: 3, maxReads: 8, maxExtraReads: 3 },
    contextExtractRules: [], contextExcludeRules: [],
    apiPresetMode: 'current', fixedApiPresetName: '', promptCacheEnabled: true,
    agentApiPresets: {
      main: { mode: 'inherit', presetName: '' },
      outline: { mode: 'inherit', presetName: '' },
      arcArchitect: { mode: 'inherit', presetName: '' },
      maintainer: { mode: 'inherit', presetName: '' },
      mainlinePlanner: { mode: 'inherit', presetName: '' },
      beatPlanner: { mode: 'inherit', presetName: '' },
      reviewer: { mode: 'inherit', presetName: '' },
      finalReviewer: { mode: 'inherit', presetName: '' },
      webResearcher: { mode: 'inherit', presetName: '' },
      requirementsMaintainer: { mode: 'inherit', presetName: '' },
    },
    outlinePrompt: [{ role: 'system', content: '规划', enabled: true, deletable: true }],
    agentPrompts: {
      main: [{ role: 'system', content: '主控', enabled: true, deletable: true }],
      arcArchitect: [{ role: 'system', content: '总纲', enabled: true, deletable: true }],
      maintainer: [{ role: 'system', content: '维护', enabled: true, deletable: true }],
      mainlinePlanner: [{ role: 'system', content: '主线', enabled: true, deletable: true }],
      beatPlanner: [{ role: 'system', content: '节拍', enabled: true, deletable: true }],
      reviewer: [{ role: 'system', content: '审查', enabled: true, deletable: true }],
      finalReviewer: [{ role: 'system', content: '终审', enabled: true, deletable: true }],
      webResearcher: [{ role: 'system', content: '检索', enabled: true, deletable: true }],
      requirementsMaintainer: [{ role: 'system', content: '用户要求', enabled: true, deletable: true }],
    },
  };
}

afterEach(() => {
  for (const app of [...mountedApps]) app.unmount();
  mountedApps.clear();
  document.body.innerHTML = '';
});

describe('ContinuationPage', () => {
  it('空态下没有独立的创建入口，第一条消息经高 RPM 确认后交给 runtime 创建任务', async () => {
    vi.useFakeTimers();
    try {
      const { app, el } = await mountPage();
      expect(el.textContent).toContain('Agent 会话');
      expect(initialize).toHaveBeenCalledOnce();
      // 创建任务不再是一个单独按钮：发送第一句话就是创建。
      expect(buttonByText(el, '创建续写任务')).toBeUndefined();
      expect(el.textContent).not.toContain('循环提示词');

      typeInto(chatInput(el), '让主角找到出口');
      await nextTick();
      buttonByText(el, '发送')!.click();
      await nextTick();
      // 首次发送先弹确认框，确认前不派发。
      expect(sendAgentMessage).not.toHaveBeenCalled();
      await passFirstSendRpmConfirm();
      await vi.waitFor(() => {
        expect(sendAgentMessage).toHaveBeenCalledWith('让主角找到出口');
        expect(chatInput(el).value).toBe('');
      });
      app.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('首次发送确认框被取消时不派发且保留草稿', async () => {
    const { app, el } = await mountPage();
    const input = chatInput(el);

    typeInto(input, '取消后应保留这句话');
    await nextTick();
    buttonByText(el, '发送')!.click();
    await nextTick();

    const dialog = useDialogStore();
    expect(dialog.active?.kind).toBe('confirm');
    // 倒计时期间取消随时可点。
    dialog.cancelActive();
    await nextTick();
    expect(sendAgentMessage).not.toHaveBeenCalled();
    expect(input.value).toBe('取消后应保留这句话');
    app.unmount();
  });

  it('消息接收失败时保留草稿', async () => {
    vi.useFakeTimers();
    try {
      sendAgentMessage.mockResolvedValue(false);
      const { app, el } = await mountPage();
      const input = chatInput(el);

      typeInto(input, '持久化失败后保留这句话');
      await nextTick();
      buttonByText(el, '发送')!.click();
      await nextTick();
      await passFirstSendRpmConfirm();
      await vi.waitFor(() => { expect(sendAgentMessage).toHaveBeenCalledWith('持久化失败后保留这句话'); });
      await vi.waitFor(() => { expect(input.value).toBe('持久化失败后保留这句话'); });
      app.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('发送中阻止重复派发，且旧发送成功不清空用户随后改写的草稿', async () => {
    vi.useFakeTimers();
    try {
      let resolveSend!: (accepted: boolean) => void;
      sendAgentMessage.mockImplementationOnce(() => new Promise<boolean>(resolve => { resolveSend = resolve; }));
      const { app, el } = await mountPage();
      const input = chatInput(el);

      typeInto(input, '第一条消息');
      await nextTick();
      buttonByText(el, '发送')!.click();
      await nextTick();
      await passFirstSendRpmConfirm();
      await vi.waitFor(() => { expect(sendAgentMessage).toHaveBeenCalledOnce(); });
      await nextTick();
      // 点发送后同一位置切成停止，避免再点一次发送叠一条。
      expect(buttonByText(el, '发送')).toBeUndefined();
      const stop = buttonByText(el, '停止');
      expect(stop).not.toBeUndefined();

      typeInto(input, '用户随后改写的草稿');
      await nextTick();
      stop!.click();
      await nextTick();
      // 发送中：既不弹新确认框，也不重复派发；停止走独立入口。
      expect(useDialogStore().active).toBeNull();
      expect(sendAgentMessage).toHaveBeenCalledOnce();
      expect(stopTask).toHaveBeenCalledOnce();

      resolveSend(true);
      await vi.waitFor(() => { expect(input.value).toBe('用户随后改写的草稿'); });
      app.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('预算停止时仍允许发送新指令，并显示新的运行窗口提示', async () => {
    setTask();
    task.value.stopReason = 'duration_reached';
    canContinue.value = false;
    const { app, el } = await mountPage();
    const input = chatInput(el);

    expect(el.textContent).toContain('输入新指令后发送即可继续。');
    typeInto(input, '从当前进度继续');
    await nextTick();
    buttonByText(el, '发送')!.click();
    await vi.waitFor(() => { expect(sendAgentMessage).toHaveBeenCalledWith('从当前进度继续'); });
    app.unmount();
  });

  it('进行中按 Ctrl+Enter 不发送', async () => {
    setTask('running');
    const { app, el } = await mountPage();
    const input = chatInput(el);
    typeInto(input, '循环还在跑时不应发出');
    await nextTick();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    await nextTick();
    expect(sendAgentMessage).not.toHaveBeenCalled();
    expect(buttonByText(el, '停止')).not.toBeUndefined();
    app.unmount();
  });

  it('任务状态陈旧为 paused 但会话流显示循环在跑时，仍提供停止', async () => {
    setTask();
    const { app, el } = await mountPage();
    try {
      expect(buttonByText(el, '停止')).toBeUndefined();

      // UI 发起的循环运行期间 envelope 不刷新，task.status 停留在陈旧的 paused；
      // 会话流的运行标志才是实时信号，停止按钮必须据它显示。
      mockSessions = [{
        sessionId: 'sess-1',
        chatId: 'chat-a',
        status: 'running',
        currentStageIndex: 0,
        currentTurnInStage: 0,
        totalTurnsCompleted: 0,
        maxStages: 6,
        maxDurationMs: 600_000,
        startedAt: Date.now(),
        outlines: [],
        turnLogs: [],
      }];
      notifyMockSessions();
      await nextTick();
      const stop = buttonByText(el, '停止');
      expect(stop).not.toBeUndefined();
      expect(buttonByText(el, '发送')).toBeUndefined();
      stop!.click();
      await nextTick();
      expect(stopTask).toHaveBeenCalledOnce();
    } finally {
      app.unmount();
      mockSessions = [];
    }
  });

  it('运行中与等待宿主正文时都只显示停止，并在聊天切换后刷新', async () => {
    setTask('running');
    const running = await mountPage();
    expect(buttonByText(running.el, '发送')).toBeUndefined();
    buttonByText(running.el, '停止')!.click();
    await nextTick();
    expect(stopTask).toHaveBeenCalledOnce();
    running.app.unmount();

    setTask('running', true);
    const { app, el } = await mountPage();
    expect(el.textContent).toContain('点「停止」会同时打断 Agent 和酒馆生成');
    expect(buttonByText(el, '停止')).not.toBeUndefined();
    expect(buttonByText(el, '发送')).toBeUndefined();
    expect(buttonByText(el, '继续当前轮次')).toBeUndefined();
    chatTick.value += 1;
    await nextTick();
    expect(refresh).toHaveBeenCalledOnce();
    app.unmount();
  });

  it('聊天切换会清空未发送消息并重载资料草稿', async () => {
    setTask();
    const { app, el } = await mountPage();
    const input = chatInput(el);
    typeInto(input, '只属于 A 的未发送消息');
    await nextTick();
    materialsReload.mockClear();

    currentChatIdentity = 'chat-b';
    chatTick.value += 1;
    await nextTick();

    expect(input.value).toBe('');
    expect(materialsReload).toHaveBeenCalledOnce();
    app.unmount();
  });

  it('切到 B 后迟到的 A 设置结果不能回写，B 自己的设置仍可加载', async () => {
    setTask();
    setSettings();
    const { app, el } = await mountPage();
    expect(el.textContent).toContain('大纲产出后先预览再执行');

    currentChatIdentity = 'chat-b';
    chatTick.value += 1;
    await nextTick();
    settingsIdentity.value = 'chat-a';
    settings.value = { ...settings.value!, loopTags: 'A-late' };
    await nextTick();

    expect(el.textContent).not.toContain('大纲产出后先预览再执行');

    settingsIdentity.value = 'chat-b';
    settings.value = { ...settings.value!, loopTags: 'B-current' };
    await nextTick();
    expect(el.textContent).toContain('大纲产出后先预览再执行');
    app.unmount();
  });

  it('楼层被删除后会话流按现存楼层重灌、任务状态刷新，且不丢运行标记', async () => {
    // 模拟两轮持久会话记录；随后用户删掉第 2 轮对应的楼层。
    const log1 = { stageIndex: 0, turnIndex: 0, instruction: '第一轮', generatedSummary: '第一轮的规划', timestamp: 1 };
    const log2 = { stageIndex: 0, turnIndex: 1, instruction: '第二轮', generatedSummary: '被删楼层上的规划', timestamp: 2 };
    const makeSession = (status: string, turnLogs: any[]) => [{
      sessionId: 'sess-1',
      chatId: 'chat-a',
      status,
      currentStageIndex: 0,
      currentTurnInStage: turnLogs.length,
      totalTurnsCompleted: turnLogs.length,
      maxStages: 6,
      maxDurationMs: 600_000,
      startedAt: 1,
      outlines: [],
      turnLogs,
    }];
    mockSessions = makeSession('paused', [log1, log2]);
    setTask();
    const { app, el } = await mountPage();
    try {
      // 挂载时从会话记录回灌：两轮规划都在；随后 Agent 开始跑并实时追加记录。
      expect(el.textContent).toContain('第一轮的规划');
      expect(el.textContent).toContain('被删楼层上的规划');
      mockSessions = makeSession('running', [
        log1,
        log2,
        { stageIndex: 0, turnIndex: 2, instruction: '第三轮', generatedSummary: '只存在于内存里的思考', timestamp: 3 },
      ]);
      notifyMockSessions();
      await nextTick();
      expect(buttonByText(el, '停止')).not.toBeUndefined();

      mockSessions = makeSession('running', [log1]);
      chatMutationTick.value += 1;
      await nextTick();

      // 会话流跟着楼层回退：被删楼层上的记录消失，内存里的记录也被现存楼层的持久记录取代，并给出说明。
      expect(el.textContent).toContain('第一轮的规划');
      expect(el.textContent).not.toContain('被删楼层上的规划');
      expect(el.textContent).not.toContain('只存在于内存里的思考');
      expect(el.textContent).toContain('楼层已变化，会话已按现存楼层重新加载');
      // 任务进度按现存楼层重读；运行标记保留，停止按钮不能因为重灌而消失。
      expect(refresh).toHaveBeenCalledOnce();
      expect(buttonByText(el, '停止')).not.toBeUndefined();
    } finally {
      app.unmount();
      mockSessions = [];
    }
  });

  it('资料面板结构化展示当前大纲，保留 JSON 草稿保护、保存与清空确认', async () => {
    setTask();
    const { app, el } = await mountPage();
    expect(el.textContent).toContain('已有资料');
    expect(el.textContent).toContain('第 1 阶段：逃离计划');
    expect(el.textContent).toContain('阶段目标：让主角找到出口');
    expect(el.textContent).toContain('起伏型');
    expect(el.textContent).toContain('职责：发展');
    expect(el.textContent).toContain('故事时间目标：三日内');
    expect(el.textContent).toContain('完成 2 / 4 轮 · 剩余 2 轮');
    expect(el.textContent).toContain('所属 active 卷：[VOL-01]「禁区试探」');
    expect(el.textContent).toContain('摸清出口守卫');
    expect(el.textContent).toContain('功能：世界日常');
    expect(el.textContent).toContain('主线：停驻');
    expect(el.textContent).toContain('时间：数日 · 取得钥匙后的第三日');
    expect(el.textContent).toContain('当前执行');
    expect(el.querySelectorAll('.ub-cm__turns > li.is-done')).toHaveLength(2);
    expect(el.querySelectorAll('.ub-cm__turns > li.is-current')).toHaveLength(1);
    expect(el.querySelectorAll('.ub-cm__turns > li.is-planned')).toHaveLength(1);
    expect(el.textContent).toContain('第 0 阶段');
    expect(el.textContent).not.toContain('最终试探');
    const historyStage = el.querySelector<HTMLDetailsElement>('.ub-cm__history')!;
    expect(historyStage.open).toBe(false);
    historyStage.open = true;
    historyStage.dispatchEvent(new Event('toggle'));
    await nextTick();
    expect(el.textContent).toContain('最终试探');
    expect(el.textContent).toContain('旧 revision（1）');

    const outlineJson = el.querySelector<HTMLElement>('.ub-jde')!;
    expect(outlineJson.querySelector('textarea')).toBeNull();
    outlineJson.querySelector<HTMLButtonElement>('.ub-jde__toggle')!.click();
    await nextTick();
    const outlineTextarea = outlineJson.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(JSON.parse(outlineTextarea.value).title).toBe('逃离计划');
    // 未改动时保存按钮禁用，避免无意义写盘推进 revision。
    expect(buttonByText(el, '保存大纲')!.disabled).toBe(true);

    const editedOutline = JSON.parse(outlineTextarea.value);
    editedOutline.title = '逃离计划 v2';
    editedOutline.nodes[1].turns[0] = { ...editedOutline.nodes[1].turns[0], function: 'payoff', mainlineDelta: 'step', timeAdvance: 'days', timeAnchor: '第二日清晨' };
    typeInto(outlineTextarea, JSON.stringify(editedOutline));
    await nextTick();
    buttonByText(el, '保存大纲')!.click();
    await nextTick();
    expect(saveActiveOutline).toHaveBeenCalledOnce();
    expect(saveActiveOutline.mock.calls[0][0]).toMatchObject({ title: '逃离计划 v2' });
    expect(saveActiveOutline.mock.calls[0][0].nodes[1].turns[0]).toMatchObject({
      function: 'payoff', mainlineDelta: 'step', timeAdvance: 'days', timeAnchor: '第二日清晨',
    });
    // 保存时带上编辑底稿的 revision
    expect(saveActiveOutline.mock.calls[0][1]).toEqual({ stageId: 'stage-1', revision: 2 });

    // 编辑期间权威大纲换了 revision：保留草稿但标记底稿过期，拒绝保存
    typeInto(outlineTextarea, JSON.stringify({ ...editedOutline, title: '逃离计划 v3' }));
    await nextTick();
    activeRevision.value = { ...activeRevision.value, revision: 3, outline: { ...activeRevision.value.outline, title: '外部 revision' } };
    await nextTick();
    expect(JSON.parse(outlineTextarea.value).title).toBe('逃离计划 v3');
    expect(el.textContent).toContain('底稿已过期');
    buttonByText(el, '保存大纲')!.click();
    await nextTick();
    expect(saveActiveOutline).toHaveBeenCalledOnce();

    // JSON 写坏时就地报错，不派发给领域层。
    typeInto(outlineTextarea, '{不是 JSON');
    await nextTick();
    buttonByText(el, '保存大纲')!.click();
    await nextTick();
    expect(saveActiveOutline).toHaveBeenCalledOnce();
    expect(el.textContent).toContain('大纲 JSON 无法解析');

    buttonByText(el, '一键清空')!.click();
    await nextTick();
    expect(clearData).not.toHaveBeenCalled();
    expect(el.textContent).toContain('小说正文楼层不受影响');
    buttonByText(el, '确认清空')!.click();
    await nextTick();
    expect(clearData).toHaveBeenCalledOnce();
    app.unmount();
  });

  it('故事总纲卷数：切换档位即保存，自定义档校验卷数并暴露输入框', async () => {
    vi.useFakeTimers();
    try {
      setSettings();
      setTask();
      const { app, el } = await mountPage();
      expect(el.textContent).toContain('故事总纲卷数');

      const volumeSelect = el.querySelectorAll<HTMLSelectElement>('select')[1];
      volumeSelect.value = 'long';
      volumeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await nextTick();
      await vi.advanceTimersByTimeAsync(900);
      expect(saveSettings).toHaveBeenCalledOnce();
      expect(saveSettings.mock.calls[0][0]).toMatchObject({ storyArcVolumePlan: 'long', customStoryArcVolumeCount: null });

      // 切到自定义：卷数输入框以数字默认值（12）渲染（数字 UbInput 不接收
      // null），自动保存随即落盘该默认值；随后手改仍按整数范围校验保存。
      volumeSelect.value = 'custom';
      volumeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await nextTick();
      await vi.advanceTimersByTimeAsync(900);
      expect(saveSettings).toHaveBeenCalledTimes(2);
      expect(saveSettings.mock.calls[1][0]).toMatchObject({ storyArcVolumePlan: 'custom', customStoryArcVolumeCount: 12 });
      const volumeInput = Array.from(el.querySelectorAll<HTMLInputElement>('input[type="number"]')).find(input => input.min === '1' && input.max === '50')!;
      expect(volumeInput.value).toBe('12');
      volumeInput.value = '16';
      volumeInput.dispatchEvent(new Event('input', { bubbles: true }));
      await nextTick();
      await vi.advanceTimersByTimeAsync(900);
      expect(saveSettings).toHaveBeenCalledTimes(3);
      expect(saveSettings.mock.calls[2][0]).toMatchObject({ storyArcVolumePlan: 'custom', customStoryArcVolumeCount: 16 });
      app.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('Agent 规划占用时保存返回 busy：显示排队提示并自动重试，落盘后提示消失', async () => {
    vi.useFakeTimers();
    try {
      setSettings();
      setTask('running');
      saveSettings.mockResolvedValueOnce('busy' as any);
      const { app, el } = await mountPage();

      const stageSizeSelect = el.querySelector<HTMLSelectElement>('select')!;
      stageSizeSelect.value = 'short';
      stageSizeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await nextTick();
      await vi.advanceTimersByTimeAsync(900);
      expect(saveSettings).toHaveBeenCalledOnce();
      expect(el.textContent).toContain('将在本轮空档自动保存');

      // 第二次重试默认返回 'saved'：改动落盘，排队提示清除。
      await vi.advanceTimersByTimeAsync(900);
      expect(saveSettings).toHaveBeenCalledTimes(2);
      await nextTick();
      expect(el.textContent).not.toContain('将在本轮空档自动保存');
      app.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('网页检索 TT 通道守卫：不可行通道保存即拦并提示，修正为 SearXNG+实例地址后放行', async () => {
    vi.useFakeTimers();
    try {
      const triggerSave = async (el: Element) => {
        const stageSizeSelect = el.querySelector<HTMLSelectElement>('select')!;
        stageSizeSelect.value = stageSizeSelect.value === 'short' ? 'standard' : 'short';
        stageSizeSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await nextTick();
        await vi.advanceTimersByTimeAsync(900);
      };

      // 回退：启用后仍选 DuckDuckGo（需酒馆转发，TT 无路由）→ 保存被拦。
      setSettings();
      setTask();
      settings.value.webResearch.enabled = true;
      settings.value.webResearch.searchProvider = 'duckduckgo';
      const first = await mountPage();
      await triggerSave(first.el);
      expect(saveSettings).not.toHaveBeenCalled();
      expect(first.el.textContent).toContain('TT 无法出网');
      first.app.unmount();

      // 回退：百度百科勾选（需酒馆转发，TT 无路由）→ 保存被拦。
      setSettings();
      setTask();
      settings.value.webResearch.enabled = true;
      settings.value.webResearch.searchProvider = 'searxng';
      settings.value.webResearch.searxngBaseUrl = 'https://searx.example.org';
      settings.value.webResearch.sources.baidu = true;
      const second = await mountPage();
      await triggerSave(second.el);
      expect(saveSettings).not.toHaveBeenCalled();
      expect(second.el.textContent).toContain('百度百科需要酒馆服务器转发');
      second.app.unmount();

      // 恢复：SearXNG + 实例地址 → 放行落盘。
      setSettings();
      setTask();
      settings.value.webResearch.enabled = true;
      settings.value.webResearch.searchProvider = 'searxng';
      settings.value.webResearch.searxngBaseUrl = 'https://searx.example.org';
      const third = await mountPage();
      await triggerSave(third.el);
      expect(saveSettings).toHaveBeenCalledOnce();
      expect(saveSettings.mock.calls[0][0]).toMatchObject({
        webResearch: { enabled: true, searchProvider: 'searxng', searxngBaseUrl: 'https://searx.example.org' },
      });
      third.app.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('正文最低 token 数：输入框在位且含 0=关闭说明，非法值拦保存、0 放行', async () => {
    vi.useFakeTimers();
    try {
      const triggerSave = async (el: Element) => {
        const stageSizeSelect = el.querySelector<HTMLSelectElement>('select')!;
        stageSizeSelect.value = stageSizeSelect.value === 'short' ? 'standard' : 'short';
        stageSizeSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await nextTick();
        await vi.advanceTimersByTimeAsync(900);
      };

      // 回退：负数 → 保存被拦并提示。
      setSettings();
      setTask();
      settings.value.minGenerationTokens = -1;
      const first = await mountPage();
      await expandAllGroups(first.el);
      expect(first.el.textContent).toContain('正文最低 token 数');
      expect(first.el.textContent).toContain('0 为不检查');
      await triggerSave(first.el);
      expect(saveSettings).not.toHaveBeenCalled();
      expect(first.el.textContent).toContain('续写设置中的数值不能低于允许范围');
      first.app.unmount();

      // 恢复：0=关闭 → 放行落盘。
      setSettings();
      setTask();
      settings.value.minGenerationTokens = 0;
      const second = await mountPage();
      await triggerSave(second.el);
      expect(saveSettings).toHaveBeenCalledOnce();
      expect(saveSettings.mock.calls[0][0]).toMatchObject({ minGenerationTokens: 0 });
      second.app.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('续写用户要求逐条输入后转换为既有 JSON 字符串数组草稿，保存失败时仍保留标签', async () => {
    setTask();
    materialsSnapshot.value = { ...materialsSnapshot.value, userRequirements: ['旧要求'], revisions: { ...materialsSnapshot.value.revisions, userRequirements: 0 } };
    requirementModule.draft = JSON.stringify(['旧要求']);
    const { el } = await mountPage();
    const tab = Array.from(el.querySelectorAll<HTMLButtonElement>('.ub-cm__bar .ub-seg__item'))
      .find(item => item.textContent?.trim() === '用户要求')!;
    tab.click();
    await nextTick();
    expect(el.querySelector<HTMLTextAreaElement>('.ub-cm__reqs textarea')?.value).toBe('旧要求');
    buttonByText(el, '新增标签')!.click();
    await nextTick();
    const second = el.querySelectorAll<HTMLTextAreaElement>('.ub-cm__reqs textarea')[1]!;
    typeInto(second, '第二条要求');
    await nextTick();
    expect(materialsUpdateDraft).toHaveBeenLastCalledWith('userRequirements', JSON.stringify(['旧要求', '第二条要求'], null, 2));
    buttonByText(el, '保存用户要求')!.click();
    await nextTick();
    expect(materialsSave).toHaveBeenCalledWith('userRequirements');
    expect(el.querySelectorAll<HTMLTextAreaElement>('.ub-cm__reqs textarea')[1]?.value).toBe('第二条要求');
    expect(requirementModule.dirty).toBe(true);
  });
});

  it('倒计时时钟只在存在 deadlineAt 时启动：无任务时 1s 心跳不产生定时器', async () => {
    vi.useFakeTimers();
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    try {
      // 无任务（deadlineAt 为 undefined）：整页没有任何依赖时钟的读数，不该有心跳。
      const { app, el } = await mountPage();
      expect(el.textContent).toContain('倒计时 未设置');

      await vi.advanceTimersByTimeAsync(1_000);

      expect(intervalSpy).not.toHaveBeenCalled();
      expect(el.textContent).toContain('倒计时 未设置');
      app.unmount();
    } finally {
      intervalSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('倒计时时钟：有 deadlineAt 时每秒推进读数，deadline 消失后心跳停摆', async () => {
    vi.useFakeTimers();
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    try {
      setTask();
      task.value.deadlineAt = Date.now() + 5_000;
      const { app, el } = await mountPage();
      expect(el.textContent).toContain('倒计时 00:00:05');
      expect(intervalSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_000);
      await nextTick();
      expect(el.textContent).toContain('倒计时 00:00:04');

      await vi.advanceTimersByTimeAsync(2_000);
      await nextTick();
      expect(el.textContent).toContain('倒计时 00:00:02');

      // 任务被清空（切聊天/结束）后不再有心跳：继续推进时间读数保持不变。
      task.value = null;
      await nextTick();
      await vi.advanceTimersByTimeAsync(3_000);
      await nextTick();
      expect(el.textContent).toContain('倒计时 未设置');
      expect(intervalSpy).toHaveBeenCalledTimes(1);

      // 卸载后不留悬挂定时器。
      app.unmount();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      intervalSpy.mockRestore();
      vi.useRealTimers();
    }
  });

describe('ContinuationPage 设置自动保存（R10B-01）', () => {
  it('自动保存在途期间的新修改不会被保存完成后的草稿重建冲掉，并会再保存一次', async () => {
    vi.useFakeTimers();
    try {
      setSettings();
      setTask();
      let release: (() => void) | null = null;
      saveSettings.mockImplementationOnce(async (candidate: any) => {
        await new Promise<void>(resolve => { release = resolve; });
        // runtime.saveSettings 成功后 refresh()：runtime.settings 换成持久化结果
        settings.value = JSON.parse(JSON.stringify(candidate));
        return 'saved' as const;
      });
      const { app, el } = await mountPage();
      const selects = () => el.querySelectorAll<HTMLSelectElement>('select');
      selects()[0].value = 'short';
      selects()[0].dispatchEvent(new Event('change', { bubbles: true }));
      await nextTick();
      await vi.advanceTimersByTimeAsync(900);
      expect(saveSettings).toHaveBeenCalledTimes(1);

      // 第一次保存还在途：用户继续修改
      selects()[1].value = 'long';
      selects()[1].dispatchEvent(new Event('change', { bubbles: true }));
      await nextTick();

      release!();
      await vi.advanceTimersByTimeAsync(0);
      await nextTick();
      expect(selects()[1].value).toBe('long');

      await vi.advanceTimersByTimeAsync(2000);
      await nextTick();
      expect(selects()[1].value).toBe('long');
      expect(saveSettings.mock.calls.some((call: any[]) => call[0].storyArcVolumePlan === 'long')).toBe(true);
      app.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('useContinuationRuntime restorePromptDefault kind mapping', () => {
  it('maps ContinuationPromptKind values cleanly to agentPrompts keys', async () => {
    const actual = await vi.importActual<typeof import('../../src/presentation-v2/composables/useContinuationRuntime')>(
      '../../src/presentation-v2/composables/useContinuationRuntime',
    );
    const rt = actual.useContinuationRuntime();
    const customSeg = [{ role: 'system', content: 'CUSTOM_OVERRIDE', deletable: false }];
    const base = JSON.parse(JSON.stringify(rt.settings.value)) as typeof rt.settings.value;
    base.outlinePrompt = customSeg;
    for (const key of actual.CONTINUATION_AGENT_PROMPT_KEYS_UI) {
      base.agentPrompts[key] = customSeg;
    }

    expect(rt.restorePromptDefault(base, 'outline').outlinePrompt[0]?.content).not.toBe('CUSTOM_OVERRIDE');
    expect(rt.restorePromptDefault(base, 'agent_main').agentPrompts.main[0]?.content).not.toBe('CUSTOM_OVERRIDE');
    expect(rt.restorePromptDefault(base, 'agent_arc').agentPrompts.arcArchitect[0]?.content).not.toBe('CUSTOM_OVERRIDE');
    expect(rt.restorePromptDefault(base, 'agent_maintainer').agentPrompts.maintainer[0]?.content).not.toBe('CUSTOM_OVERRIDE');
    expect(rt.restorePromptDefault(base, 'agent_mainline').agentPrompts.mainlinePlanner[0]?.content).not.toBe('CUSTOM_OVERRIDE');
    expect(rt.restorePromptDefault(base, 'agent_beat').agentPrompts.beatPlanner[0]?.content).not.toBe('CUSTOM_OVERRIDE');
    expect(rt.restorePromptDefault(base, 'agent_reviewer').agentPrompts.reviewer[0]?.content).not.toBe('CUSTOM_OVERRIDE');
    expect(rt.restorePromptDefault(base, 'agent_final_reviewer').agentPrompts.finalReviewer[0]?.content).not.toBe('CUSTOM_OVERRIDE');
    expect(rt.restorePromptDefault(base, 'agent_instruction_composer').agentPrompts.instructionComposer[0]?.content).not.toBe('CUSTOM_OVERRIDE');
    expect(rt.restorePromptDefault(base, 'agent_web_researcher').agentPrompts.webResearcher[0]?.content).not.toBe('CUSTOM_OVERRIDE');
    expect(rt.restorePromptDefault(base, 'agent_requirements_maintainer').agentPrompts.requirementsMaintainer[0]?.content).not.toBe('CUSTOM_OVERRIDE');

    // Ensure restoring one key does not overwrite unrelated keys
    const onlyMain = rt.restorePromptDefault(base, 'agent_main');
    expect(onlyMain.agentPrompts.main[0]?.content).not.toBe('CUSTOM_OVERRIDE');
    expect(onlyMain.agentPrompts.arcArchitect[0]?.content).toBe('CUSTOM_OVERRIDE');
  });
});
