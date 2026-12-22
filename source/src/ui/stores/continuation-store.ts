import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import {
  CONTINUATION_MATERIAL_MODULE_IDS,
  type AgentPendingFix,
  type ContinuationMaterialItem,
  type ContinuationMaterialModuleId,
  type ContinuationRunAction,
  type ContinuationRunRequest,
  type ContinuationRunResult,
  type ContinuationSessionState,
  type ContinuationSettings,
  type ContinuationStage,
  type ContinuationStopReason,
  type ContinuationTask,
  type ContinuationTaskStatus,
  type ContinuationTimelineEntry,
  type ContinuationWritableModuleId,
  type PendingFixCard,
  type StageOutline,
} from '../../core/types/continuation';
import { estimateTokens } from '../../core/utils/token-estimate';
import {
  buildPendingFixCard,
  getContinuationModuleLabel,
  parseStageOutlineFromText,
  type ContinuationPendingFixEntry,
  type ContinuationPendingFixState,
} from '../../services/continuation';
import { getUiRuntimeBridge, type UiRuntimeBridge } from './runtime-bridge';

export interface ContinuationSnapshot extends Partial<ContinuationSessionState> {
  task?: ContinuationTask | null;
  materials?: ContinuationMaterialItem[];
  pendingFixes?: Array<ContinuationPendingFixEntry | AgentPendingFix>;
  settings?: ContinuationSettings | null;
}

export interface ContinuationTemplatePresetSummary {
  name: string;
  builtin: boolean;
  isDefault: boolean;
  sheetCount?: number;
  updatedAt?: number;
}

export interface TemplateAssistantReply {
  ok: boolean;
  reply: string;
  draftId?: string;
  changedSheets?: string[];
  error?: string;
}

export interface ContinuationStoreBridge {
  getContinuationRuntimeState?(): ContinuationSnapshot | Promise<ContinuationSnapshot>;
  subscribeContinuationState?(listener: (snapshot: ContinuationSnapshot) => void): () => void;
  sendContinuationMessage?(request: ContinuationRunRequest): Promise<ContinuationRunResult>;
  stopContinuation?(): unknown;
  pauseContinuation?(): ContinuationRunResult | void | Promise<ContinuationRunResult | void>;
  setContinuationEnabled?(enabled: boolean): unknown;
  applyOutlineDraft?(request: ContinuationRunRequest): unknown;
  listContinuationMaterials?(): ContinuationMaterialItem[] | Promise<ContinuationMaterialItem[]>;
  importMaterials?(): ContinuationMaterialItem[] | void | Promise<ContinuationMaterialItem[] | void>;
  exportMaterials?(): string | Record<string, unknown> | void | Promise<string | Record<string, unknown> | void>;
  applyContinuationPendingFix?(module: ContinuationWritableModuleId, entry?: ContinuationPendingFixEntry): unknown;
  dismissContinuationPendingFix?(module: ContinuationWritableModuleId, entry?: ContinuationPendingFixEntry): unknown;
  retryContinuationPendingFix?(module: ContinuationWritableModuleId, entry?: ContinuationPendingFixEntry): unknown;
  listTemplatePresets?(): ContinuationTemplatePresetSummary[] | Promise<ContinuationTemplatePresetSummary[]>;
  switchTemplatePreset?(name: string): unknown;
  runTemplateAssistant?(
    instruction: string,
    options?: { selectedSheetKey?: string; signal?: AbortSignal },
  ): Promise<TemplateAssistantReply>;
  applyTemplateAssistantPreview?(draftId: string, target?: string): unknown;
  discardTemplateAssistantPreview?(): unknown;
}

export interface ContinuationFixCardView extends PendingFixCard {
  id: string;
  state: ContinuationPendingFixState;
}

export interface ContinuationMaterialRow {
  module: ContinuationMaterialModuleId;
  label: string;
  items: ContinuationMaterialItem[];
  selected: boolean;
  tokenEstimate: number;
}

let boundBridge: ContinuationStoreBridge | null = null;

export function bindContinuationBridge(bridge: ContinuationStoreBridge | null): void {
  boundBridge = bridge;
}

function resolveBridge(): ContinuationStoreBridge | null {
  if (boundBridge) return boundBridge;
  const runtime = getUiRuntimeBridge();
  return runtime ? adaptRuntimeBridge(runtime) : null;
}

