import { beforeEach, describe, expect, it, vi } from 'vitest';

import { FirstFloorContinuationStore_ACU } from '../../../src/service/continuation/continuation-store';
import { ContinuationOrchestrator_ACU } from '../../../src/service/continuation/continuation-orchestrator';
import { buildDefaultContinuationSettings_ACU } from '../../../src/service/continuation/defaults';
import { ContinuationValidationError_ACU, createContinuationError_ACU } from '../../../src/service/continuation/model';
import { countAiModelOutputFloors_ACU } from '../../../src/shared/ai-floor';
import { hostMessageFingerprint_ACU } from '../../../src/service/continuation/host-retry-mode';
import { getChatArray_ACU } from '../../../src/data/gateways/chat-gateway';
import { _set_SillyTavern_API_ACU } from '../../../src/shared/host-api';

const pacingAt = (index: number) => (index % 3 === 0 ? 'setup' : 'pressure') as 'setup' | 'pressure';

const outline = {
  schemaVersion: 1 as const,
  title: '阶段',
  goal: '目标',
  tempo: 'mixed' as const,
  role: 'development' as const,
  totalTurns: 6,
  nodes: [{ id: 'node-1', title: '节点', goal: '节点目标', suggestedTurns: 6, turns: Array.from({ length: 6 }, (_, index) => ({
    id: `turn-${index + 1}`,
    goal: `轮次 ${index + 1}`,
    pacing: pacingAt(index),
    function: pacingAt(index) === 'setup' ? 'transition' as const : 'conflict' as const,
    mainlineDelta: pacingAt(index) === 'setup' ? 'hold' as const : 'step' as const,
    timeAdvance: pacingAt(index) === 'setup' ? 'same_day' as const : 'continuous' as const,
  })) }],
};

function createOrchestrator(options: { preview?: boolean; planner?: ReturnType<typeof vi.fn>; hasLiveHostClaim?: () => boolean; invalidateHostClaim?: (chatIdentity: string) => void; stopHostGeneration?: (chatIdentity: string) => void; conversation?: ReturnType<typeof vi.fn>; onSettingsReplaced?: ReturnType<typeof vi.fn> } = {}) {
  const planner = options.planner ?? vi.fn().mockResolvedValue({ outline, attempts: 1, requiresReview: !!options.preview, apiPreset: { presetName: 'preset-a', source: 'fixed', reason: 'fixed_preset' } });
  let sequence = 0;
  const store = new FirstFloorContinuationStore_ACU();
  const executionEngine = {
    prepareCurrentTurnInstruction: vi.fn().mockImplementation(async (_isLeaseCurrent: unknown, applyOutline: (instruction: string) => Promise<{ requiresReview: boolean; stopped: string | null }>) => {
      const task = store.readPersisted()?.activeTask;
      const stage = task?.activeStageId ? task.stages.find(item => item.stageId === task.activeStageId) : null;
      if (!stage || stage.status === 'completed') {
        const result = await applyOutline('按当前要求规划大纲');
        if (result.stopped) {
          throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_TASK_STATE_INVALID', 'agent_loop', '任务已停止', false, { stopped: result.stopped }));
        }
        if (result.requiresReview) {
          throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_AGENT_OUTLINE_REPLANNED', 'agent_loop', '新大纲等待确认', false));
        }
      }
      return { identity: {}, instruction: { instruction: '发送文本', attempts: 1 } };
    }),
  };
  const appendAgentConversation = options.conversation ?? vi.fn(async () => true);
  const clearAgentModules = vi.fn(async () => true);
  const clearAgentConversation = vi.fn(async () => true);
  const orchestrator = new ContinuationOrchestrator_ACU({
    store, planner: { plan: planner } as any, executionEngine: executionEngine as any,
    getChatIdentity: () => 'chat-a', now: () => 1_000, allocateId: prefix => `${prefix}-${++sequence}`,
    readChronicleSnapshot: vi.fn().mockResolvedValue({ count: 3, range: { first: 'AM1', last: 'AM3' } }),
    createOutlineResolvers: () => ({}),
    appendAgentConversation, clearAgentModules, clearAgentConversation,
    ...(options.hasLiveHostClaim ? { hasLiveHostClaim: options.hasLiveHostClaim } : {}),
    ...(options.invalidateHostClaim ? { invalidateHostClaim: options.invalidateHostClaim } : {}),
    ...(options.stopHostGeneration ? { stopHostGeneration: options.stopHostGeneration } : {}),
    ...(options.onSettingsReplaced ? { onSettingsReplaced: options.onSettingsReplaced } : {}),
  });
  return { orchestrator, planner, store, executionEngine, appendAgentConversation, clearAgentModules, clearAgentConversation };
}

async function recordPendingHostTurn(orchestrator: ContinuationOrchestrator_ACU, identity: any): Promise<void> {
  const chat = getChatArray_ACU();
  let instructionIndex = chat.length - 1;
  for (let index = chat.length - 1; index >= 0; index -= 1) {
    if (chat[index]?.is_user === true) {
      instructionIndex = index;
      break;
    }
  }
  const instruction = chat[instructionIndex] ?? {};
  await orchestrator.recordHostTurn({
    identity,
    capture: {
      capturedAt: 1_000,
      capturedChatLength: chat.length,
      capturedAiFloorCount: countAiModelOutputFloors_ACU(chat),
      generationSeq: 1,
      instructionIndex,
      instructionFingerprint: hostMessageFingerprint_ACU(instruction),
    },
  });
}

async function confirmTurns(orchestrator: ContinuationOrchestrator_ACU, store: FirstFloorContinuationStore_ACU, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    const before = store.readPersisted()!.activeTask!;
    if (before.status === 'paused' && before.stopReason === null) await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages.find(item => item.stageId === task.activeStageId)!;
    const revision = stage.revisions.find(item => item.revision === stage.activeRevision)!;
    const node = revision.outline.nodes[stage.activeNodeIndex];
    const turn = node.turns[stage.activeTurnIndex];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: stage.activeRevision, nodeId: node.id, turnId: turn.id, attemptId: `attempt-${index}` };
    await recordPendingHostTurn(orchestrator, identity);
    await orchestrator.confirmCurrentTurn(identity);
  }
}

async function expectCode(action: () => Promise<unknown>, code: string) {
  try { await action(); } catch (error) {
    expect(error).toBeInstanceOf(ContinuationValidationError_ACU);
    expect((error as ContinuationValidationError_ACU).error.code).toBe(code);
    return;
  }
  throw new Error(`Expected ${code}`);
}

