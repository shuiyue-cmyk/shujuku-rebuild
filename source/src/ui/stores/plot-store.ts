import { computed, reactive, ref } from 'vue';
import { defineStore } from 'pinia';
import {
  createDefaultDecisionRecallSettings,
  createDefaultFlightModeSettings,
  createDefaultPlotSettings,
  normalizeDecisionRecallSettings,
} from '../../core/defaults';
import type {
  AutoLoopState,
  DecisionRecallConfig,
  DecisionRecallResult,
  FlightModeTransitionResult,
  PlotPreset,
  PlotTask,
} from '../../core/types/plot';
import type { PlotPromptPreset, UnbirthSettings } from '../../core/types/settings';
import { getUiRuntimeBridge, type UiRuntimeBridge } from './runtime-bridge';

export interface PlotStateSnapshot {
  enabled: boolean;
  pendingDisguiseEnabled: boolean;
  presets: PlotPreset[];
  defaultPresetName: string;
  activePresetName: string;
  pageApiPresetName: string;
  taskApiOverrides: Record<string, string>;
  decisionRecall: DecisionRecallConfig;
  flightMode: { enabled: boolean };
  autoLoop?: AutoLoopState;
}

export interface PlotStoreBridge {
  getPlotState?(): PlotStateSnapshot | Promise<PlotStateSnapshot>;
  setPlotEnabled?(enabled: boolean): unknown;
  setPendingDisguise?(enabled: boolean): unknown;
  switchPlotPreset?(name: string): unknown;
  setDefaultPlotPreset?(name: string): unknown;
  savePlotPreset?(preset: PlotPreset, originalName?: string): unknown;
  deletePlotPreset?(name: string): unknown;
  importPlotPresets?(payload: unknown): PlotPreset[] | void | Promise<PlotPreset[] | void>;
  exportPlotPresets?(): unknown;
  setPlotPageApiPreset?(name: string): unknown;
  setPlotTaskApiPreset?(taskId: string, name: string): unknown;
  patchDecisionRecall?(patch: Partial<DecisionRecallConfig>): unknown;
  testDecisionRecall?(input: string, signal?: AbortSignal): Promise<DecisionRecallResult>;
  setFlightMode?(enabled: boolean): FlightModeTransitionResult | boolean | void | Promise<FlightModeTransitionResult | boolean | void>;
  getAutoLoopState?(): AutoLoopState | Promise<AutoLoopState>;
  startAutoLoop?(): unknown;
  pauseAutoLoop?(): unknown;
  stopAutoLoop?(): unknown;
}

export interface DecisionRecallView {
  enabled: boolean;
  engine: DecisionRecallConfig['engine'];
  mode: DecisionRecallConfig['mode'];
  replacePlotRecallTasks: boolean;
  standaloneActive: boolean;
}

let boundBridge: PlotStoreBridge | null = null;

export function bindPlotBridge(bridge: PlotStoreBridge | null): void {
  boundBridge = bridge;
}

function resolveBridge(): PlotStoreBridge | null {
  if (boundBridge) return boundBridge;
  const runtime = getUiRuntimeBridge();
  return runtime ? adaptRuntimeBridge(runtime) : null;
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

function createEmptyAutoLoopState(): AutoLoopState {
  return {
    enabled: false,
    active: false,
    currentIteration: 0,
    retryCount: 0,
    startedAt: null,
    deadlineAt: null,
    lastRunAt: null,
    stopReason: null,
    lastError: null,
  };
}

function basePlotPreset(): PlotPreset {
  const [builtin] = createDefaultPlotSettings().promptPresets;
  return builtin
    ? (cloneValue(builtin) as unknown as PlotPreset)
    : { name: '', promptGroup: [], extractTags: '', contextExtractRules: [], contextExcludeRules: [], plotTasks: [] };
}

function normalizeImportedPreset(raw: unknown): PlotPreset | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  const name = typeof candidate.name === 'string' ? candidate.name.trim() : '';
  if (!name) return null;
  const base = basePlotPreset();
  return {
    ...base,
    ...(candidate as Partial<PlotPreset>),
    name,
    plotTasks: Array.isArray(candidate.plotTasks) ? cloneValue(candidate.plotTasks as PlotTask[]) : base.plotTasks,
    contextExtractRules: Array.isArray(candidate.contextExtractRules)
      ? cloneValue(candidate.contextExtractRules as PlotPreset['contextExtractRules'])
      : base.contextExtractRules,
    contextExcludeRules: Array.isArray(candidate.contextExcludeRules)
      ? cloneValue(candidate.contextExcludeRules as PlotPreset['contextExcludeRules'])
      : base.contextExcludeRules,
  };
}