function adaptRuntimeBridge(runtime: UiRuntimeBridge): ContinuationStoreBridge {
  const continuation = runtime.continuation as unknown as UiRuntimeBridge['continuation'] & Partial<ContinuationStoreBridge>;
  const taskSource = continuation as unknown as {
    getTask?(): ContinuationTask | null | Promise<ContinuationTask | null>;
  };
  return {
    getContinuationRuntimeState: async () => {
      const state = await runtime.continuation.getSessionState();
      if (typeof taskSource.getTask === 'function') {
        try {
          return { ...state, task: await taskSource.getTask() };
        } catch {
          // Session fields remain usable even when the active task snapshot cannot be read.
        }
      }
      return { ...state };
    },
    subscribeContinuationState: (listener) =>
      runtime.continuation.subscribeSession((state) => listener({ ...state })),
    sendContinuationMessage: (request) => {
      if (request.action === 'send_message' && typeof request.message === 'string' && request.message.trim()) {
        return runtime.continuation.sendMessage(request.message);
      }
      return runtime.continuation.run(request);
    },
    stopContinuation: () => runtime.continuation.stop(),
    setContinuationEnabled: (enabled) => runtime.continuation.setEnabled(enabled),
    applyOutlineDraft: (request) => runtime.continuation.run(request),
    listTemplatePresets: async () => {
      const presets = await runtime.template.listTemplatePresets();
      return presets.map((preset) => ({
        name: preset.name,
        builtin: false,
        isDefault: preset.isDefault === true,
        updatedAt: preset.updatedAt,
      }));
    },
    switchTemplatePreset: (name) => runtime.template.switchChatTemplate(name),
    runTemplateAssistant: (instruction, options) =>
      runtime.template.sendTemplateAssistantMessage(instruction, { signal: options?.signal ?? null }),
    applyTemplateAssistantPreview: (draftId) => runtime.template.commitTemplateAssistantDraft(draftId),
    ...(typeof continuation.listContinuationMaterials === 'function'
      ? { listContinuationMaterials: () => continuation.listContinuationMaterials!() }
      : {}),
    ...(typeof continuation.importMaterials === 'function'
      ? { importMaterials: () => continuation.importMaterials!() }
      : {}),
    ...(typeof continuation.exportMaterials === 'function'
      ? { exportMaterials: () => continuation.exportMaterials!() }
      : {}),
    ...(typeof continuation.applyContinuationPendingFix === 'function'
      ? { applyContinuationPendingFix: (module, entry) => continuation.applyContinuationPendingFix!(module, entry) }
      : {}),
    ...(typeof continuation.dismissContinuationPendingFix === 'function'
      ? {
          dismissContinuationPendingFix: (module, entry) =>
            continuation.dismissContinuationPendingFix!(module, entry),
        }
      : {}),
    ...(typeof continuation.retryContinuationPendingFix === 'function'
      ? { retryContinuationPendingFix: (module, entry) => continuation.retryContinuationPendingFix!(module, entry) }
      : {}),
  };
}

function cloneValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null)) as T;
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误');
}

function isOkResult(value: unknown): boolean {
  if (value === false) return false;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (record.ok === false || record.saved === false) return false;
  }
  return true;
}

function isRunResult(value: unknown): value is ContinuationRunResult {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof (value as Record<string, unknown>).ok === 'boolean' &&
      typeof (value as Record<string, unknown>).action === 'string',
  );
}

const TASK_STATUS_LABELS: Record<ContinuationTaskStatus, string> = {
  drafting: '草拟中',
  awaiting_outline_review: '等待确认大纲',
  paused: '已暂停',
  running: '续写中',
  stopping_after_inflight: '等待当前回合结束后停止',
  completed: '已完成',
  abandoned: '已放弃',
  failed: '已失败',
};

function normalizePendingFixEntries(
  raw: Array<ContinuationPendingFixEntry | AgentPendingFix> | null | undefined,
): ContinuationPendingFixEntry[] {
  const entries: ContinuationPendingFixEntry[] = [];
  (raw ?? []).forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    if ('card' in item && 'state' in item && 'id' in item) {
      entries.push(cloneValue(item as ContinuationPendingFixEntry));
      return;
    }
    const fix = item as AgentPendingFix;
    if (!fix.module) return;
    entries.push({
      id: `${fix.module}:${fix.rangeStartIndex}-${fix.rangeEndIndex}#${index + 1}`,
      module: fix.module,
      card: buildPendingFixCard(fix),
      fix: cloneValue(fix),
      state: 'pending',
      updatedAt: fix.updatedAt ?? Date.now(),
    });
  });
  return entries;
}

