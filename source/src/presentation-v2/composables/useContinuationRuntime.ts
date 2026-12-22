import { computed, getCurrentScope, onScopeDispose, ref } from 'vue';
import { isAgentSessionRunning_ACU, logAgentSession_ACU } from '../../services/ui-bridge/continuation-bridge';
import { buildInitialContinuationSettings_ACU, getContinuationRuntime_ACU } from '../../services/ui-bridge/continuation-bridge';
import { CONTINUATION_AGENT_PROMPT_KEYS_ACU, CONTINUATION_RECOVERABLE_STOP_REASONS_ACU, ContinuationValidationError_ACU, type ContinuationEnvelope_ACU, type ContinuationPromptSegment_ACU, type ContinuationSettings_ACU, type ContinuationTask_ACU, type StageOutline_ACU } from '../../services/ui-bridge/continuation-bridge';
import { INTERRUPTED_HOST_TURN_UNCERTAIN_ACU, type ContinuationOrchestratorResult_ACU } from '../../services/ui-bridge/continuation-bridge';
import type { ContinuationPreparedTurnInstruction_ACU } from '../../services/ui-bridge/continuation-bridge';
import { restoreContinuationPromptDefault_ACU, validateContinuationPromptSegments_ACU, type ContinuationPromptKind_ACU } from '../../services/ui-bridge/continuation-bridge';
import { CONTINUATION_MAX_CONSECUTIVE_PRESSURE_TURNS_MAX_ACU } from '../../services/ui-bridge/continuation-bridge';
import { buildDefaultContinuationAgentPrompts_ACU } from '../../services/ui-bridge/continuation-bridge';
import { useDialogStore } from '../stores/dialog-store';
import { useToastStore } from '../stores/toast-store';
import { currentChatFileIdentifier_ACU } from '../../services/ui-bridge/runtime-settings-bridge';

/** 连续高压轮上限的可配置上界。页面是 .vue，不能直接 import 服务层常量，由本组合式函数中转。 */
export const CONTINUATION_MAX_CONSECUTIVE_PRESSURE_TURNS_MAX_UI_ACU = CONTINUATION_MAX_CONSECUTIVE_PRESSURE_TURNS_MAX_ACU;

/** 停止原因的中文文案，随状态文案一起展示（时间线 tab 已移除，这里是唯一出口）。 */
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

/** 提示词导入导出的文件结构：大纲组 + 七组 Agent 提示词，一次打包全部。 */
export interface ContinuationPromptBundle_ACU {
  outlinePrompt: ContinuationPromptSegment_ACU[];
  agentPrompts: ContinuationSettings_ACU['agentPrompts'];
}

type ContinuationActionResult_ACU = ContinuationOrchestratorResult_ACU & { preparedTurn?: ContinuationPreparedTurnInstruction_ACU; retryHostGeneration?: boolean };
type ContinuationRuntimeActionResult_ACU = ContinuationActionResult_ACU | ContinuationEnvelope_ACU;

// 用户点停止后递增：挡住「发送已落盘、continueTask 尚未启动」这一空档把停止吞掉再开跑。
// 放在模块级而非页面实例：关页重开后在新页面点停止，旧页面仍在途的动作也要看得到（上游 e520bb8d）。
let stopEpoch = 0;

function errorMessage_ACU(error: unknown): string {
  if (error instanceof ContinuationValidationError_ACU) return error.error.message;
  return error instanceof Error ? error.message : '智能续写操作失败';
}