function extractImportedPresets(payload: unknown): PlotPreset[] {
  let parsed: unknown = payload;
  if (typeof payload === 'string') {
    try {
      parsed = JSON.parse(payload);
    } catch {
      return [];
    }
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).presets)
      ? ((parsed as Record<string, unknown>).presets as unknown[])
      : [parsed];
  return list
    .map(normalizeImportedPreset)
    .filter((preset): preset is PlotPreset => preset !== null);
}

function toPresetList(raw: readonly unknown[] | null | undefined): PlotPreset[] {
  return (raw ?? []).map(normalizeImportedPreset).filter((preset): preset is PlotPreset => preset !== null);
}

function adaptRuntimeBridge(runtime: UiRuntimeBridge): PlotStoreBridge {
  const readSnapshot = async (): Promise<PlotStateSnapshot> => {
    const settings = runtime.settings.getSettings();
    const plot = settings.plotSettings;
    const scope = runtime.runtime.getChatScope();
    const bindings = settings.plotPresetBindings ?? {};
    const binding = bindings[scope.isolationKey] ?? bindings[scope.chatKey] ?? bindings[scope.chatId];
    const presets = toPresetList(plot?.promptPresets ?? []);
    const activeName = String(plot?.name || binding?.presetName || plot?.lastUsedPresetName || '');
    const overrides: Record<string, string> = {};
    for (const [key, value] of Object.entries(settings.plotTaskApiPresetOverridesById ?? {})) {
      if (typeof value === 'string' && value.trim()) overrides[key] = value.trim();
    }
    let autoLoopState: AutoLoopState | undefined;
    try {
      const auto = await runtime.plot.getAutoLoopState();
      autoLoopState = {
        ...createEmptyAutoLoopState(),
        enabled: auto.enabled === true,
        active: auto.active === true,
        currentIteration: Number(auto.iteration) || 0,
        deadlineAt: auto.deadlineAt ?? null,
      };
    } catch {
      // Auto-loop state is optional for opening the plot page.
    }
    return {
      enabled: plot?.enabled === true,
      pendingDisguiseEnabled: plot?.pendingDisguiseEnabled === true,
      presets,
      defaultPresetName: String(plot?.lastUsedPresetName ?? ''),
      activePresetName: activeName,
      pageApiPresetName: String(settings.plotApiPreset ?? ''),
      taskApiOverrides: overrides,
      decisionRecall: normalizeDecisionRecallSettings(
        settings.decisionRecallSettings ?? settings.decisionRecallConfig ?? {},
      ) as DecisionRecallConfig,
      flightMode: { enabled: settings.flightModeConfig?.enabled === true },
      autoLoop: autoLoopState,
    };
  };

  return {
    getPlotState: readSnapshot,
    setPlotEnabled: (value) =>
      runtime.settings.transactSettings(['plotSettings'], (draft) => {
        draft.plotSettings = { ...draft.plotSettings, enabled: value };
      }),
    setPendingDisguise: (value) =>
      runtime.settings.transactSettings(['plotSettings'], (draft) => {
        draft.plotSettings = { ...draft.plotSettings, pendingDisguiseEnabled: value };
      }),
    switchPlotPreset: (name) => runtime.plot.switchPlotPreset(name),
    setDefaultPlotPreset: (name) => runtime.plot.setDefaultPlotPreset(name),
    savePlotPreset: (preset, originalName) =>
      runtime.plot.savePlotPreset(preset as unknown as PlotPromptPreset, originalName),
    deletePlotPreset: (name) => runtime.plot.deletePlotPreset(name),
    importPlotPresets: async (payload) => {
      const imported = extractImportedPresets(payload);
      if (!imported.length) return [];
      const result = runtime.settings.transactSettings(['plotSettings'], (draft) => {
        const existing = Array.isArray(draft.plotSettings.promptPresets) ? [...draft.plotSettings.promptPresets] : [];
        for (const preset of imported) {
          const index = existing.findIndex((item) => item.name === preset.name);
          const converted = cloneValue(preset) as unknown as PlotPromptPreset;
          if (index >= 0) existing.splice(index, 1, converted);
          else existing.push(converted);
        }
        draft.plotSettings = { ...draft.plotSettings, promptPresets: existing };
      });
      if (!result.ok) throw new Error(result.message || '导入剧情推进预设失败。');
      return imported;
    },
    exportPlotPresets: async () => (await readSnapshot()).presets,
    setPlotPageApiPreset: (name) =>
      runtime.settings.transactSettings(['plotApiPreset'], (draft) => {
        draft.plotApiPreset = name;
      }),
    setPlotTaskApiPreset: (taskId, name) =>
      runtime.settings.transactSettings(['plotTaskApiPresetOverridesById'], (draft) => {
        const next = { ...(draft.plotTaskApiPresetOverridesById ?? {}) };
        if (name) next[taskId] = name;
        else delete next[taskId];
        draft.plotTaskApiPresetOverridesById = next;
      }),
    patchDecisionRecall: (patch) => {
      const settings = runtime.settings.getSettings();
      const next = normalizeDecisionRecallSettings({
        ...(settings.decisionRecallSettings ?? settings.decisionRecallConfig ?? {}),
        ...patch,
      });
      return runtime.settings.transactSettings(['decisionRecallSettings'], (draft) => {
        draft.decisionRecallSettings = cloneValue(next) as unknown as UnbirthSettings['decisionRecallSettings'];
      });
    },
    setFlightMode: (enabled) => runtime.plot.setFlightMode(enabled),
    getAutoLoopState: async () => {
      const auto = await runtime.plot.getAutoLoopState();
      return {
        ...createEmptyAutoLoopState(),
        enabled: auto.enabled === true,
        active: auto.active === true,
        currentIteration: Number(auto.iteration) || 0,
        deadlineAt: auto.deadlineAt ?? null,
      };
    },
    startAutoLoop: () => runtime.plot.startAutoLoop(),
    stopAutoLoop: () => runtime.plot.stopAutoLoop(),
  };
}