export const useContinuationStore = defineStore('ub-continuation', () => {
  const enabled = ref(false);
  const chatIdentity = ref('');
  const task = ref<ContinuationTask | null>(null);
  const sessionStatus = ref<ContinuationTaskStatus | null>(null);
  const stageNumber = ref<number | null>(null);
  const completedTurns = ref(0);
  const totalTurns = ref<number | null>(null);
  const running = ref(false);
  const awaitingHost = ref(false);
  const stopReason = ref<ContinuationStopReason | null>(null);
  const deadlineAt = ref<number | null>(null);
  const deadlineText = ref('');
  const updatedAt = ref<number | null>(null);
  const statusText = ref('');
  const lastError = ref<string | null>(null);
  const messageDraft = ref('');
  const sending = ref(false);
  const busyAction = ref<string | null>(null);
  const outlineDraftText = ref('');
  const outlineDraftError = ref<string | null>(null);

  const materials = ref<ContinuationMaterialItem[]>([]);
  const selectedModules = ref<ContinuationMaterialModuleId[]>([...CONTINUATION_MATERIAL_MODULE_IDS]);
  const pendingFixEntries = ref<ContinuationPendingFixEntry[]>([]);
  const subscriptionConnected = ref(false);

  const templatePresets = ref<ContinuationTemplatePresetSummary[]>([]);
  const activeTemplatePresetName = ref('');
  const templateAssistantPrompt = ref('');
  const templateAssistantBusy = ref(false);
  const templateAssistantStatusText = ref('');
  const templateAssistantReply = ref('');
  const templateAssistantDraftId = ref<string | null>(null);
  const templateAssistantChangedSheets = ref<string[]>([]);
  const templateAssistantError = ref<string | null>(null);
  const templateAssistantApplied = ref(false);

  let unsubscribeState: (() => void) | null = null;
  let templateAssistantController: AbortController | null = null;

  const activeStage = computed<ContinuationStage | null>(() => {
    const current = task.value;
    if (!current) return null;
    return current.stages.find((stage) => stage.stageId === current.activeStageId) ?? current.stages[current.stages.length - 1] ?? null;
  });
  const activeRevision = computed(() => {
    const stage = activeStage.value;
    if (!stage) return null;
    return stage.revisions.find((revision) => revision.revision === stage.activeRevision) ?? stage.revisions[stage.revisions.length - 1] ?? null;
  });
  const stages = computed<ContinuationStage[]>(() => task.value?.stages ?? []);
  const entries = computed<ContinuationTimelineEntry[]>(() => task.value?.timeline ?? []);

  const session = computed<ContinuationSessionState>(() => ({
    enabled: enabled.value,
    chatIdentity: chatIdentity.value,
    taskId: task.value?.taskId ?? null,
    status: sessionStatus.value,
    stageNumber: stageNumber.value,
    completedTurns: completedTurns.value,
    totalTurns: totalTurns.value,
    running: running.value,
    awaitingHost: awaitingHost.value,
    stopReason: stopReason.value,
    lastError: task.value?.lastError ?? null,
    deadlineAt: deadlineAt.value,
    updatedAt: updatedAt.value,
  }));

  const materialRows = computed<ContinuationMaterialRow[]>(() =>
    CONTINUATION_MATERIAL_MODULE_IDS.map((module) => {
      const items = materials.value.filter((item) => item.module === module);
      const tokens = items.reduce((sum, item) => sum + estimateTokens(item.content ?? ''), 0);
      return {
        module,
        label: getContinuationModuleLabel(module),
        items,
        selected: selectedModules.value.includes(module),
        tokenEstimate: tokens,
      };
    }),
  );
  const selectedMaterialItems = computed(() =>
    materials.value.filter((item) => selectedModules.value.includes(item.module)),
  );
  const materialTokenEstimate = computed(() =>
    materialRows.value.filter((row) => row.selected).reduce((sum, row) => sum + row.tokenEstimate, 0),
  );
  const materialTokenEstimateText = computed(() => `约 ${materialTokenEstimate.value} tokens`);

  const pendingFixCards = computed<ContinuationFixCardView[]>(() =>
    pendingFixEntries.value.map((entry) => ({ ...entry.card, id: entry.id, state: entry.state })),
  );
  const openPendingFixCards = computed(() => pendingFixCards.value.filter((card) => card.state === 'pending'));

  function syncStatusText(): void {
    const base = sessionStatus.value ? TASK_STATUS_LABELS[sessionStatus.value] ?? sessionStatus.value : '未开始';
    statusText.value = awaitingHost.value ? `${base}（等待宿主生成）` : base;
  }

  function syncDeadlineText(now = Date.now()): void {
    const at = deadlineAt.value;
    if (!at) {
      deadlineText.value = '';
      return;
    }
    const remaining = at - now;
    if (remaining <= 0) {
      deadlineText.value = '已到达时限';
      return;
    }
    const totalSeconds = Math.floor(remaining / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    deadlineText.value = `剩余 ${minutes}:${String(seconds).padStart(2, '0')}`;
  }

  function refreshClock(now = Date.now()): void {
    syncDeadlineText(now);
  }

  function applyTask(next: ContinuationTask | null): void {
    task.value = next ? cloneValue(next) : null;
    const current = task.value;
    if (!current) {
      sessionStatus.value = null;
      stageNumber.value = null;
      completedTurns.value = 0;
      totalTurns.value = null;
      running.value = false;
      awaitingHost.value = false;
      stopReason.value = null;
      deadlineAt.value = null;
      updatedAt.value = null;
      lastError.value = null;
      syncStatusText();
      syncDeadlineText();
      return;
    }
    sessionStatus.value = current.status;
    const active = current.stages.find((stage) => stage.stageId === current.activeStageId) ?? current.stages[current.stages.length - 1] ?? null;
    stageNumber.value = active?.stageNumber ?? null;
    completedTurns.value = active?.completedTurns ?? 0;
    const revision = active
      ? active.revisions.find((item) => item.revision === active.activeRevision) ?? active.revisions[active.revisions.length - 1] ?? null
      : null;
    totalTurns.value = revision?.outline?.totalTurns ?? null;
    running.value = current.status === 'running' || current.status === 'stopping_after_inflight';
    awaitingHost.value = Boolean(current.pendingHostTurn);
    stopReason.value = current.stopReason;
    deadlineAt.value = current.deadlineAt;
    updatedAt.value = current.updatedAt;
    lastError.value = current.lastError?.message ?? null;
    syncStatusText();
    syncDeadlineText();
  }

  function applyRunResult(result: ContinuationRunResult | null | undefined): void {
    if (!result) return;
    if (result.envelope) {
      applyTask(result.envelope.activeTask ?? null);
    } else if (result.task !== undefined) {
      applyTask(result.task ?? null);
    }
    if (result.status) sessionStatus.value = result.status;
    if (result.stopReason !== undefined) stopReason.value = result.stopReason;
    if (result.awaitingHost !== undefined) awaitingHost.value = result.awaitingHost;
    if (result.error) lastError.value = typeof result.error === 'string' ? result.error : result.error.message;
    if (result.aborted && !lastError.value) lastError.value = '操作已取消。';
    if (result.restoredText) messageDraft.value = result.restoredText;
    syncStatusText();
    syncDeadlineText();
  }

  function applySnapshot(snapshot: ContinuationSnapshot): void {
    if (typeof snapshot.enabled === 'boolean') enabled.value = snapshot.enabled;
    if (typeof snapshot.chatIdentity === 'string') chatIdentity.value = snapshot.chatIdentity;
    if (snapshot.task !== undefined) applyTask(snapshot.task);
    if (typeof snapshot.running === 'boolean') running.value = snapshot.running;
    if (typeof snapshot.awaitingHost === 'boolean') awaitingHost.value = snapshot.awaitingHost;
    if (snapshot.status !== undefined) sessionStatus.value = snapshot.status;
    if (snapshot.stageNumber !== undefined) stageNumber.value = snapshot.stageNumber;
    if (typeof snapshot.completedTurns === 'number') completedTurns.value = snapshot.completedTurns;
    if (snapshot.totalTurns !== undefined) totalTurns.value = snapshot.totalTurns;
    if (snapshot.stopReason !== undefined) stopReason.value = snapshot.stopReason;
    if (snapshot.deadlineAt !== undefined) deadlineAt.value = snapshot.deadlineAt;
    if (snapshot.updatedAt !== undefined) updatedAt.value = snapshot.updatedAt;
    if (snapshot.lastError !== undefined) lastError.value = snapshot.lastError?.message ?? null;
    if (snapshot.materials !== undefined) materials.value = cloneValue(snapshot.materials ?? []);
    if (snapshot.pendingFixes !== undefined) pendingFixEntries.value = normalizePendingFixEntries(snapshot.pendingFixes);
    syncStatusText();
    syncDeadlineText();
  }

  async function refresh(): Promise<void> {
    const bridge = resolveBridge();
    try {
      const snapshot = await bridge?.getContinuationRuntimeState?.();
      if (snapshot) applySnapshot(snapshot);
      if (bridge?.listContinuationMaterials) {
        const loaded = await bridge.listContinuationMaterials();
        if (Array.isArray(loaded)) materials.value = cloneValue(loaded);
      }
    } catch (error) {
      lastError.value = toMessage(error);
    }
  }

  function connectSubscription(): void {
    if (unsubscribeState) return;
    const bridge = resolveBridge();
    const unsubscribe = bridge?.subscribeContinuationState?.((snapshot) => applySnapshot(snapshot));
    if (typeof unsubscribe === 'function') {
      unsubscribeState = unsubscribe;
      subscriptionConnected.value = true;
    }
  }

  function disconnectSubscription(): void {
    unsubscribeState?.();
    unsubscribeState = null;
    subscriptionConnected.value = false;
  }

  async function setEnabled(next: boolean): Promise<boolean> {
    const value = next === true;
    const previous = enabled.value;
    enabled.value = value;
    const bridge = resolveBridge();
    if (!bridge?.setContinuationEnabled) return true;
    try {
      if (!isOkResult(await bridge.setContinuationEnabled(value))) {
        enabled.value = previous;
        return false;
      }
      return true;
    } catch (error) {
      enabled.value = previous;
      lastError.value = toMessage(error);
      return false;
    }
  }

  async function dispatchRun(
    action: ContinuationRunAction,
    options: {
      message?: string;
      originInstruction?: string;
      outline?: StageOutline;
      replanInstruction?: string;
      signal?: AbortSignal | null;
    } = {},
  ): Promise<ContinuationRunResult | null> {
    if (busyAction.value && busyAction.value !== 'stop') return null;
    const bridge = resolveBridge();
    if (!bridge?.sendContinuationMessage) {
      lastError.value = '续写服务尚未接入。';
      return null;
    }
    busyAction.value = action;
    sending.value = action === 'send_message';
    try {
      const request: ContinuationRunRequest = {
        action,
        chatIdentity: chatIdentity.value || undefined,
        ...(options.message !== undefined ? { message: options.message } : {}),
        ...(options.originInstruction !== undefined ? { originInstruction: options.originInstruction } : {}),
        ...(options.outline !== undefined ? { outline: options.outline } : {}),
        ...(options.replanInstruction !== undefined ? { replanInstruction: options.replanInstruction } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      };
      const result = await bridge.sendContinuationMessage(request);
      applyRunResult(result);
      return result;
    } catch (error) {
      lastError.value = toMessage(error);
      return null;
    } finally {
      sending.value = false;
      if (busyAction.value === action) busyAction.value = null;
    }
  }

  async function startRun(originInstruction?: string): Promise<boolean> {
    const instruction = String(originInstruction ?? messageDraft.value).trim();
    if (!task.value && !instruction) {
      lastError.value = '请先填写续写目标说明。';
      return false;
    }
    const action: ContinuationRunAction = task.value ? 'continue' : 'create';
    const result = await dispatchRun(action, action === 'create' ? { originInstruction: instruction } : {});
    return Boolean(result?.ok);
  }

  async function sendMessage(text?: string): Promise<boolean> {
    const message = String(text ?? messageDraft.value).trim();
    if (!message) return false;
    if (text === undefined) messageDraft.value = '';
    const result = await dispatchRun('send_message', { message });
    return Boolean(result?.ok);
  }

  async function applyOutline(text?: string): Promise<boolean> {
    const outline = parseStageOutlineFromText(String(text ?? outlineDraftText.value));
    if (!outline) {
      outlineDraftError.value = '大纲 JSON 解析失败，请检查格式。';
      return false;
    }
    outlineDraftError.value = null;
    const bridge = resolveBridge();
    if (!bridge?.applyOutlineDraft) {
      lastError.value = '续写服务尚未接入。';
      return false;
    }
    busyAction.value = 'accept_outline';
    try {
      const result = await bridge.applyOutlineDraft({
        action: 'accept_outline',
        outline,
        chatIdentity: chatIdentity.value || undefined,
      });
      if (isRunResult(result)) applyRunResult(result);
      else if (!isOkResult(result)) {
        lastError.value = '提交大纲失败。';
        return false;
      }
      return true;
    } catch (error) {
      lastError.value = toMessage(error);
      return false;
    } finally {
      if (busyAction.value === 'accept_outline') busyAction.value = null;
    }
  }

  async function stop(): Promise<boolean> {
    busyAction.value = 'stop';
    sending.value = false;
    running.value = false;
    try {
      const bridge = resolveBridge();
      const result = await bridge?.stopContinuation?.();
      if (isRunResult(result)) applyRunResult(result);
      else if (!isOkResult(result)) {
        lastError.value = '停止续写失败。';
        return false;
      }
      if (sessionStatus.value === 'running' || sessionStatus.value === 'drafting') sessionStatus.value = 'paused';
      stopReason.value = stopReason.value ?? 'manual';
      syncStatusText();
      return true;
    } catch (error) {
      lastError.value = toMessage(error);
      return false;
    } finally {
      if (busyAction.value === 'stop') busyAction.value = null;
    }
  }

  async function pauseRun(): Promise<boolean> {
    const bridge = resolveBridge();
    if (!bridge?.pauseContinuation) return stop();
    if (busyAction.value && busyAction.value !== 'stop') return false;
    busyAction.value = 'pause';
    try {
      const result = await bridge.pauseContinuation();
      if (isRunResult(result)) applyRunResult(result);
      else if (!isOkResult(result)) {
        lastError.value = '暂停续写失败。';
        return false;
      }
      if (!sessionStatus.value || sessionStatus.value === 'running') sessionStatus.value = 'paused';
      running.value = false;
      stopReason.value = stopReason.value ?? 'manual';
      syncStatusText();
      return true;
    } catch (error) {
      lastError.value = toMessage(error);
      return false;
    } finally {
      if (busyAction.value === 'pause') busyAction.value = null;
    }
  }

  function setMessageDraft(text: string): void {
    messageDraft.value = String(text ?? '');
  }

  function setOutlineDraftText(text: string): void {
    outlineDraftText.value = String(text ?? '');
    outlineDraftError.value = null;
  }

  function setMaterialModuleSelected(module: ContinuationMaterialModuleId, selected: boolean): void {
    const has = selectedModules.value.includes(module);
    if (selected && !has) selectedModules.value = [...selectedModules.value, module];
    else if (!selected && has) selectedModules.value = selectedModules.value.filter((item) => item !== module);
  }

  function toggleMaterialModule(module: ContinuationMaterialModuleId): void {
    setMaterialModuleSelected(module, !selectedModules.value.includes(module));
  }

  function selectAllMaterialModules(): void {
    selectedModules.value = [...CONTINUATION_MATERIAL_MODULE_IDS];
  }

  function clearMaterialSelection(): void {
    selectedModules.value = [];
  }

  async function refreshMaterials(): Promise<void> {
    const bridge = resolveBridge();
    if (!bridge?.listContinuationMaterials) return;
    try {
      const loaded = await bridge.listContinuationMaterials();
      if (Array.isArray(loaded)) materials.value = cloneValue(loaded);
    } catch (error) {
      lastError.value = toMessage(error);
    }
  }

  async function importMaterials(): Promise<boolean> {
    const bridge = resolveBridge();
    if (!bridge?.importMaterials) {
      lastError.value = '续写资料服务尚未接入。';
      return false;
    }
    try {
      const result = await bridge.importMaterials();
      if (Array.isArray(result)) materials.value = cloneValue(result);
      return isOkResult(result);
    } catch (error) {
      lastError.value = toMessage(error);
      return false;
    }
  }

  async function exportMaterials(): Promise<string | Record<string, unknown> | null> {
    const bridge = resolveBridge();
    if (!bridge?.exportMaterials) {
      lastError.value = '续写资料服务尚未接入。';
      return null;
    }
    try {
      const result = await bridge.exportMaterials();
      if (typeof result === 'string') return result;
      if (result && typeof result === 'object') return result as Record<string, unknown>;
      return null;
    } catch (error) {
      lastError.value = toMessage(error);
      return null;
    }
  }

  function clearMaterials(): void {
    materials.value = [];
  }

  async function resolvePendingFix(action: 'apply' | 'dismiss' | 'retry', id: string): Promise<boolean> {
    const entry = pendingFixEntries.value.find((item) => item.id === id);
    if (!entry) return false;
    const bridge = resolveBridge();
    try {
      let result: unknown;
      if (action === 'apply' && bridge?.applyContinuationPendingFix) {
        result = await bridge.applyContinuationPendingFix(entry.module, entry);
      } else if (action === 'dismiss' && bridge?.dismissContinuationPendingFix) {
        result = await bridge.dismissContinuationPendingFix(entry.module, entry);
      } else if (action === 'retry' && bridge?.retryContinuationPendingFix) {
        result = await bridge.retryContinuationPendingFix(entry.module, entry);
      }
      if (!isOkResult(result)) {
        lastError.value = action === 'apply' ? '应用待修复项失败。' : action === 'dismiss' ? '忽略待修复项失败。' : '重试待修复项失败。';
        return false;
      }
      if (action === 'retry') {
        const nextAttempts = (Number(entry.card.attempts) || 0) + 1;
        entry.card = { ...entry.card, attempts: nextAttempts };
        entry.fix.attempts = nextAttempts;
      } else {
        entry.state = action === 'apply' ? 'applied' : 'dismissed';
      }
      entry.updatedAt = Date.now();
      return true;
    } catch (error) {
      lastError.value = toMessage(error);
      return false;
    }
  }

  const applyPendingFix = (id: string): Promise<boolean> => resolvePendingFix('apply', id);
  const dismissPendingFix = (id: string): Promise<boolean> => resolvePendingFix('dismiss', id);
  const retryPendingFix = (id: string): Promise<boolean> => resolvePendingFix('retry', id);

  async function refreshTemplatePresets(): Promise<void> {
    const bridge = resolveBridge();
    if (!bridge?.listTemplatePresets) return;
    try {
      const presets = await bridge.listTemplatePresets();
      if (Array.isArray(presets)) templatePresets.value = cloneValue(presets);
    } catch (error) {
      templateAssistantError.value = toMessage(error);
    }
  }

  async function switchTemplatePreset(name: string): Promise<boolean> {
    const target = String(name ?? '').trim();
    if (!target) return false;
    const bridge = resolveBridge();
    if (!bridge?.switchTemplatePreset) {
      templateAssistantError.value = '模板预设服务尚未接入。';
      return false;
    }
    try {
      if (!isOkResult(await bridge.switchTemplatePreset(target))) {
        templateAssistantError.value = '切换模板预设失败。';
        return false;
      }
      activeTemplatePresetName.value = target;
      return true;
    } catch (error) {
      templateAssistantError.value = toMessage(error);
      return false;
    }
  }

  function setTemplateAssistantPrompt(text: string): void {
    templateAssistantPrompt.value = String(text ?? '');
  }

  async function runTemplateAssistant(
    instruction?: string,
    options?: { selectedSheetKey?: string; signal?: AbortSignal },
  ): Promise<boolean> {
    if (templateAssistantBusy.value) return false;
    const prompt = String(instruction ?? templateAssistantPrompt.value).trim();
    if (!prompt) {
      templateAssistantError.value = '请先输入要如何修改模板。';
      return false;
    }
    const bridge = resolveBridge();
    if (!bridge?.runTemplateAssistant) {
      templateAssistantError.value = '模板助手服务尚未接入。';
      return false;
    }
    const controller = new AbortController();
    if (options?.signal) {
      if (options.signal.aborted) controller.abort();
      else options.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    templateAssistantController = controller;
    templateAssistantBusy.value = true;
    templateAssistantError.value = null;
    templateAssistantApplied.value = false;
    templateAssistantStatusText.value = '正在生成模板修改建议…';
    try {
      const result = await bridge.runTemplateAssistant(prompt, {
        selectedSheetKey: options?.selectedSheetKey,
        signal: controller.signal,
      });
      if (result.ok === false) {
        templateAssistantError.value = result.error || '生成模板修改建议失败。';
        templateAssistantStatusText.value = '';
        return false;
      }
      templateAssistantReply.value = result.reply ?? '';
      templateAssistantDraftId.value = result.draftId ?? null;
      templateAssistantChangedSheets.value = Array.isArray(result.changedSheets) ? [...result.changedSheets] : [];
      templateAssistantStatusText.value = result.reply || '模板修改建议已生成。';
      return true;
    } catch (error) {
      templateAssistantError.value = controller.signal.aborted ? '已停止生成模板建议。' : toMessage(error);
      templateAssistantStatusText.value = '';
      return false;
    } finally {
      if (templateAssistantController === controller) templateAssistantController = null;
      templateAssistantBusy.value = false;
    }
  }

  async function applyTemplateAssistant(target?: string): Promise<boolean> {
    const draftId = templateAssistantDraftId.value;
    if (!draftId) {
      templateAssistantError.value = '当前没有可应用的模板修改建议。';
      return false;
    }
    const bridge = resolveBridge();
    if (!bridge?.applyTemplateAssistantPreview) {
      templateAssistantError.value = '模板助手服务尚未接入。';
      return false;
    }
    try {
      const result = await bridge.applyTemplateAssistantPreview(draftId, target);
      if (!isOkResult(result)) {
        templateAssistantError.value = '应用模板修改失败。';
        return false;
      }
      templateAssistantReply.value = '';
      templateAssistantDraftId.value = null;
      templateAssistantChangedSheets.value = [];
      templateAssistantApplied.value = true;
      templateAssistantStatusText.value = '模板修改已应用。';
      return true;
    } catch (error) {
      templateAssistantError.value = toMessage(error);
      return false;
    }
  }

  async function discardTemplateAssistant(): Promise<void> {
    const bridge = resolveBridge();
    try {
      await bridge?.discardTemplateAssistantPreview?.();
    } catch {
      // Discarding a local draft must not fail the UI action.
    }
    templateAssistantReply.value = '';
    templateAssistantDraftId.value = null;
    templateAssistantChangedSheets.value = [];
    templateAssistantError.value = null;
    templateAssistantApplied.value = false;
    templateAssistantStatusText.value = '';
  }

  function cancelTemplateAssistant(): void {
    templateAssistantController?.abort();
    templateAssistantController = null;
    templateAssistantBusy.value = false;
    templateAssistantError.value = '已停止生成模板建议。';
    templateAssistantStatusText.value = '';
  }

  return {
    enabled,
    chatIdentity,
    task,
    sessionStatus,
    stageNumber,
    completedTurns,
    totalTurns,
    running,
    awaitingHost,
    stopReason,
    deadlineAt,
    deadlineText,
    updatedAt,
    statusText,
    lastError,
    messageDraft,
    sending,
    busyAction,
    outlineDraftText,
    outlineDraftError,
    materials,
    selectedModules,
    pendingFixEntries,
    subscriptionConnected,
    templatePresets,
    activeTemplatePresetName,
    templateAssistantPrompt,
    templateAssistantBusy,
    templateAssistantStatusText,
    templateAssistantReply,
    templateAssistantDraftId,
    templateAssistantChangedSheets,
    templateAssistantError,
    templateAssistantApplied,
    activeStage,
    activeRevision,
    stages,
    entries,
    session,
    materialRows,
    selectedMaterialItems,
    materialTokenEstimate,
    materialTokenEstimateText,
    pendingFixCards,
    openPendingFixCards,
    refresh,
    refreshClock,
    connectSubscription,
    disconnectSubscription,
    setEnabled,
    startRun,
    sendMessage,
    applyOutline,
    stop,
    pauseRun,
    setMessageDraft,
    setOutlineDraftText,
    setMaterialModuleSelected,
    toggleMaterialModule,
    selectAllMaterialModules,
    clearMaterialSelection,
    refreshMaterials,
    importMaterials,
    exportMaterials,
    clearMaterials,
    applyPendingFix,
    dismissPendingFix,
    retryPendingFix,
    refreshTemplatePresets,
    switchTemplatePreset,
    setTemplateAssistantPrompt,
    runTemplateAssistant,
    applyTemplateAssistant,
    discardTemplateAssistant,
    cancelTemplateAssistant,
  };
});