describe('ContinuationOrchestrator_ACU', () => {
  beforeEach(() => _set_SillyTavern_API_ACU({ chat: [{ is_user: true, mes: '测试指令' }], chatId: 'chat-a', getCurrentChatId: () => 'chat-a', saveChat: vi.fn().mockResolvedValue(undefined) } as any));

  it('creates the task instantly without planning; the agent-driven continue creates the frozen first stage', async () => {
    const { orchestrator, store, planner } = createOrchestrator();
    const created = await orchestrator.createTask({ originInstruction: '  推进剧情  ' });
    expect(planner).not.toHaveBeenCalled();
    expect(created.task).toMatchObject({ originInstruction: '推进剧情', status: 'paused', runStageCount: 0, activeStageId: null });
    expect(created.task.stages).toEqual([]);

    await orchestrator.continueTask();
    expect(planner).toHaveBeenCalledTimes(1);
    const task = store.readPersisted()!.activeTask!;
    expect(task.runStageCount).toBe(1);
    expect(task.stages[0]).toMatchObject({ status: 'running', activeRevision: 1 });
    expect(task.stages[0].revisions[0].frozen).toBe(true);
    expect(task.stages[0].revisions[0].replanInstruction).toBe('按当前要求规划大纲');
  });

  it('persists replacement settings through the first-floor transaction, including while the task is running', async () => {
    const { orchestrator, store } = createOrchestrator();
    const settings = { ...buildDefaultContinuationSettings_ACU(), loopTags: 'required-tag', internalAiRetryLimit: 0 };

    await expect(orchestrator.replaceSettings({ settings })).resolves.toMatchObject({ settings });
    expect(store.readPersisted()).toMatchObject({ settings });

    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    expect(store.readPersisted()!.activeTask!.status).toBe('running');
    const updated = { ...settings, agentHistoryTokenBudget: 12000 };
    await expect(orchestrator.replaceSettings({ settings: updated })).resolves.toMatchObject({ settings: updated });
    expect(store.readPersisted()!.settings.agentHistoryTokenBudget).toBe(12000);
    expect(store.readPersisted()!.activeTask!.status).toBe('running');
  });

  it('pending 评估使用发送时设置快照，不读取之后的设置修改', async () => {
    const { orchestrator, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-settings-snapshot' };
    await recordPendingHostTurn(orchestrator, identity);
    const before = orchestrator.readPendingHostTurn()!;
    const changed = { ...before.settings, loopTags: '<new>', minGenerationTokens: 999, generationRetryLimit: 9 };
    await orchestrator.replaceSettings({ settings: changed });
    const after = orchestrator.readPendingHostTurn()!;
    expect(after.settings).toEqual(before.settings);
  });

  it('keeps preview revisions mutable until acceptance and rejects blank task input', async () => {
    const { orchestrator, store } = createOrchestrator({ preview: true });
    await expectCode(() => orchestrator.createTask({ originInstruction: '   ' }), 'CONTINUATION_ORIGIN_INSTRUCTION_EMPTY');
    await orchestrator.createTask({ originInstruction: '推进剧情' });

    const waiting = await orchestrator.continueTask();
    expect(waiting.task).toMatchObject({ status: 'awaiting_outline_review', lastError: null });
    expect('preparedTurn' in waiting && waiting.preparedTurn).toBeFalsy();
    const preview = store.readPersisted()!.activeTask!;
    expect(preview.status).toBe('awaiting_outline_review');
    expect(preview.stages[0].revisions[0].frozen).toBe(false);

    const accepted = await orchestrator.acceptOutline();
    expect(accepted.task).toMatchObject({ status: 'paused' });
    expect(accepted.task.stages[0].revisions[0].frozen).toBe(true);
    expect(store.readPersisted()?.activeTask?.status).toBe('paused');
  });

  it('收到大纲待确认错误但任务并未进入等待确认时，仍按失败暂停并抛出', async () => {
    const { orchestrator, executionEngine, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    executionEngine.prepareCurrentTurnInstruction.mockImplementationOnce(async () => {
      throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_AGENT_OUTLINE_REPLANNED', 'agent_loop', '新大纲等待确认', false));
    });

    await expectCode(() => orchestrator.continueTask(), 'CONTINUATION_AGENT_OUTLINE_REPLANNED');
    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'paused', lastError: { code: 'CONTINUATION_AGENT_OUTLINE_REPLANNED' } });
  });

  it('sets one persistent deadline on continue and never calls the engine after it expires', async () => {
    let now = 1_000;
    const { orchestrator, executionEngine, store } = createOrchestrator();
    (orchestrator as any).dependencies.now = () => now;
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    const stored = store.readPersisted()!;
    stored.settings = { ...buildDefaultContinuationSettings_ACU(), totalDurationMinutes: 1 };
    await store.replaceAtomically(stored, { chatIdentity: 'chat-a' });
    await orchestrator.continueTask();
    expect(executionEngine.prepareCurrentTurnInstruction).toHaveBeenCalledTimes(1);
    now = 61_001;
    const result = await orchestrator.continueTask();
    expect(result.task.stopReason).toBe('duration_reached');
    expect(executionEngine.prepareCurrentTurnInstruction).toHaveBeenCalledTimes(1);
  });

  it('deadline 已过时 retryCurrentTurn 不得重发宿主生成', async () => {
    let now = 1_000;
    const { orchestrator, store } = createOrchestrator();
    (orchestrator as any).dependencies.now = () => now;
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    const stored = store.readPersisted()!;
    stored.settings = { ...stored.settings, totalDurationMinutes: 1 };
    await store.replaceAtomically(stored, { chatIdentity: 'chat-a' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-deadline-retry' };
    await recordPendingHostTurn(orchestrator, identity);
    await orchestrator.rejectHostTurnForMissingTags({ identity, messageIndex: 1 });
    now = 61_001;

    const result = await orchestrator.retryCurrentTurn();
    expect(result.retryHostGeneration).not.toBe(true);
    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'paused', stopReason: 'duration_reached' });
  });

  it('规划完成后跨过 deadline 不得再把 prepared turn 交给宿主', async () => {
    let now = 1_000;
    const { orchestrator, store, executionEngine } = createOrchestrator();
    (orchestrator as any).dependencies.now = () => now;
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    const stored = store.readPersisted()!;
    stored.settings = { ...stored.settings, totalDurationMinutes: 1 };
    await store.replaceAtomically(stored, { chatIdentity: 'chat-a' });
    let resolvePrepared!: (value: any) => void;
    executionEngine.prepareCurrentTurnInstruction = vi.fn(() => new Promise(resolve => { resolvePrepared = resolve; }));

    const running = orchestrator.continueTask();
    await vi.waitFor(() => { expect(executionEngine.prepareCurrentTurnInstruction).toHaveBeenCalledOnce(); });
    now = 61_001;
    resolvePrepared({ identity: {}, instruction: { instruction: '过期文本', attempts: 1 } });
    const result = await running;

    expect(result.preparedTurn).toBeUndefined();
    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'paused', stopReason: 'duration_reached' });
  });

  it('deadline watchdog 在没有后续用户动作时也会自动停止', async () => {
    vi.useFakeTimers();
    try {
      let now = 1_000;
      const { orchestrator, store } = createOrchestrator();
      (orchestrator as any).dependencies.now = () => now;
      await orchestrator.createTask({ originInstruction: '推进剧情' });
      const stored = store.readPersisted()!;
      stored.settings = { ...stored.settings, totalDurationMinutes: 1 };
      await store.replaceAtomically(stored, { chatIdentity: 'chat-a' });
      await orchestrator.continueTask();
      now = 61_001;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'paused', stopReason: 'duration_reached' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens a new duration window from a user message without rebuilding the current stage', async () => {
    let now = 1_000;
    const { orchestrator, store } = createOrchestrator();
    (orchestrator as any).dependencies.now = () => now;
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    const persisted = store.readPersisted()!;
    persisted.settings = { ...persisted.settings, totalDurationMinutes: 1 };
    await store.replaceAtomically(persisted, { chatIdentity: 'chat-a' });
    await orchestrator.continueTask();
    const beforeExpiry = store.readPersisted()!.activeTask!;

    now = 61_001;
    await orchestrator.continueTask();
    const stopped = store.readPersisted()!.activeTask!;
    expect(stopped).toMatchObject({ status: 'paused', stopReason: 'duration_reached', taskId: beforeExpiry.taskId });

    const result = await orchestrator.sendAgentMessage({ text: '从当前阶段继续，但把冲突收束一些' });
    const resumed = store.readPersisted()!.activeTask!;
    expect(result).toMatchObject({ created: false, interrupted: false, disposition: 'continue_now', shouldContinue: true });
    expect(resumed).toMatchObject({
      taskId: stopped.taskId,
      status: 'paused',
      stopReason: null,
      lastError: null,
      activeStageId: stopped.activeStageId,
      runStageCount: stopped.runStageCount,
      stageBudgetBaseCount: stopped.runStageCount,
      runStartedAt: now,
      deadlineAt: now + 60_000,
    });
    expect(resumed.stages).toEqual(stopped.stages);
  });

  it('advances only a uniquely current confirmed turn and rejects the same attempt after the cursor moves', async () => {
    const { orchestrator, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-a' };
    await recordPendingHostTurn(orchestrator, identity);
    await orchestrator.confirmCurrentTurn(identity, 3);
    const afterConfirm = store.readPersisted()!.activeTask!;
    expect(afterConfirm.stages[0]).toMatchObject({ completedTurns: 1, activeNodeIndex: 0, activeTurnIndex: 1 });
    expect(afterConfirm.timeline.some(entry => entry.kind === 'turn_completed' && entry.messageIndex === 3)).toBe(true);
    await expectCode(() => orchestrator.confirmCurrentTurn(identity), 'CONTINUATION_INTERNAL_REQUEST_STALE');
  });

  it('continueTask 按仍存在的确认楼层回退硬游标，再把校正后的阶段交给 Agent', async () => {
    const { orchestrator, store, executionEngine } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-anchor' };
    await recordPendingHostTurn(orchestrator, identity);
    await orchestrator.confirmCurrentTurn(identity, 3);
    expect(store.readPersisted()!.activeTask!.stages[0].completedTurns).toBe(1);

    const persisted = store.readPersisted()!;
    _set_SillyTavern_API_ACU({ chat: [{ _qrf_continuation: persisted }], chatId: 'chat-a', getCurrentChatId: () => 'chat-a', saveChat: vi.fn().mockResolvedValue(undefined) } as any);

    executionEngine.prepareCurrentTurnInstruction.mockClear();
    await orchestrator.continueTask();
    expect(store.readPersisted()!.activeTask!.stages[0].completedTurns).toBe(0);
    expect(executionEngine.prepareCurrentTurnInstruction).toHaveBeenCalledOnce();
  });

  it('pauses at every confirmed turn boundary and exposes auto-continue eligibility', async () => {
    const { orchestrator, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    await confirmTurns(orchestrator, store, 1);

    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'paused', stopReason: null, lastError: null, pendingHostTurn: null });
    expect(orchestrator.readAutoContinueState()).toMatchObject({
      eligible: true,
      delaySeconds: 5,
      chatIdentity: 'chat-a',
      taskId: store.readPersisted()!.activeTask!.taskId,
    });
  });

  it('denies auto-continue for stopped tasks, recorded errors, and pending host turns', async () => {
    const { orchestrator, store } = createOrchestrator();
    expect(orchestrator.readAutoContinueState()).toMatchObject({ eligible: false, delaySeconds: 0 });

    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-a' };
    await recordPendingHostTurn(orchestrator, identity);
    const staleFailure = store.readPersisted()!;
    staleFailure.activeTask = {
      ...staleFailure.activeTask!,
      stopReason: 'state_invalid',
      lastError: { code: 'CONTINUATION_TASK_STATE_INVALID', message: '历史宿主归属失败', phase: 'generation_evaluate', retryable: true },
    };
    await store.replaceAtomically(staleFailure, { chatIdentity: 'chat-a' });
    expect(orchestrator.readAutoContinueState().eligible).toBe(false);

    await orchestrator.confirmCurrentTurn(identity);
    expect(store.readPersisted()!.activeTask).toMatchObject({ pendingHostTurn: null, stopReason: null, lastError: null });
    expect(orchestrator.readAutoContinueState().eligible).toBe(true);
    await orchestrator.stopTask();
    expect(orchestrator.readAutoContinueState().eligible).toBe(false);
  });

  it('pauses after the final confirmed turn; the next continue delegates the next stage outline to the agent', async () => {
    const { orchestrator, planner, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    await confirmTurns(orchestrator, store, 6);

    const completed = store.readPersisted()!.activeTask!;
    expect(planner).toHaveBeenCalledTimes(1);
    expect(completed).toMatchObject({ status: 'paused', runStageCount: 1 });
    expect(completed.stages[0].status).toBe('completed');

    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    expect(planner).toHaveBeenCalledTimes(2);
    expect(task).toMatchObject({ runStageCount: 2 });
    expect(task.stages.map(stage => stage.status)).toEqual(['completed', 'running']);
    expect(task.stages[1].revisions[0].frozen).toBe(true);
  });

  it('replans the remaining stage as an agent outline op and freezes the next revision', async () => {
    const { orchestrator, planner, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();

    const result = await orchestrator.replanRemaining({ instruction: '收束当前冲突' });
    expect(planner).toHaveBeenCalledTimes(2);
    expect(result.task).toMatchObject({ status: 'paused' });
    const stage = store.readPersisted()!.activeTask!.stages[0];
    expect(stage.activeRevision).toBe(2);
    const revision = stage.revisions.find(item => item.revision === 2)!;
    expect(revision).toMatchObject({ reason: 'manual_replan', replanInstruction: '收束当前冲突', frozen: true });
  });

  it('重规划写入口先按稳定楼层身份回退已删除的 completed prefix', async () => {
    const { orchestrator, planner, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-replan-delete' };
    const chat = getChatArray_ACU();
    chat[0].message_id = 'floor-0';
    await recordPendingHostTurn(orchestrator, identity);
    chat.push({ is_user: false, mes: '本轮正文', message_id: 'floor-1' });
    await orchestrator.confirmCurrentTurn(identity, 1);

    const persisted = store.readPersisted()!;
    persisted.activeTask!.stages[0].revisions[0].outline.nodes[0].turns[0].goal = '已完成目标';
    await store.replaceAtomically(persisted, { chatIdentity: 'chat-a' });
    chat.splice(1, 1);

    planner.mockResolvedValue({
      outline: {
        ...outline,
        nodes: [{ ...outline.nodes[0], turns: outline.nodes[0].turns.map((turn, index) => index === 0 ? { ...turn, goal: '新规划目标' } : turn) }],
      },
      attempts: 1,
      requiresReview: false,
      apiPreset: { presetName: 'preset-a', source: 'fixed', reason: 'fixed_preset' },
    } as any);

    const result = await orchestrator.replanRemaining({ instruction: '按现存楼层重规划' });
    const nextRevision = result.task.stages[0].revisions.find(item => item.revision === 2)!;
    expect(nextRevision.outline.nodes[0].turns[0].goal).toBe('新规划目标');
  });

  it('persists a host-turn identity before dispatch and rejects a mismatched attempt result', async () => {
    const { orchestrator, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-host-a' };

    await recordPendingHostTurn(orchestrator, identity);
    expect(store.readPersisted()!.activeTask!.pendingHostTurn).toMatchObject({ identity, status: 'awaiting_generation', retryCount: 0 });
    await expectCode(() => orchestrator.confirmCurrentTurn({ ...identity, attemptId: 'attempt-host-b' }), 'CONTINUATION_INTERNAL_REQUEST_STALE');
    expect(store.readPersisted()!.activeTask!.stages[0].completedTurns).toBe(0);
  });

  it('retries the current host turn with its stable attempt and pauses after the generation retry limit', async () => {
    const { orchestrator, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    const initial = store.readPersisted()!;
    initial.settings = { ...initial.settings, generationRetryLimit: 1 };
    await store.replaceAtomically(initial, { chatIdentity: 'chat-a' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-host-a' };

    await recordPendingHostTurn(orchestrator, identity);
    await orchestrator.rejectHostTurnForMissingTags({ identity, messageIndex: 1 });
    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'paused', pendingHostTurn: { retryCount: 1, status: 'retry_ready' }, lastError: { code: 'CONTINUATION_GENERATION_TAGS_MISSING' } });

    await orchestrator.continueTask();
    await recordPendingHostTurn(orchestrator, identity);
    await orchestrator.rejectHostTurnForMissingTags({ identity, messageIndex: 2 });
    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'paused', stopReason: 'generation_retry_exhausted', pendingHostTurn: { retryCount: 1, status: 'exhausted' }, lastError: { code: 'CONTINUATION_GENERATION_TAGS_MISSING', retryable: false } });

    const recoveredResult = await orchestrator.continueTask();
    const recovered = store.readPersisted()!.activeTask!;
    expect(recovered).toMatchObject({ status: 'running', stopReason: null, lastError: null, pendingHostTurn: { status: 'retry_ready', identity } });
    expect(recovered.stages[0].completedTurns).toBe(0);
    expect(recoveredResult.retryHostGeneration).toBe(true);
  });

  it('retryCurrentTurn 只把 retry_ready 轮交还宿主重生成，不再让 Agent 另造指令', async () => {
    const { orchestrator, store, executionEngine } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-retry-a' };

    await expectCode(() => orchestrator.retryCurrentTurn(), 'CONTINUATION_TASK_STATE_INVALID');

    await recordPendingHostTurn(orchestrator, identity);
    await orchestrator.rejectHostTurnForMissingTags({ identity, messageIndex: 1 });
    executionEngine.prepareCurrentTurnInstruction.mockClear();

    const result = await orchestrator.retryCurrentTurn();
    expect(result.retryHostGeneration).toBe(true);
    expect(result.preparedTurn).toBeUndefined();
    expect(executionEngine.prepareCurrentTurnInstruction).not.toHaveBeenCalled();
    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'running', stopReason: null, lastError: null, pendingHostTurn: { status: 'retry_ready', identity } });
  });

  it('accounts failed generations against the retry limit and stays recoverable after exhaustion', async () => {
    const { orchestrator, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    const initial = store.readPersisted()!;
    initial.settings = { ...initial.settings, generationRetryLimit: 1 };
    await store.replaceAtomically(initial, { chatIdentity: 'chat-a' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-host-a' };

    await recordPendingHostTurn(orchestrator, identity);
    await orchestrator.rejectHostTurnForFailedGeneration(identity);
    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'paused', stopReason: null, pendingHostTurn: { retryCount: 1, status: 'retry_ready' }, lastError: { code: 'CONTINUATION_GENERATION_FAILED', retryable: true } });

    await orchestrator.continueTask();
    await recordPendingHostTurn(orchestrator, identity);
    await orchestrator.rejectHostTurnForFailedGeneration(identity);
    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'paused', stopReason: 'generation_retry_exhausted', pendingHostTurn: { retryCount: 1, status: 'exhausted' }, lastError: { code: 'CONTINUATION_GENERATION_FAILED', retryable: false } });

    const recoveredResult = await orchestrator.continueTask();
    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'running', stopReason: null, lastError: null, pendingHostTurn: { status: 'retry_ready' } });
    expect(recoveredResult.retryHostGeneration).toBe(true);
  });

  it('accounts short generations against the retry limit and stays recoverable after exhaustion', async () => {
    const { orchestrator, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    const initial = store.readPersisted()!;
    initial.settings = { ...initial.settings, generationRetryLimit: 1 };
    await store.replaceAtomically(initial, { chatIdentity: 'chat-a' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-host-a' };

    await recordPendingHostTurn(orchestrator, identity);
    await orchestrator.rejectHostTurnForShortGeneration({ identity, messageIndex: 1, tokenCount: 12, threshold: 1000 });
    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'paused', stopReason: null, pendingHostTurn: { retryCount: 1, status: 'retry_ready' }, lastError: { code: 'CONTINUATION_GENERATION_TOO_SHORT', retryable: true, details: { messageIndex: 1, tokenCount: 12, threshold: 1000 } } });

    await orchestrator.continueTask();
    await recordPendingHostTurn(orchestrator, identity);
    await orchestrator.rejectHostTurnForShortGeneration({ identity, messageIndex: 2, tokenCount: 30, threshold: 1000 });
    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'paused', stopReason: 'generation_retry_exhausted', pendingHostTurn: { retryCount: 1, status: 'exhausted' }, lastError: { code: 'CONTINUATION_GENERATION_TOO_SHORT', retryable: false } });

    const recoveredResult = await orchestrator.continueTask();
    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'running', stopReason: null, lastError: null, pendingHostTurn: { status: 'retry_ready' } });
    expect(recoveredResult.retryHostGeneration).toBe(true);
  });

  it('drops a retry-ready host turn and re-plans with the agent when the user deleted the floors it was sent against', async () => {
    const chat: any[] = [{ mes: '开场' }, { mes: '主 Agent 的指令', is_user: true }];
    _set_SillyTavern_API_ACU({ chat, chatId: 'chat-a', getCurrentChatId: () => 'chat-a', saveChat: vi.fn().mockResolvedValue(undefined) } as any);
    const { orchestrator, store, executionEngine } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-host-a' };
    await orchestrator.recordHostTurn({ identity, capture: { capturedAt: 1_000, capturedChatLength: 2, capturedAiFloorCount: 1, generationSeq: 1, instructionIndex: 1, instructionFingerprint: hostMessageFingerprint_ACU(chat[1]) } });
    await orchestrator.failHostTurnForStoppedGeneration(identity);
    expect(store.readPersisted()!.activeTask!.pendingHostTurn).toMatchObject({ status: 'retry_ready' });

    executionEngine.prepareCurrentTurnInstruction.mockClear();
    expect((await orchestrator.continueTask()).retryHostGeneration).toBe(true);
    expect(executionEngine.prepareCurrentTurnInstruction).not.toHaveBeenCalled();
    await orchestrator.stopTask();

    chat.splice(1, 1);
    const replanned = await orchestrator.continueTask();
    expect(replanned.retryHostGeneration).toBeUndefined();
    expect(replanned.preparedTurn).toBeDefined();
    expect(executionEngine.prepareCurrentTurnInstruction).toHaveBeenCalledOnce();
    expect(store.readPersisted()!.activeTask!.pendingHostTurn).toBeNull();
  });

  it('recovers from a host attribution failure (state_invalid) through an explicit continue', async () => {
    const { orchestrator, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-host-a' };

    await recordPendingHostTurn(orchestrator, identity);
    await orchestrator.pauseForHostResultFailure(identity);
    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'paused', stopReason: 'state_invalid', pendingHostTurn: { status: 'exhausted' }, lastError: { code: 'CONTINUATION_TASK_STATE_INVALID' } });

    await orchestrator.continueTask();
    const recovered = store.readPersisted()!.activeTask!;
    expect(recovered).toMatchObject({ status: 'running', stopReason: null, lastError: null });
    expect(recovered.pendingHostTurn).toBeNull();
    expect(recovered.stages[0].completedTurns).toBe(0);
  });

  it('mirrors replaced settings to the global hook only after the envelope persists', async () => {
    const onSettingsReplaced = vi.fn();
    const { orchestrator } = createOrchestrator({ onSettingsReplaced });
    const settings = { ...buildDefaultContinuationSettings_ACU(), loopTags: 'mirror-tag' };
    await orchestrator.replaceSettings({ settings });
    expect(onSettingsReplaced).toHaveBeenCalledTimes(1);
    expect(onSettingsReplaced).toHaveBeenCalledWith(settings);
  });

  it('keeps a manual stop authoritative when an invalidated outline op returns late', async () => {
    let resolvePlan: ((value: any) => void) | undefined;
    const planner = vi.fn().mockImplementationOnce(() => new Promise(resolve => { resolvePlan = resolve; }));
    const { orchestrator, store } = createOrchestrator({ planner });
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    const replan = orchestrator.replanRemaining({ instruction: '改为收束冲突' });
    const guarded = replan.catch(error => error);
    await vi.waitFor(() => { expect(resolvePlan).toBeDefined(); });
    await orchestrator.stopTask();
    resolvePlan!({ outline, attempts: 1, requiresReview: false, apiPreset: { presetName: 'preset-a', source: 'fixed', reason: 'fixed_preset' } });
    const error = await guarded;
    expect(error).toBeInstanceOf(ContinuationValidationError_ACU);
    expect((error as ContinuationValidationError_ACU).error.code).toBe('CONTINUATION_INTERNAL_REQUEST_STALE');
    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'paused', stopReason: 'manual' });
    expect(store.readPersisted()!.activeTask!.stages).toEqual([]);
  });

  it('旧运行的延迟错误不得覆盖同一 task 的新运行', async () => {
    const { orchestrator, store, executionEngine } = createOrchestrator();
    let rejectFirst: ((error: Error) => void) | undefined;
    executionEngine.prepareCurrentTurnInstruction = vi.fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(async () => ({ identity: {}, instruction: { instruction: '新运行文本', attempts: 1 } }));

    await orchestrator.createTask({ originInstruction: '推进剧情' });
    const firstRun = orchestrator.continueTask().catch(error => error);
    await vi.waitFor(() => { expect(rejectFirst).toBeDefined(); });

    await orchestrator.sendAgentMessage({ text: '切换到新运行' });
    await orchestrator.continueTask();
    rejectFirst!(new Error('旧运行网络错误'));
    await expect(firstRun).resolves.toBeInstanceOf(Error);

    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'running', stopReason: null, lastError: null });
  });

  it('停止发生在 recordHostTurn 持久化期间时，旧调用不得返回可发送结果', async () => {
    const { orchestrator, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-final-fence' };
    const chat = getChatArray_ACU();
    const originalChat = [...chat];
    let releaseSave!: () => void;
    const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
    const saveChat = vi.fn(async () => { await saveGate; });
    _set_SillyTavern_API_ACU({ chat: originalChat, chatId: 'chat-a', getCurrentChatId: () => 'chat-a', saveChat } as any);

    const recording = orchestrator.recordHostTurn({ identity, capture: { capturedAt: 1_000, capturedChatLength: originalChat.length, capturedAiFloorCount: 0, generationSeq: null, instructionIndex: 0, instructionFingerprint: hostMessageFingerprint_ACU(originalChat[0]) } });
    await vi.waitFor(() => { expect(saveChat).toHaveBeenCalled(); });
    const stopping = orchestrator.stopTask();
    releaseSave();
    await expectCode(() => recording, 'CONTINUATION_INTERNAL_REQUEST_STALE');
    await stopping;
  });

  it('clearContinuationData 先停止在飞宿主生成，再清理任务状态', async () => {
    const stopHostGeneration = vi.fn();
    const { orchestrator, store } = createOrchestrator({ stopHostGeneration });
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    const current = orchestrator.readPendingHostTurn();
    expect(current).toBeNull();
    const persisted = store.readPersisted()!.activeTask!;
    const stage = persisted.stages[0];
    const revision = stage.revisions[0];
    await recordPendingHostTurn(orchestrator, { chatIdentity: 'chat-a', taskId: persisted.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-clear' });
    expect(orchestrator.readPendingHostTurn()!.pending.status).toBe('awaiting_generation');
    await orchestrator.clearContinuationData();
    expect(stopHostGeneration).toHaveBeenCalledWith('chat-a');
  });

  it('abandonAndCreate 先停止在飞宿主生成，再写入新任务', async () => {
    const stopHostGeneration = vi.fn();
    const { orchestrator, store } = createOrchestrator({ stopHostGeneration });
    await orchestrator.createTask({ originInstruction: '旧任务' });
    await orchestrator.continueTask();
    const persisted = store.readPersisted()!.activeTask!;
    const stage = persisted.stages[0];
    const revision = stage.revisions[0];
    await recordPendingHostTurn(orchestrator, { chatIdentity: 'chat-a', taskId: persisted.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-abandon' });
    expect(orchestrator.readPendingHostTurn()!.pending.status).toBe('awaiting_generation');
    await orchestrator.abandonAndCreate({ originInstruction: '新任务', confirmAbandon: true });
    expect(stopHostGeneration).toHaveBeenCalledWith('chat-a');
  });

  it('applies sentence-level outline edits as a frozen next revision without an AI call', async () => {
    const { orchestrator, planner, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    expect(planner).toHaveBeenCalledTimes(1);

    const result = await (orchestrator as any).applyOutlineEditsWithinLease_ACU('chat-a', {} as any, [
      { op: 'set_turn_goal', turnId: 'turn-2', goal: '守门人先露出破绽', function: 'reveal', mainlineDelta: 'step', timeAdvance: 'same_day' },
      { op: 'insert_turn', nodeId: 'node-1', afterTurnId: 'turn-3', goal: '巡查队提前到场' },
    ], 'running');
    expect(result.summary).toContain('2 处');
    expect(planner).toHaveBeenCalledTimes(1);

    const stage = store.readPersisted()!.activeTask!.stages[0];
    expect(stage.activeRevision).toBe(2);
    expect(stage).toMatchObject({ activeNodeIndex: 0, activeTurnIndex: 0, completedTurns: 0 });
    const revision = stage.revisions.find(item => item.revision === 2)!;
    expect(revision.frozen).toBe(true);
    const turns = revision.outline.nodes.flatMap(node => node.turns);
    expect(turns).toHaveLength(7);
    expect(turns[1].goal).toBe('守门人先露出破绽');
    expect(turns[1]).toMatchObject({ function: 'reveal', mainlineDelta: 'step', timeAdvance: 'same_day' });
    expect(turns[3].goal).toBe('巡查队提前到场');
    expect(turns[3]).toMatchObject({ pacing: 'setup', function: 'transition', mainlineDelta: 'hold', timeAdvance: 'continuous' });
    expect(revision.outline.totalTurns).toBe(7);
    expect(revision.outline.nodes[0].suggestedTurns).toBe(7);
  });

  it('outline edits cannot touch completed turns, remove the cursor turn, or leave the stage-size range', async () => {
    const { orchestrator, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();

    await expectCode(() => (orchestrator as any).applyOutlineEditsWithinLease_ACU('chat-a', {} as any, [
      { op: 'remove_turn', turnId: 'turn-1' },
    ], 'running'), 'CONTINUATION_AGENT_WRITE_REJECTED');

    await expectCode(() => (orchestrator as any).applyOutlineEditsWithinLease_ACU('chat-a', {} as any, [
      { op: 'remove_turn', turnId: 'turn-6' },
    ], 'running'), 'CONTINUATION_OUTLINE_TOTAL_TURNS_OUT_OF_RANGE');

    await confirmTurns(orchestrator, store, 1);
    await orchestrator.continueTask();
    await expectCode(() => (orchestrator as any).applyOutlineEditsWithinLease_ACU('chat-a', {} as any, [
      { op: 'set_turn_goal', turnId: 'turn-1', goal: '篡改已完成轮次' },
    ], 'running'), 'CONTINUATION_REPLAN_COMPLETED_PREFIX_CHANGED');
    expect(store.readPersisted()!.activeTask!.stages[0].activeRevision).toBe(1);
  });

  it('工具编辑要过阶段形态的低压下限，但不受任何周期约束，默认插入轮标为 setup', async () => {
    const { orchestrator, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();

    await expectCode(() => (orchestrator as any).applyOutlineEditsWithinLease_ACU('chat-a', {} as any, [
      { op: 'remove_turn', turnId: 'turn-4' },
      { op: 'insert_turn', nodeId: 'node-1', afterTurnId: 'turn-5', goal: '补一场冲突', pacing: 'pressure', function: 'conflict', mainlineDelta: 'step', timeAdvance: 'continuous' },
    ], 'running'), 'CONTINUATION_AGENT_WRITE_REJECTED');
    expect(store.readPersisted()!.activeTask!.stages[0].activeRevision).toBe(1);

    await (orchestrator as any).applyOutlineEditsWithinLease_ACU('chat-a', {} as any, [
      { op: 'insert_turn', nodeId: 'node-1', afterTurnId: 'turn-2', goal: '再加一场追杀', pacing: 'pressure', function: 'conflict', mainlineDelta: 'step', timeAdvance: 'continuous' },
    ], 'running');
    const denser = store.readPersisted()!.activeTask!.stages[0].revisions.find(item => item.revision === 2)!;
    expect(denser.outline.nodes[0].turns.map(turn => turn.pacing)).toEqual(['setup', 'pressure', 'pressure', 'pressure', 'setup', 'pressure', 'pressure']);

    await (orchestrator as any).applyOutlineEditsWithinLease_ACU('chat-a', {} as any, [
      { op: 'insert_turn', nodeId: 'node-1', afterTurnId: 'turn-2', goal: '两人在檐下躲雨说话' },
    ], 'running');
    const revision = store.readPersisted()!.activeTask!.stages[0].revisions.find(item => item.revision === 3)!;
    expect(revision.outline.nodes[0].turns[2].pacing).toBe('setup');
    expect(revision.outline.nodes[0].turns[2]).toMatchObject({ function: 'transition', mainlineDelta: 'hold', timeAdvance: 'continuous' });
  });

  it('规划时把跨阶段节奏上下文交给 planner：上一阶段形态与尾部连续高压段都被带上', async () => {
    const { orchestrator, store, planner } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();

    expect(planner.mock.calls[0][0].pacingContext).toEqual({ previousTempo: null, leadingPressureStreak: 0 });

    await confirmTurns(orchestrator, store, 3);
    await orchestrator.replanRemaining({ instruction: '改写剩余部分' });

    const revised = planner.mock.calls[planner.mock.calls.length - 1][0];
    expect(revised.pacingContext).toEqual({ previousTempo: null, leadingPressureStreak: 2 });
  });

  it('stays busy while the bridge holds a live claim for the awaiting host turn', async () => {
    const { orchestrator, store } = createOrchestrator({ hasLiveHostClaim: () => true });
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-live' };
    await recordPendingHostTurn(orchestrator, identity);

    await expectCode(() => orchestrator.continueTask(), 'CONTINUATION_OPERATION_BUSY');
    expect(store.readPersisted()!.activeTask!.pendingHostTurn).toMatchObject({ status: 'awaiting_generation' });
  });

  it('recovers a stale awaiting host turn without a live claim and continues from current progress', async () => {
    const { orchestrator, store, executionEngine } = createOrchestrator({ hasLiveHostClaim: () => false });
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-stale' };
    await recordPendingHostTurn(orchestrator, identity);

    await orchestrator.continueTask();
    const recovered = store.readPersisted()!.activeTask!;
    expect(recovered.pendingHostTurn).toBeNull();
    expect(recovered.status).toBe('running');
    expect(executionEngine.prepareCurrentTurnInstruction).toHaveBeenCalledTimes(2);
  });

  it('invalidates the bridge claim on stopTask / abandonAndCreate / clearContinuationData', async () => {
    const invalidateHostClaim = vi.fn();
    const { orchestrator, store } = createOrchestrator({ hasLiveHostClaim: () => true, invalidateHostClaim });
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-live' };
    await recordPendingHostTurn(orchestrator, identity);

    await orchestrator.stopTask();
    expect(invalidateHostClaim).toHaveBeenCalledWith('chat-a');

    invalidateHostClaim.mockClear();
    await orchestrator.continueTask();
    await orchestrator.abandonAndCreate({ originInstruction: '换个方向', confirmAbandon: true });
    expect(invalidateHostClaim).toHaveBeenCalledWith('chat-a');

    invalidateHostClaim.mockClear();
    await orchestrator.clearContinuationData();
    expect(invalidateHostClaim).toHaveBeenCalledWith('chat-a');
  });

  it('resumes a manually stopped task from current progress and clears its awaiting turn on stop', async () => {
    const { orchestrator, store, executionEngine } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-stop' };
    await recordPendingHostTurn(orchestrator, identity);

    await orchestrator.stopTask();
    const stopped = store.readPersisted()!.activeTask!;
    expect(stopped).toMatchObject({ status: 'paused', stopReason: 'manual' });
    expect(stopped.pendingHostTurn).toBeNull();

    await orchestrator.continueTask();
    const resumed = store.readPersisted()!.activeTask!;
    expect(resumed.stopReason).toBeNull();
    expect(resumed.status).toBe('running');
    expect(executionEngine.prepareCurrentTurnInstruction).toHaveBeenCalledTimes(2);
  });

  it('keeps non-manual stop reasons non-resumable', async () => {
    const { orchestrator, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    const persisted = store.readPersisted()!;
    persisted.settings = { ...persisted.settings, maxAutomaticStages: 1 };
    await store.replaceAtomically(persisted, { chatIdentity: 'chat-a' });
    await orchestrator.continueTask();
    await confirmTurns(orchestrator, store, 6);
    expect(store.readPersisted()!.activeTask!.stopReason).toBe('stage_limit_reached');

    await expectCode(() => orchestrator.continueTask(), 'CONTINUATION_TASK_STATE_INVALID');
  });

  it('converts a stopped host generation into a retryable turn without consuming the retry budget', async () => {
    const { orchestrator, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    const identity = { chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1, nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-stopped' };
    await recordPendingHostTurn(orchestrator, identity);

    await orchestrator.failHostTurnForStoppedGeneration(identity);
    expect(store.readPersisted()!.activeTask).toMatchObject({
      status: 'paused',
      stopReason: null,
      pendingHostTurn: { status: 'retry_ready', retryCount: 0 },
      lastError: { code: 'CONTINUATION_TASK_STATE_INVALID', retryable: true },
    });
  });

  it('requires explicit confirmation before abandoning the current task', async () => {
    const { orchestrator, store } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await expectCode(() => orchestrator.abandonAndCreate({ originInstruction: '新任务' }), 'CONTINUATION_TASK_STATE_INVALID');
    expect(store.readPersisted()!.activeTask?.originInstruction).toBe('推进剧情');
  });

  it('sendAgentMessage 在没有任务时创建任务，并把这句话记成用户消息', async () => {
    const { orchestrator, store, appendAgentConversation, planner } = createOrchestrator();
    const result = await orchestrator.sendAgentMessage({ text: '  推进主角进入禁区  ' });

    expect(result).toMatchObject({ created: true, interrupted: false, shouldContinue: true });
    expect(store.readPersisted()!.activeTask).toMatchObject({ originInstruction: '推进主角进入禁区', status: 'paused' });
    expect(planner).not.toHaveBeenCalled();
    expect(appendAgentConversation).toHaveBeenCalledOnce();
    expect(appendAgentConversation.mock.calls[0][0]).toMatchObject([{ kind: 'user', text: '推进主角进入禁区', digest: '创建续写任务' }]);
  });

  it('sendAgentMessage 打断运行中的循环并落回可继续的 paused，在途结果随后被判失效', async () => {
    let resolvePlan: ((value: any) => void) | undefined;
    const planner = vi.fn().mockImplementationOnce(() => new Promise(resolve => { resolvePlan = resolve; }));
    const { orchestrator, store, appendAgentConversation } = createOrchestrator({ planner });
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    const guarded = orchestrator.continueTask().catch(error => error);
    await vi.waitFor(() => { expect(resolvePlan).toBeDefined(); });
    expect(store.readPersisted()!.activeTask!.status).toBe('running');

    const result = await orchestrator.sendAgentMessage({ text: '这一轮别揭穿守门人' });
    expect(result).toMatchObject({ created: false, interrupted: true, shouldContinue: true });
    expect(appendAgentConversation.mock.calls[0][0]).toMatchObject([{ kind: 'user', text: '这一轮别揭穿守门人', digest: '打断并插话' }]);
    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'paused', stopReason: null, lastError: null });

    resolvePlan!({ outline, attempts: 1, requiresReview: false, apiPreset: { presetName: 'preset-a', source: 'fixed', reason: 'fixed_preset' } });
    expect((await guarded as ContinuationValidationError_ACU).error.code).toBe('CONTINUATION_INTERNAL_REQUEST_STALE');
  });

  it('sendAgentMessage 在会话持久化返回 false 时不会中断仍在运行的循环', async () => {
    let resolvePlan: ((value: any) => void) | undefined;
    const planner = vi.fn().mockImplementationOnce(() => new Promise(resolve => { resolvePlan = resolve; }));
    const { orchestrator, store } = createOrchestrator({ planner, conversation: vi.fn(async () => false) });
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    const running = orchestrator.continueTask();
    await vi.waitFor(() => { expect(resolvePlan).toBeDefined(); });

    await expectCode(() => orchestrator.sendAgentMessage({ text: '这条消息必须先保存' }), 'CONTINUATION_PERSIST_FAILED');
    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'running', stopReason: null });

    resolvePlan!({ outline, attempts: 1, requiresReview: false, apiPreset: { presetName: 'preset-a', source: 'fixed', reason: 'fixed_preset' } });
    await expect(running).resolves.toMatchObject({ task: { status: 'running' } });
  });

  it('sendAgentMessage 在会话持久化拒绝时不会中断仍在运行的循环', async () => {
    let resolvePlan: ((value: any) => void) | undefined;
    const planner = vi.fn().mockImplementationOnce(() => new Promise(resolve => { resolvePlan = resolve; }));
    const { orchestrator, store } = createOrchestrator({ planner, conversation: vi.fn(async () => { throw new Error('会话写入失败'); }) });
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    const running = orchestrator.continueTask();
    await vi.waitFor(() => { expect(resolvePlan).toBeDefined(); });

    await expectCode(() => orchestrator.sendAgentMessage({ text: '这条消息必须先保存' }), 'CONTINUATION_PERSIST_FAILED');
    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'running', stopReason: null });

    resolvePlan!({ outline, attempts: 1, requiresReview: false, apiPreset: { presetName: 'preset-a', source: 'fixed', reason: 'fixed_preset' } });
    await expect(running).resolves.toMatchObject({ task: { status: 'running' } });
  });

  it('sendAgentMessage 持久化失败的错误里带出底层原因（楼层/宿主可区分）', async () => {
    const { orchestrator } = createOrchestrator({ conversation: vi.fn(async () => { throw new Error('会话写入失败'); }) });
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    const error = await orchestrator.sendAgentMessage({ text: '这条消息必须先保存' }).catch(error => error);
    expect(error).toBeInstanceOf(ContinuationValidationError_ACU);
    expect((error as ContinuationValidationError_ACU).error.code).toBe('CONTINUATION_PERSIST_FAILED');
    expect((error as ContinuationValidationError_ACU).error.message).toContain('会话写入失败');
  });

  it('sendAgentMessage 在有 live host claim 的等待宿主正文时只排队，不打断酒馆生成', async () => {
    const { orchestrator, store, appendAgentConversation } = createOrchestrator({ hasLiveHostClaim: () => true });
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    await recordPendingHostTurn(orchestrator, {
      chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1,
      nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-await',
    });

    const result = await orchestrator.sendAgentMessage({ text: '下一轮收一点' });
    expect(result).toMatchObject({ interrupted: false, disposition: 'queued_after_host', shouldContinue: false });
    expect(appendAgentConversation.mock.calls[0][0]).toMatchObject([{ kind: 'user', digest: '会话输入' }]);
    expect(store.readPersisted()!.activeTask!.pendingHostTurn).toMatchObject({ status: 'awaiting_generation' });
  });

  it('sendAgentMessage 清理无 live claim 的滞留等待轮并立即恢复', async () => {
    const { orchestrator, store } = createOrchestrator({ hasLiveHostClaim: () => false });
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    const task = store.readPersisted()!.activeTask!;
    const stage = task.stages[0];
    const revision = stage.revisions[0];
    await recordPendingHostTurn(orchestrator, {
      chatIdentity: 'chat-a', taskId: task.taskId, stageId: stage.stageId, revision: 1,
      nodeId: revision.outline.nodes[0].id, turnId: revision.outline.nodes[0].turns[0].id, attemptId: 'attempt-stale-message',
    });

    const result = await orchestrator.sendAgentMessage({ text: '从这一轮重新准备' });
    expect(result).toMatchObject({ interrupted: false, disposition: 'continue_now', shouldContinue: true });
    expect(store.readPersisted()!.activeTask).toMatchObject({ status: 'paused', pendingHostTurn: null, stopReason: null });
  });

  it('sendAgentMessage 接收专用流程状态中的消息但不穿透大纲确认门禁', async () => {
    const { orchestrator, store } = createOrchestrator({ preview: true });
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    expect(store.readPersisted()!.activeTask!.status).toBe('awaiting_outline_review');

    const result = await orchestrator.sendAgentMessage({ text: '确认前先把节奏放慢' });
    expect(result).toMatchObject({
      disposition: 'accepted_without_resume',
      shouldContinue: false,
      detail: '当前大纲正在等待确认，确认后才能继续执行。',
    });
    expect(store.readPersisted()!.activeTask!.status).toBe('awaiting_outline_review');
  });

  it('replaceActiveOutline 走与工具编辑相同的校验：改未完成的目标句可以，动当前执行轮不行', async () => {
    const { orchestrator, store, planner } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    await expectCode(() => orchestrator.replaceActiveOutline({ outline: outline as any }), 'CONTINUATION_OPERATION_BUSY');
    await confirmTurns(orchestrator, store, 1);

    const current = store.readPersisted()!.activeTask!.stages[0].revisions[0].outline;
    const edited = {
      ...current,
      nodes: [{ ...current.nodes[0], turns: current.nodes[0].turns.map((turn, index) => index === 2 ? { ...turn, goal: '用户改写的第三轮目标' } : turn) }],
    };
    await orchestrator.replaceActiveOutline({ outline: edited as any });
    expect(planner).toHaveBeenCalledTimes(1);
    const stage = store.readPersisted()!.activeTask!.stages[0];
    expect(stage.activeRevision).toBe(2);
    const saved = stage.revisions.find(item => item.revision === 2)!;
    expect(saved).toMatchObject({ frozen: true, reason: 'manual_replan', replanInstruction: '用户手动编辑' });
    expect(saved.outline.nodes[0].turns[2].goal).toBe('用户改写的第三轮目标');

    const withoutCursor = { ...saved.outline, nodes: [{ ...saved.outline.nodes[0], turns: saved.outline.nodes[0].turns.filter(turn => turn.id !== 'turn-2') }] };
    await expectCode(() => orchestrator.replaceActiveOutline({ outline: withoutCursor as any }), 'CONTINUATION_AGENT_WRITE_REJECTED');
    expect(store.readPersisted()!.activeTask!.stages[0].activeRevision).toBe(2);

    const stageId = store.readPersisted()!.activeTask!.stages[0].stageId;
    const staleEdit = { ...saved.outline, title: '基于旧底稿的改动' };
    await expectCode(
      () => orchestrator.replaceActiveOutline({ outline: staleEdit as any, expectedStageId: stageId, expectedRevision: 1 }),
      'CONTINUATION_TASK_STATE_INVALID',
    );
    expect(store.readPersisted()!.activeTask!.stages[0].activeRevision).toBe(2);
    await orchestrator.replaceActiveOutline({ outline: staleEdit as any, expectedStageId: stageId, expectedRevision: 2 });
    expect(store.readPersisted()!.activeTask!.stages[0].activeRevision).toBe(3);
  });

  it('clearContinuationData 丢任务、资料与会话记录，但不碰正文楼层', async () => {
    const { orchestrator, store, clearAgentModules, clearAgentConversation } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    expect(store.readPersisted()!.activeTask).not.toBeNull();

    const result = await orchestrator.clearContinuationData();
    expect(result).toMatchObject({ clearedModules: true, clearedConversation: true });
    expect(result.envelope.activeTask).toBeNull();
    expect(store.readPersisted()!.activeTask).toBeNull();
    expect(clearAgentModules).toHaveBeenCalledOnce();
    expect(clearAgentConversation).toHaveBeenCalledOnce();
    expect(store.readPersisted()!.settings).toBeTruthy();

    await orchestrator.sendAgentMessage({ text: '从这里重新规划' });
    expect(store.readPersisted()!.activeTask).toMatchObject({ originInstruction: '从这里重新规划' });
  });

  it('主会话经生产回调校准进度：坏版本号拒绝，好定位提交并记基线（移植上游 e35f758d）', async () => {
    const { orchestrator, store, executionEngine } = createOrchestrator();
    await orchestrator.createTask({ originInstruction: '推进剧情' });
    await orchestrator.continueTask();
    executionEngine.prepareCurrentTurnInstruction.mockImplementationOnce(async (
      _isLeaseCurrent: unknown, _applyOutline: unknown, _signal: unknown,
      adjustProgress: (action: Record<string, unknown>) => Promise<{ status: string }>,
    ) => {
      const first = store.readPersisted()!.activeTask!.stages[0];
      const action = { kind: 'adjust_progress' as const, thought: '', reason: '用户自行演绎后的剧情定位', stageId: first.stageId, revision: first.activeRevision };
      expect((await adjustProgress({ ...action, revision: 999, nextTurnId: 'turn-4' })).status).toBe('rejected');
      const committed = await adjustProgress({ ...action, nextTurnId: 'turn-4' });
      expect(committed.status).toBe('committed');
      expect(store.readPersisted()!.activeTask!.stages[0]).toMatchObject({ completedTurns: 3, activeTurnIndex: 3 });
      return { identity: {}, instruction: { instruction: '按校准接续', attempts: 1 } };
    });
    await orchestrator.continueTask();
    const stage = store.readPersisted()!.activeTask!.stages[0];
    expect(stage.progressAdjustments).toHaveLength(1);
    expect(store.readPersisted()!.activeTask!.progressSelections).toHaveLength(1);
  });
});