function formatRecallResult(result: DecisionRecallResult): string {
  if (result.status === 'aborted') return '测试已取消。';
  if (result.status === 'skipped') return `已跳过：${result.message}`;
  const lines = [
    `候选 ${result.candidateCount} 条，选中 ${result.selected.length} 条（固定 ${result.fixed.length} 条），来源：${result.candidateSource}。`,
  ];
  if (result.failedBatchCount > 0) lines.push(`有 ${result.failedBatchCount}/${result.batchCount} 组打分失败。`);
  for (const row of result.selected) {
    const scored = result.scored.find((entry) => entry.row.rowKey === row.rowKey);
    lines.push(`· ${row.indexCode || row.rowKey}${scored ? `（${scored.score.toFixed(2)} 分）` : '（固定）'} ${row.summary}`);
  }
  return lines.join('\n');
}

export const usePlotStore = defineStore('ub-plot', () => {
  const enabled = ref(false);
  const pendingDisguiseEnabled = ref(false);
  const presets = ref<PlotPreset[]>([]);
  const defaultPresetName = ref('');
  const activePresetName = ref('');
  const pageApiPresetName = ref('');
  const taskApiOverrides = ref<Record<string, string>>({});
  const decisionRecallConfig = ref<DecisionRecallConfig>(
    normalizeDecisionRecallSettings(createDefaultDecisionRecallSettings()) as DecisionRecallConfig,
  );
  const recallTestInput = ref('');
  const recallTestOutput = ref('');
  const recallTestBusy = ref(false);
  const flightMode = reactive({ enabled: createDefaultFlightModeSettings().enabled === true, busy: false });
  const autoLoop = reactive<AutoLoopState>(createEmptyAutoLoopState());
  const autoLoopBusy = ref(false);
  const busyAction = ref<string | null>(null);
  const lastError = ref<string | null>(null);

  let recallTestController: AbortController | null = null;
  let taskSequence = 0;

  const decisionRecall = computed<DecisionRecallView>(() => ({
    enabled: decisionRecallConfig.value.enabled,
    engine: decisionRecallConfig.value.engine,
    mode: decisionRecallConfig.value.mode,
    replacePlotRecallTasks: decisionRecallConfig.value.replacePlotRecallTasks,
    standaloneActive: decisionRecallConfig.value.enabled && decisionRecallConfig.value.mode === 'standalone',
  }));
  const activePreset = computed(() => presets.value.find((preset) => preset.name === activePresetName.value) ?? null);
  const defaultPreset = computed(() => presets.value.find((preset) => preset.name === defaultPresetName.value) ?? null);
  const activeTasks = computed(() => {
    const tasks = activePreset.value?.plotTasks ?? [];
    return [...tasks].sort((a, b) => (Number(a.stage) || 0) - (Number(b.stage) || 0) || (Number(a.order) || 0) - (Number(b.order) || 0));
  });

  function findPreset(name?: string): PlotPreset | null {
    const target = name ?? activePresetName.value;
    return presets.value.find((preset) => preset.name === target) ?? null;
  }

  function applySnapshot(snapshot: PlotStateSnapshot): void {
    enabled.value = snapshot.enabled === true;
    pendingDisguiseEnabled.value = snapshot.pendingDisguiseEnabled === true;
    presets.value = cloneValue(snapshot.presets ?? []);
    defaultPresetName.value = String(snapshot.defaultPresetName ?? '');
    activePresetName.value = String(snapshot.activePresetName ?? '');
    pageApiPresetName.value = String(snapshot.pageApiPresetName ?? '');
    taskApiOverrides.value = { ...(snapshot.taskApiOverrides ?? {}) };
    decisionRecallConfig.value = normalizeDecisionRecallSettings(
      snapshot.decisionRecall ?? decisionRecallConfig.value,
    ) as DecisionRecallConfig;
    flightMode.enabled = snapshot.flightMode?.enabled === true;
    if (snapshot.autoLoop) Object.assign(autoLoop, snapshot.autoLoop);
  }

  async function refresh(): Promise<void> {
    busyAction.value = 'refresh';
    lastError.value = null;
    try {
      const snapshot = await resolveBridge()?.getPlotState?.();
      if (snapshot) applySnapshot(snapshot);
    } catch (error) {
      lastError.value = toMessage(error);
    } finally {
      if (busyAction.value === 'refresh') busyAction.value = null;
    }
  }

  async function refreshFromSettings(): Promise<void> {
    await refresh();
  }

  async function setEnabled(next: boolean): Promise<boolean> {
    const value = next === true;
    const previous = enabled.value;
    enabled.value = value;
    const bridge = resolveBridge();
    if (!bridge?.setPlotEnabled) return true;
    try {
      if (!isOkResult(await bridge.setPlotEnabled(value))) {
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

  async function setPendingDisguise(next: boolean): Promise<boolean> {
    const value = next === true;
    const previous = pendingDisguiseEnabled.value;
    pendingDisguiseEnabled.value = value;
    const bridge = resolveBridge();
    if (!bridge?.setPendingDisguise) return true;
    try {
      if (!isOkResult(await bridge.setPendingDisguise(value))) {
        pendingDisguiseEnabled.value = previous;
        return false;
      }
      return true;
    } catch (error) {
      pendingDisguiseEnabled.value = previous;
      lastError.value = toMessage(error);
      return false;
    }
  }

  async function switchPreset(name: string): Promise<boolean> {
    const target = String(name ?? '').trim();
    if (target && !presets.value.some((preset) => preset.name === target)) return false;
    const previous = activePresetName.value;
    activePresetName.value = target;
    const bridge = resolveBridge();
    if (!bridge?.switchPlotPreset) return true;
    try {
      if (!isOkResult(await bridge.switchPlotPreset(target))) {
        activePresetName.value = previous;
        return false;
      }
      return true;
    } catch (error) {
      activePresetName.value = previous;
      lastError.value = toMessage(error);
      return false;
    }
  }

  async function setDefaultPreset(name: string): Promise<boolean> {
    const target = String(name ?? '').trim();
    if (target && !presets.value.some((preset) => preset.name === target)) return false;
    const previous = defaultPresetName.value;
    defaultPresetName.value = target;
    const bridge = resolveBridge();
    if (!bridge?.setDefaultPlotPreset) return true;
    try {
      if (!isOkResult(await bridge.setDefaultPlotPreset(target))) {
        defaultPresetName.value = previous;
        return false;
      }
      return true;
    } catch (error) {
      defaultPresetName.value = previous;
      lastError.value = toMessage(error);
      return false;
    }
  }

  async function savePreset(preset: PlotPreset, originalName?: string): Promise<boolean> {
    const name = String(preset?.name ?? '').trim();
    if (!name) {
      lastError.value = '预设名称不能为空。';
      return false;
    }
    const next = cloneValue({ ...preset, name });
    const bridge = resolveBridge();
    const snapshot = cloneValue(presets.value);
    busyAction.value = 'save-preset';
    try {
      if (bridge?.savePlotPreset && !isOkResult(await bridge.savePlotPreset(next, originalName))) {
        lastError.value = '保存剧情推进预设失败。';
        return false;
      }
      const previousName = originalName && originalName !== name ? originalName : '';
      if (previousName) presets.value = presets.value.filter((item) => item.name !== previousName);
      const index = presets.value.findIndex((item) => item.name === name);
      if (index >= 0) presets.value.splice(index, 1, next);
      else presets.value.push(next);
      if (previousName && activePresetName.value === previousName) activePresetName.value = name;
      if (previousName && defaultPresetName.value === previousName) defaultPresetName.value = name;
      return true;
    } catch (error) {
      presets.value = snapshot;
      lastError.value = toMessage(error);
      return false;
    } finally {
      if (busyAction.value === 'save-preset') busyAction.value = null;
    }
  }

  async function deletePreset(name: string): Promise<boolean> {
    const target = String(name ?? '').trim();
    if (!target || !presets.value.some((preset) => preset.name === target)) return false;
    const bridge = resolveBridge();
    busyAction.value = 'delete-preset';
    try {
      if (bridge?.deletePlotPreset && !isOkResult(await bridge.deletePlotPreset(target))) {
        lastError.value = '删除剧情推进预设失败。';
        return false;
      }
      presets.value = presets.value.filter((preset) => preset.name !== target);
      if (defaultPresetName.value === target) defaultPresetName.value = '';
      if (activePresetName.value === target) activePresetName.value = '';
      return true;
    } catch (error) {
      lastError.value = toMessage(error);
      return false;
    } finally {
      if (busyAction.value === 'delete-preset') busyAction.value = null;
    }
  }

  async function importPresets(payload: unknown): Promise<number> {
    const bridge = resolveBridge();
    busyAction.value = 'import-presets';
    try {
      const bridged = await bridge?.importPlotPresets?.(payload);
      const imported = Array.isArray(bridged) ? bridged : extractImportedPresets(payload);
      if (!imported.length) return 0;
      for (const preset of imported) {
        const normalized = normalizeImportedPreset(preset);
        if (!normalized) continue;
        const index = presets.value.findIndex((item) => item.name === normalized.name);
        if (index >= 0) presets.value.splice(index, 1, normalized);
        else presets.value.push(normalized);
      }
      return imported.length;
    } catch (error) {
      lastError.value = toMessage(error);
      return 0;
    } finally {
      if (busyAction.value === 'import-presets') busyAction.value = null;
    }
  }

  async function exportPresets(): Promise<PlotPreset[]> {
    const bridge = resolveBridge();
    try {
      const bridged = await bridge?.exportPlotPresets?.();
      if (Array.isArray(bridged)) return cloneValue(bridged as PlotPreset[]);
      if (bridged !== undefined && bridged !== null) return bridged as PlotPreset[];
      return cloneValue(presets.value);
    } catch (error) {
      lastError.value = toMessage(error);
      return cloneValue(presets.value);
    }
  }

  async function setPageApiPreset(name: string): Promise<boolean> {
    const target = String(name ?? '').trim();
    const previous = pageApiPresetName.value;
    pageApiPresetName.value = target;
    const bridge = resolveBridge();
    if (!bridge?.setPlotPageApiPreset) return true;
    try {
      if (!isOkResult(await bridge.setPlotPageApiPreset(target))) {
        pageApiPresetName.value = previous;
        return false;
      }
      return true;
    } catch (error) {
      pageApiPresetName.value = previous;
      lastError.value = toMessage(error);
      return false;
    }
  }

  async function setTaskApiPreset(taskId: string, name: string): Promise<boolean> {
    const id = String(taskId ?? '').trim();
    if (!id) return false;
    const target = String(name ?? '').trim();
    const previous = { ...taskApiOverrides.value };
    const next = { ...taskApiOverrides.value };
    if (target) next[id] = target;
    else delete next[id];
    taskApiOverrides.value = next;
    const bridge = resolveBridge();
    if (!bridge?.setPlotTaskApiPreset) return true;
    try {
      if (!isOkResult(await bridge.setPlotTaskApiPreset(id, target))) {
        taskApiOverrides.value = previous;
        return false;
      }
      return true;
    } catch (error) {
      taskApiOverrides.value = previous;
      lastError.value = toMessage(error);
      return false;
    }
  }

  function addTask(presetName?: string, patch?: Partial<PlotTask>): PlotTask | null {
    const preset = findPreset(presetName);
    if (!preset) return null;
    taskSequence += 1;
    const tasks = preset.plotTasks ?? (preset.plotTasks = []);
    const order = tasks.reduce((max, task) => Math.max(max, Number(task.order) || 0), -1) + 1;
    const id = `plot-task-${Date.now().toString(36)}-${taskSequence}`;
    const baseTask: Omit<PlotTask, 'id'> = {
      name: `新任务 ${tasks.length + 1}`,
      enabled: true,
      promptGroup: [],
      extractTags: '',
      extractInjectTags: '',
      allowEmptyTags: false,
      finalDirectiveTemplate: '',
      minLength: 0,
      maxRetries: 1,
      mergeStrategy: '',
      stage: 1,
      order,
      description: '',
      triggerWhen: '',
      agentControl: {
        enabled: false,
        selectable: true,
        defaultSelected: false,
        allowSequential: true,
        allowParallel: false,
        dependsOnTaskIds: [],
        blocksTaskIds: [],
      },
    };
    const task: PlotTask = { ...baseTask, ...(patch ?? {}), id: patch?.id ? String(patch.id) : id };
    tasks.push(task);
    return task;
  }

  function updateTask(presetName: string | undefined, taskId: string, patch: Partial<PlotTask>): boolean {
    const preset = findPreset(presetName);
    const task = preset?.plotTasks?.find((item) => item.id === taskId);
    if (!task) return false;
    Object.assign(task, patch, { id: task.id });
    return true;
  }

  function deleteTask(presetName: string | undefined, taskId: string): boolean {
    const preset = findPreset(presetName);
    if (!preset?.plotTasks) return false;
    const index = preset.plotTasks.findIndex((item) => item.id === taskId);
    if (index < 0) return false;
    preset.plotTasks.splice(index, 1);
    preset.plotTasks.forEach((task, order) => {
      task.order = order;
    });
    return true;
  }

  function reorderTasks(presetName: string | undefined, orderedTaskIds: readonly string[]): boolean {
    const preset = findPreset(presetName);
    if (!preset?.plotTasks) return false;
    const remaining = [...preset.plotTasks];
    const ordered: PlotTask[] = [];
    for (const id of orderedTaskIds) {
      const index = remaining.findIndex((task) => task.id === id);
      if (index >= 0) ordered.push(remaining.splice(index, 1)[0]);
    }
    ordered.push(...remaining);
    ordered.forEach((task, order) => {
      task.order = order;
    });
    preset.plotTasks.splice(0, preset.plotTasks.length, ...ordered);
    return true;
  }

  function moveTask(presetName: string | undefined, taskId: string, delta: number): boolean {
    const preset = findPreset(presetName);
    const tasks = [...(preset?.plotTasks ?? [])].sort(
      (a, b) => (Number(a.stage) || 0) - (Number(b.stage) || 0) || (Number(a.order) || 0) - (Number(b.order) || 0),
    );
    const index = tasks.findIndex((task) => task.id === taskId);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= tasks.length) return false;
    [tasks[index], tasks[target]] = [tasks[target], tasks[index]];
    return reorderTasks(presetName, tasks.map((task) => task.id));
  }

  async function patchDecisionRecall(patch: Partial<DecisionRecallConfig>): Promise<boolean> {
    const previous = cloneValue(decisionRecallConfig.value);
    const next = normalizeDecisionRecallSettings({ ...previous, ...patch }) as DecisionRecallConfig;
    decisionRecallConfig.value = next;
    const bridge = resolveBridge();
    if (!bridge?.patchDecisionRecall) return true;
    try {
      if (!isOkResult(await bridge.patchDecisionRecall(patch))) {
        decisionRecallConfig.value = previous;
        return false;
      }
      return true;
    } catch (error) {
      decisionRecallConfig.value = previous;
      lastError.value = toMessage(error);
      return false;
    }
  }

  async function refreshDecisionRecall(): Promise<void> {
    await refresh();
  }

  async function runRecallTest(input?: string, signal?: AbortSignal): Promise<void> {
    if (recallTestBusy.value) return;
    const query = String(input ?? recallTestInput.value).trim();
    if (!query) {
      recallTestOutput.value = '请先填写模拟用户输入。';
      return;
    }
    const bridge = resolveBridge();
    if (!bridge?.testDecisionRecall) {
      recallTestOutput.value = '决策召回测试需要运行时服务接入后才能执行。';
      return;
    }
    const controller = new AbortController();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    recallTestController = controller;
    recallTestBusy.value = true;
    recallTestOutput.value = '正在测试召回…';
    try {
      const result = await bridge.testDecisionRecall(query, controller.signal);
      recallTestOutput.value = formatRecallResult(result);
    } catch (error) {
      recallTestOutput.value = controller.signal.aborted ? '测试已取消。' : `召回测试失败：${toMessage(error)}`;
    } finally {
      if (recallTestController === controller) recallTestController = null;
      recallTestBusy.value = false;
    }
  }

  function cancelRecallTest(): void {
    recallTestController?.abort();
    recallTestController = null;
    recallTestBusy.value = false;
    recallTestOutput.value = '测试已取消。';
  }

  async function setFlightMode(next: boolean): Promise<boolean> {
    if (flightMode.busy) return false;
    const value = next === true;
    const previous = flightMode.enabled;
    flightMode.busy = true;
    try {
      const bridge = resolveBridge();
      if (!bridge?.setFlightMode) {
        flightMode.enabled = value;
        return true;
      }
      const result = await bridge.setFlightMode(value);
      if (!isOkResult(result)) {
        const record = result && typeof result === 'object' ? (result as unknown as Record<string, unknown>) : null;
        lastError.value = String(record?.error || record?.reason || '切换飞行模式失败');
        flightMode.enabled = previous;
        return false;
      }
      flightMode.enabled = value;
      return true;
    } catch (error) {
      flightMode.enabled = previous;
      lastError.value = toMessage(error);
      return false;
    } finally {
      flightMode.busy = false;
    }
  }

  async function toggleFlightMode(): Promise<boolean> {
    return setFlightMode(!flightMode.enabled);
  }

  async function refreshAutoLoop(): Promise<void> {
    try {
      const state = await resolveBridge()?.getAutoLoopState?.();
      if (state) Object.assign(autoLoop, state);
    } catch (error) {
      lastError.value = toMessage(error);
    }
  }

  async function runAutoLoopAction(action: 'start' | 'pause' | 'stop'): Promise<boolean> {
    if (autoLoopBusy.value) return false;
    autoLoopBusy.value = true;
    try {
      const bridge = resolveBridge();
      let result: unknown;
      if (action === 'start') result = await bridge?.startAutoLoop?.();
      else if (action === 'pause') result = await bridge?.pauseAutoLoop?.();
      else result = await bridge?.stopAutoLoop?.();
      if (!isOkResult(result)) {
        lastError.value = `自动循环${action === 'start' ? '启动' : action === 'pause' ? '暂停' : '停止'}失败。`;
        return false;
      }
      if (action === 'start') {
        autoLoop.active = true;
        autoLoop.enabled = true;
        autoLoop.stopReason = null;
        autoLoop.lastError = null;
        if (autoLoop.startedAt == null) autoLoop.startedAt = Date.now();
      } else if (action === 'pause') {
        autoLoop.active = false;
      } else {
        autoLoop.active = false;
        autoLoop.enabled = false;
        autoLoop.stopReason = 'manual';
      }
      return true;
    } catch (error) {
      lastError.value = toMessage(error);
      return false;
    } finally {
      autoLoopBusy.value = false;
    }
  }

  const startAutoLoop = (): Promise<boolean> => runAutoLoopAction('start');
  const pauseAutoLoop = (): Promise<boolean> => runAutoLoopAction('pause');
  const stopAutoLoop = (): Promise<boolean> => runAutoLoopAction('stop');

  return {
    enabled,
    pendingDisguiseEnabled,
    presets,
    defaultPresetName,
    activePresetName,
    pageApiPresetName,
    taskApiOverrides,
    decisionRecallConfig,
    decisionRecall,
    activePreset,
    defaultPreset,
    activeTasks,
    recallTestInput,
    recallTestOutput,
    recallTestBusy,
    flightMode,
    autoLoop,
    autoLoopBusy,
    busyAction,
    lastError,
    refresh,
    refreshFromSettings,
    setEnabled,
    setPendingDisguise,
    switchPreset,
    setDefaultPreset,
    savePreset,
    deletePreset,
    importPresets,
    exportPresets,
    setPageApiPreset,
    setTaskApiPreset,
    addTask,
    updateTask,
    deleteTask,
    reorderTasks,
    moveTask,
    patchDecisionRecall,
    refreshDecisionRecall,
    runRecallTest,
    cancelRecallTest,
    setFlightMode,
    toggleFlightMode,
    refreshAutoLoop,
    startAutoLoop,
    pauseAutoLoop,
    stopAutoLoop,
  };
});