export function useContinuationRuntime() {
  const toast = useToastStore();
  const runtime = getContinuationRuntime_ACU();
  const envelope = ref<ContinuationEnvelope_ACU | null>(null);
  // 无信封聊天的展示兜底：全局设置副本优先，用户在新聊天里看到的就是自己保存过的偏好。
  const fallbackSettings = buildInitialContinuationSettings_ACU();
  const busy = ref(false);
  const originInstruction = ref('');
  let initialization: Promise<void> | null = null;
  let activeAction: Promise<boolean> | null = null;
  const viewChatIdentity = ref(String(currentChatFileIdentifier_ACU || ''));
  let viewEpoch = 0;

  type ViewToken_ACU = { identity: string; epoch: number };
  function currentViewIdentity_ACU(): string {
    return String(currentChatFileIdentifier_ACU || '');
  }
  function captureViewToken_ACU(): ViewToken_ACU {
    return { identity: currentViewIdentity_ACU(), epoch: viewEpoch };
  }
  function isViewCurrent_ACU(token: ViewToken_ACU): boolean {
    return currentViewIdentity_ACU() === token.identity && viewEpoch === token.epoch;
  }
  function acceptEnvelope_ACU(value: ContinuationEnvelope_ACU | null, token: ViewToken_ACU): boolean {
    if (!isViewCurrent_ACU(token)) return false;
    envelope.value = value;
    viewChatIdentity.value = token.identity;
    return true;
  }

  // 正文确认与自动续写由宿主事件异步触发，不会经过页面动作。订阅桥的状态提交通知，
  // 使「等待宿主正文」在 confirmCurrentTurn 后立即从权威快照刷新。
  const subscribeStateChanges = (runtime.bridge as { subscribeStateChanges?: (listener: () => void) => () => void }).subscribeStateChanges;
  const unsubscribeStateChanges = typeof subscribeStateChanges === 'function'
    ? subscribeStateChanges.call(runtime.bridge, () => refresh())
    : null;
  if (unsubscribeStateChanges && getCurrentScope()) {
    onScopeDispose(unsubscribeStateChanges);
  }

  // 同消息 error toast 去重：桥状态通知与 run_ACU 失败路径可能在同一 burst 里对同一失败各弹一次。
  // 以归一化文案为 key、4s 窗口去重；窗口外重复失败仍会再弹，不吞新证据。
  const recentErrorToastAtByMessage_ACU = new Map<string, number>();
  const ERROR_TOAST_DEDUPE_WINDOW_MS_ACU = 4000;
  function notifyErrorToast_ACU(text: string, options?: { muteable?: false; action?: { label: string; onClick: () => void | Promise<void> } }): string | null {
    const normalized = String(text || '').trim();
    if (!normalized) return null;
    const now = Date.now();
    const lastAt = recentErrorToastAtByMessage_ACU.get(normalized);
    if (lastAt !== undefined && now - lastAt < ERROR_TOAST_DEDUPE_WINDOW_MS_ACU) return null;
    recentErrorToastAtByMessage_ACU.set(normalized, now);
    if (recentErrorToastAtByMessage_ACU.size > 50) {
      let oldestKey: string | null = null;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [key, at] of recentErrorToastAtByMessage_ACU) {
        if (at < oldestAt) {
          oldestAt = at;
          oldestKey = key;
        }
      }
      if (oldestKey !== null) recentErrorToastAtByMessage_ACU.delete(oldestKey);
    }
    return toast.error(normalized, { muteable: false, ...options });
  }

  // 耗尽已由编排器正确落为 paused + generation_retry_exhausted（pendingHostTurn exhausted），
  // 但经桥/后台落盘的不再经过 run_ACU——refresh 是状态变更的唯一 funnel，在这里补强制 toast + 一键继续。
  // 同一耗尽 episode 只通知一次（taskId + attemptId 为 key）；任务恢复/消失后 key 清零，下一次耗尽可再通知。
  let lastExhaustionNotifiedKey_ACU: string | null = null;
  function exhaustionKeyOf_ACU(current: ContinuationTask_ACU | null): string | null {
    if (!current || current.status !== 'paused' || current.stopReason !== 'generation_retry_exhausted') return null;
    return `${current.taskId}::${current.pendingHostTurn?.identity?.attemptId ?? ''}`;
  }
  function notifyExhaustionOnce_ACU(current: ContinuationTask_ACU | null): void {
    const key = exhaustionKeyOf_ACU(current);
    if (key === null) {
      lastExhaustionNotifiedKey_ACU = null;
      return;
    }
    if (key === lastExhaustionNotifiedKey_ACU) return;
    lastExhaustionNotifiedKey_ACU = key;
    // 耗尽走 episode key 去重，不经过同消息窗口去重：恢复/消失后 key 清零，
    // 下一次耗尽是新 episode，必须再弹（同文案窗口去重会误吞它）。
    toast.error('正文生成重试次数用尽，进度已保留，可点「继续」再试一次。', {
      muteable: false,
      action: { label: '继续', onClick: () => { void continueTask(); } },
    });
  }

  function refresh(): void {
    const identity = currentViewIdentity_ACU();
    if (identity !== viewChatIdentity.value) {
      viewChatIdentity.value = identity;
      viewEpoch += 1;
    }
    const token = captureViewToken_ACU();
    try {
      const next = runtime.read();
      if (!acceptEnvelope_ACU(next, token)) return;
    } catch (error) {
      if (!isViewCurrent_ACU(token)) return;
      envelope.value = null;
      notifyErrorToast_ACU(errorMessage_ACU(error), { muteable: false });
    }
    notifyExhaustionOnce_ACU(envelope.value?.activeTask ?? null);
  }

  async function initialize(): Promise<void> {
    if (initialization) return initialization;
    busy.value = true;
    const currentInitialization = runtime.initialize()
      .then(() => refresh())
      .catch(error => {
        notifyErrorToast_ACU(errorMessage_ACU(error), { muteable: false });
        refresh();
      })
      .finally(() => {
        busy.value = false;
        if (initialization === currentInitialization) initialization = null;
      });
    initialization = currentInitialization;
    return initialization;
  }

  /**
   * 执行一次续写动作并把结果同步到信封。
   * @param action 编排器动作
   * @param replaceActive 为 true 时允许顶替正在执行的动作（用户插话打断）
   * @param suppressErrorToast 为 true 时失败不弹吐司，由调用方决定如何呈现
   * @param onError 失败回调，把原始异常交给调用方（用于拼出更具体的提示）
   */
  function run_ACU(action: () => Promise<ContinuationRuntimeActionResult_ACU>, replaceActive = false, suppressErrorToast = false, onError?: (error: unknown) => void): Promise<boolean> {
    if (busy.value && !replaceActive) return Promise.resolve(false);
    const token = captureViewToken_ACU();
    busy.value = true;
    const completion = Promise.resolve()
      .then(action)
      .then(async result => {
      if (!isViewCurrent_ACU(token)) return false;
      if ('retryHostGeneration' in result && result.retryHostGeneration) {
        // 上一轮正文中断/失败后的恢复走宿主（酒馆）自己的重发，不经过 Agent。此分支只由用户
        // 动作到达（自动重试链走桥内部，不经 run_ACU），必须留痕并解释消息去向——
        // 否则用户看到的是「在 Agent 输入框发消息却直接触发了主对话生成」。
        logAgentSession_ACU({ kind: 'protocol_retry', title: '重发上一轮正文', detail: '上一轮酒馆正文未正常完成，先让酒馆直接重新生成；本次发送的消息会在正文完成后的下一轮由主 Agent 读取。' });
        toast.info('上一轮正文未完成，已让酒馆直接重新生成；你的消息会在下一轮被主 Agent 读取。');
        const sent = await runtime.bridge.retryHostGeneration();
        if (!isViewCurrent_ACU(token)) return false;
        if (!sent) notifyErrorToast_ACU('宿主重新生成不可用，智能续写已暂停。', { muteable: false });
      } else if ('preparedTurn' in result && result.preparedTurn) {
        const sent = await runtime.bridge.send(result.preparedTurn);
        if (!isViewCurrent_ACU(token)) return false;
        if (!sent) notifyErrorToast_ACU('宿主输入不可用，智能续写已暂停。', { muteable: false });
      }
      const nextEnvelope = 'envelope' in result ? result.envelope : result;
      if (!acceptEnvelope_ACU(nextEnvelope, token)) return false;
      refresh();
      return true;
      })
      .catch(error => {
      if (!isViewCurrent_ACU(token)) return false;
      onError?.(error);
      if (suppressErrorToast) {
        refresh();
        return false;
      }
      // STALE 意味着本次操作被更新的意图作废（用户点停止、插话打断、切换聊天）——
      // 这是预期内的中断而不是故障，弹中性提示；其余错误仍按故障弹红。
      if (error instanceof ContinuationValidationError_ACU && error.error.code === 'CONTINUATION_INTERNAL_REQUEST_STALE') {
        toast.info(error.error.message);
      } else {
        notifyErrorToast_ACU(errorMessage_ACU(error), { muteable: false });
      }
      refresh();
      return false;
      })
      .finally(() => {
        if (activeAction === completion) {
          busy.value = false;
          activeAction = null;
        }
      });
    activeAction = completion;
    return completion;
  }

  const task = computed(() => envelope.value?.activeTask ?? null);
  const settings = computed(() => envelope.value?.settings ?? fallbackSettings);
  const activeStage = computed(() => task.value?.activeStageId
    ? task.value.stages.find(stage => stage.stageId === task.value?.activeStageId) ?? null
    : null);
  const activeRevision = computed(() => activeStage.value
    ? activeStage.value.revisions.find(revision => revision.revision === activeStage.value?.activeRevision) ?? null
    : null);
  const activeNode = computed(() => activeRevision.value?.outline.nodes[activeStage.value?.activeNodeIndex ?? -1] ?? null);
  const activeTurn = computed(() => activeNode.value?.turns[activeStage.value?.activeTurnIndex ?? -1] ?? null);
  // 无阶段（大纲待创建）与已完成阶段（下一阶段待继续）也可继续：由主 Agent 派工大纲子代理处理。
  // 可恢复的停止（手停、正文归属失败、输入不可用、重试耗尽）允许从当前进度恢复；
  // 终局停止（时长/阶段上限、completed）不可恢复。集合与 continueTask 的闸共用同一常量。
  const canContinue = computed(() => !!task.value
    && task.value.status === 'paused'
    && (task.value.stopReason === null || CONTINUATION_RECOVERABLE_STOP_REASONS_ACU.includes(task.value.stopReason))
    && (!activeStage.value || ['running', 'completed'].includes(activeStage.value.status)));
  const isAwaitingHostResult = computed(() => task.value?.status === 'running' && task.value.pendingHostTurn?.status === 'awaiting_generation');
  // 事件时间线 tab 已移除，暂停/失败原因与最近错误直接并入状态文案，用户不用再翻别处找原因。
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
    const created = await run_ACU(() => runtime.orchestrator.createTask({ originInstruction: originInstruction.value }));
    if (task.value) originInstruction.value = '';
    // 创建即时完成后直接开始第一轮：主 Agent 会先派工大纲子代理创建大纲，不需要用户再点一次继续。
    if (created && canContinue.value) await continueTask();
  }

  /**
   * 在 Agent 会话里以用户身份发言。没有任务时等价于创建任务，运行中会先打断当前循环。
   * @param text 用户输入
   * @returns 是否成功发出
   */
  async function sendAgentMessage(text: string): Promise<boolean> {
    if (!text.trim()) return false;
    const actionBeforeMessage = activeAction;
    const epochAtStart = stopEpoch;
    const viewToken = captureViewToken_ACU();
    try {
      const result = await runtime.orchestrator.sendAgentMessage({ text });
      if (!isViewCurrent_ACU(viewToken)) return true;
      if (!acceptEnvelope_ACU(result.envelope, viewToken)) return true;
      refresh();
      if (result.disposition === 'queued_after_host') {
        toast.info('消息已排队，会在当前正文完成后生效。');
        return true;
      }
      if (result.disposition === 'accepted_without_resume') {
        toast.info(result.detail ?? '消息已接收，当前状态暂不能恢复。');
        return true;
      }
      if (result.disposition !== 'continue_now') {
        notifyErrorToast_ACU('消息已保存，但返回了无法执行的后续动作。', { muteable: false });
        return false;
      }
      if (!isViewCurrent_ACU(viewToken)) return true;
      if (stopEpoch !== epochAtStart) return true;
      let startFailure = '';
      const started = await run_ACU(() => runtime.orchestrator.continueTask(), actionBeforeMessage !== null, true, error => { startFailure = errorMessage_ACU(error); });
      if (!started) {
        // 启动失败的原因已由编排器落成 lastError（或就是被拒的异常本身）；只说「失败」用户没法判断下一步。
        const reason = startFailure || task.value?.lastError?.message || (busy.value ? '另一项续写操作正在执行' : '');
        notifyErrorToast_ACU(reason ? `消息已保存，但启动续写失败：${reason}` : '消息已保存，但启动续写失败。', { muteable: false });
      }
      return true;
    } catch (error) {
      if (!isViewCurrent_ACU(viewToken)) return false;
      notifyErrorToast_ACU(errorMessage_ACU(error), { muteable: false });
      refresh();
      return false;
    }
  }

  async function continueTask(): Promise<boolean> {
    const current = task.value;
    const interrupted = current?.pendingHostTurn;
    if (current?.lastError?.message === INTERRUPTED_HOST_TURN_UNCERTAIN_ACU && interrupted?.status === 'awaiting_generation') {
      const confirmed = await useDialogStore().confirm({
        title: '重新规划中断的续写',
        message: '请先核对聊天记录。确认后，将保留现有正文，从当前进度重新规划这一轮。',
        confirmLabel: '重新规划本轮',
        cancelLabel: '返回检查',
      });
      if (!confirmed) return false;
      return run_ACU(() => runtime.orchestrator.continueTask({ replanInterruptedAttemptId: interrupted.identity.attemptId }));
    }
    return run_ACU(() => runtime.orchestrator.continueTask());
  }

  /** 定向补足资料，不生成或发送宿主正文。 */
  async function repairPendingMaterials(
    modules: readonly import('../../services/ui-bridge/continuation-bridge').AgentWritableModule_ACU[],
  ): Promise<boolean> {
    if (!modules.length) return false;
    let outcome: Awaited<ReturnType<typeof runtime.orchestrator.repairPendingMaterials>> | null = null;
    const completed = await run_ACU(async () => (outcome = await runtime.orchestrator.repairPendingMaterials({ modules })));
    if (completed && outcome) {
      if (outcome.failedModules.length) toast.info(`已保留成功模块；仍待补足：${outcome.failedModules.join('、')}`);
      else toast.success('已完成所选智能续写资料模块的定向补足。');
    }
    return completed;
  }

  /**
   * 停止 Agent 循环与酒馆正文。刻意不经 run_ACU：busy 恰好在循环运行期间为 true，
   * 走 busy 闸会把停止请求静默吞掉——而那正是用户最需要停止的时刻。
   * 先递增 stopEpoch、落盘手动停止（清掉 awaiting pending），再打断酒馆生成：
   * GENERATION_STOPPED 随后的 failHostTurn 会因状态已不是 running 而 STALE 忽略，
   * 避免把手动停止改写成 retry_ready。会话 running 标记也立刻清掉，按钮才能切回发送。
   */
  async function stopTask(): Promise<void> {
    stopEpoch += 1;
    const token = captureViewToken_ACU();
    if (isAgentSessionRunning_ACU()) {
      logAgentSession_ACU({ kind: 'run_failed', title: '已停止', detail: '用户停止', ok: false });
    }
    try {
      const result = await runtime.orchestrator.stopTask();
      if (isViewCurrent_ACU(token)) acceptEnvelope_ACU(result.envelope, token);
    } catch (error) {
      if (!isViewCurrent_ACU(token)) return;
      notifyErrorToast_ACU(errorMessage_ACU(error), { muteable: false });
    } finally {
      if (isViewCurrent_ACU(token)) {
        try {
          runtime.bridge.stopHostGeneration();
        } catch {
          // 宿主 API 不可用时仍保留已落盘的停止态，避免按钮停了任务没停。
        }
        refresh();
      }
    }
  }

  async function replanRemaining(): Promise<void> {
    await run_ACU(() => runtime.orchestrator.replanRemaining());
  }

  async function replanRemainingWithInstruction(instruction: string): Promise<boolean> {
    return run_ACU(() => runtime.orchestrator.replanRemaining({ instruction }));
  }

  async function retryCurrentTurn(): Promise<void> {
    await run_ACU(() => runtime.orchestrator.retryCurrentTurn());
  }

  async function acceptOutline(outline: StageOutline_ACU): Promise<boolean> {
    const epochAtStart = stopEpoch;
    const accepted = await run_ACU(() => runtime.orchestrator.acceptOutline({ outline }));
    // 「确认大纲并继续」：确认落盘后接着续跑；确认期间点了停止则不再点火（上游 c9afb631）。
    if (accepted && stopEpoch === epochAtStart && canContinue.value) await continueTask();
    return accepted;
  }

  async function abandonAndCreate(newOriginInstruction: string): Promise<boolean> {
    const succeeded = await run_ACU(() => runtime.orchestrator.abandonAndCreate({ originInstruction: newOriginInstruction, confirmAbandon: true }));
    if (succeeded) originInstruction.value = '';
    return succeeded;
  }

  /**
   * 保存续写设置。
   *
   * Agent 正在规划时编排器以 CONTINUATION_OPERATION_BUSY 拒绝写入——这不是错误而是时机问题，
   * 返回 'busy' 让页面静默排队重试，而不是弹错误吐司把用户的改动丢掉。
   * @param settings 规范化后的完整设置
   * @returns 'saved' 已落盘；'busy' 暂时写不进（稍后重试）；'failed' 校验或持久化失败（已吐司）
   */
  async function saveSettings(settings: ContinuationSettings_ACU): Promise<'saved' | 'busy' | 'failed' | 'stale'> {
    if (busy.value) return 'busy';
    const token = captureViewToken_ACU();
    busy.value = true;
    try {
      const nextEnvelope = await runtime.orchestrator.replaceSettings({ settings });
      if (!acceptEnvelope_ACU(nextEnvelope, token)) return 'stale';
      refresh();
      return 'saved';
    } catch (error) {
      if (!isViewCurrent_ACU(token)) return 'stale';
      if (error instanceof ContinuationValidationError_ACU && error.error.code === 'CONTINUATION_OPERATION_BUSY') return 'busy';
      notifyErrorToast_ACU(errorMessage_ACU(error), { muteable: false });
      refresh();
      return 'failed';
    } finally {
      busy.value = false;
    }
  }

  /**
   * 保存用户手动编辑的当前阶段大纲。
   * @param outline 编辑后的完整大纲
   * @returns 是否保存成功
   */
  /**
   * 把某一类提示词恢复成内置默认值。
   *
   * 默认值属于领域知识，页面只负责把结果放回草稿：恢复动作本身不落盘，
   * 由设置面板既有的保存链路决定何时写入，避免绕过设置校验。
   * @param settings 当前设置草稿
   * @param kind 提示词种类
   * @returns 恢复默认值后的设置草稿
   */
  function restorePromptDefault(settings: ContinuationSettings_ACU, kind: ContinuationPromptKind_ACU): ContinuationSettings_ACU {
    return restoreContinuationPromptDefault_ACU(settings, kind);
  }

  /**
   * 解析并校验导入的提示词 JSON 包。
   * 结构：{ outlinePrompt: 段数组, agentPrompts: { main/maintainer/mainlinePlanner/beatPlanner/reviewer: 段数组 } }。
   * 任何一组校验失败即整体拒绝，绝不产生半套导入。
   * @param text 导入文件的原始文本
   * @returns 校验通过的完整提示词包
   */
  function parsePromptBundle(text: string): ContinuationPromptBundle_ACU {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error('导入文件不是合法的 JSON。');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('提示词 JSON 必须是对象（含 outlinePrompt 与 agentPrompts）。');
    const record = raw as Record<string, unknown>;
    const agentRaw = record.agentPrompts;
    if (!agentRaw || typeof agentRaw !== 'object' || Array.isArray(agentRaw)) throw new Error('提示词 JSON 缺少 agentPrompts 对象。');
    try {
      const outlinePrompt = validateContinuationPromptSegments_ACU(record.outlinePrompt, 'load');
      const agentRecord = agentRaw as Record<string, unknown>;
      const defaults = buildDefaultContinuationAgentPrompts_ACU();
      const agentPrompts = {} as ContinuationSettings_ACU['agentPrompts'];
      for (const key of CONTINUATION_AGENT_PROMPT_KEYS_ACU) {
        agentPrompts[key] = validateContinuationPromptSegments_ACU(agentRecord[key] ?? defaults[key], 'load');
      }
      return { outlinePrompt, agentPrompts };
    } catch (error) {
      throw new Error(`提示词校验失败：${errorMessage_ACU(error)}`);
    }
  }

  /** base：编辑底稿所属阶段与 revision，由编排器校验未被更新过。 */
  async function saveActiveOutline(outline: StageOutline_ACU, base?: { stageId: string; revision: number } | null): Promise<boolean> {
    return run_ACU(() => runtime.orchestrator.replaceActiveOutline(base
      ? { outline, expectedStageId: base.stageId, expectedRevision: base.revision }
      : { outline }));
  }

  /**
   * 一键清空：丢弃任务、Agent 会话记录与本地资料快照，正文楼层不动。
   * @returns 是否清空成功
   */
  async function clearData(): Promise<boolean> {
    if (busy.value) return false;
    const token = captureViewToken_ACU();
    busy.value = true;
    try {
      const result = await runtime.orchestrator.clearContinuationData();
      if (!isViewCurrent_ACU(token) || !acceptEnvelope_ACU(result.envelope, token)) return false;
      refresh();
      toast.success('已清空续写任务、会话记录与本地资料，正文未改动。');
      return true;
    } catch (error) {
      if (!isViewCurrent_ACU(token)) return false;
      notifyErrorToast_ACU(errorMessage_ACU(error), { muteable: false });
      refresh();
      return false;
    } finally {
      busy.value = false;
    }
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
