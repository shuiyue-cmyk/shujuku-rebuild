/**
 * usePlotTaskEditing — 抽屉 edit 视图内的任务列表 + 当前任务编辑（D23.3）
 *
 * 一次只编辑一个 preset 的 plotTasks 数组；操作的是抽屉内的 draft，
 * 直到外层的 management 调 savePreset 才落地。
 * Backed by `src/domain/plot/plot-presets`. Zero legacy imports.
 */
import { computed, ref } from 'vue';
import { normalizePlotTask } from '../../domain/plot/plot-presets';

export interface PlotPromptSegment {
  role: string;
  content: string;
  deletable?: boolean;
  mainSlot?: 'A' | 'B' | '';
  isMain?: boolean;
  isMain2?: boolean;
  /** Unknown raw segment fields (legacy id/name, custom markers), preserved verbatim on save. */
  extra?: Record<string, unknown>;
}

export interface PlotTaskAgentControlDraft {
  enabled: boolean;
  selectable: boolean;
  defaultSelected: boolean;
  allowSequential: boolean;
  allowParallel: boolean;
  preferredStage?: number;
  preferredOrder?: number;
  dependsOnTaskIds: string[];
  blocksTaskIds: string[];
  /** Unknown raw agentControl fields, preserved verbatim on save. */
  extra?: Record<string, unknown>;
}

export interface PlotTaskDraft {
  id: string;
  name: string;
  enabled: boolean;
  promptGroup: PlotPromptSegment[];
  extractTags: string;
  extractInjectTags: string;
  allowEmptyTags: boolean;
  finalDirectiveTemplate: string;
  minLength: number;
  maxRetries: number;
  mergeStrategy: string;
  stage: number;
  order: number;
  description: string;
  triggerWhen: string;
  agentControl: PlotTaskAgentControlDraft;
  /** Raw per-task API preset name (`taskApiPreset`/`presetId`), preserved on save. */
  taskApiPreset?: string;
  /** Unknown raw task fields (custom keys, loopSettings, ...), preserved verbatim on save. */
  rawExtras?: Record<string, unknown>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneLosslessField(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => cloneLosslessField(item));
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = cloneLosslessField(entry);
    return out;
  }
  return value;
}

/** Copies every raw key not managed by the draft shape, deep-cloned, so nothing user-authored is dropped on save. */
function collectRawExtras(
  raw: Record<string, unknown>,
  managedKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (managedKeys.has(key) || value === undefined) continue;
    extras[key] = cloneLosslessField(value);
  }
  return extras;
}

const SEGMENT_MANAGED_KEYS: ReadonlySet<string> = new Set([
  'role', 'content', 'deletable', 'mainSlot', 'isMain', 'isMain2',
]);

const AGENT_CONTROL_MANAGED_KEYS: ReadonlySet<string> = new Set([
  'enabled', 'selectable', 'defaultSelected', 'allowSequential', 'allowParallel',
  'preferredStage', 'preferredOrder', 'dependsOnTaskIds', 'blocksTaskIds',
]);

/**
 * Keys the draft owns (or supersedes via promptGroup/minLength/taskApiPreset).
 * Everything else on the raw task rides along in `rawExtras` untouched.
 */
const TASK_MANAGED_KEYS: ReadonlySet<string> = new Set([
  'id', 'name', 'enabled', 'promptGroup', 'extractTags', 'extractInjectTags',
  'allowEmptyTags', 'finalDirectiveTemplate', 'minLength', 'minResponseLength',
  'maxRetries', 'mergeStrategy', 'stage', 'phase', 'order', 'description',
  'triggerWhen', 'agentControl', 'taskApiPreset', 'presetId', 'apiPresetId',
  'prompt', 'systemPrompt', 'content',
]);

function normalizeRoleString(role: unknown): string {
  const r = String(role ?? '').trim();
  return r || 'USER';
}

function ensureMainSlotIntegrity(segments: PlotPromptSegment[]): PlotPromptSegment[] {
  const seenA = { v: false };
  const seenB = { v: false };
  for (const seg of segments) {
    const slot = String(seg.mainSlot || '').toUpperCase();
    if (slot === 'A') {
      if (seenA.v) seg.mainSlot = '';
      else seenA.v = true;
    } else if (slot === 'B') {
      if (seenB.v) seg.mainSlot = '';
      else seenB.v = true;
    }
  }
  return segments;
}

function cloneSegments(group: unknown): PlotPromptSegment[] {
  if (!Array.isArray(group)) return [];
  return ensureMainSlotIntegrity(
    group.map((seg) => {
      const rec = isPlainRecord(seg) ? seg : {};
      const slotRaw = String(rec.mainSlot ?? '').toUpperCase();
      const extra = collectRawExtras(rec, SEGMENT_MANAGED_KEYS);
      return {
        role: normalizeRoleString(rec.role),
        content: typeof rec.content === 'string' ? rec.content : '',
        deletable: rec.deletable !== false,
        mainSlot: slotRaw === 'A' ? 'A' : (slotRaw === 'B' ? 'B' : ''),
        isMain: !!rec.isMain,
        isMain2: !!rec.isMain2,
        ...(Object.keys(extra).length > 0 ? { extra } : {}),
      };
    }),
  );
}

function buildDefaultPlotPromptGroup(): PlotPromptSegment[] {
  return [
    {
      role: 'SYSTEM',
      content: '',
      deletable: false,
      mainSlot: 'A',
      isMain: true,
    },
    {
      role: 'USER',
      content: '',
      deletable: true,
      mainSlot: 'B',
      isMain2: true,
    },
  ];
}

function cloneStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(item => String(item ?? '').trim())
    .filter((item, index, array) => item.length > 0 && array.indexOf(item) === index);
}

function cloneAgentControl(value: unknown): PlotTaskAgentControlDraft {
  const source = isPlainRecord(value) ? value : {};
  const control: PlotTaskAgentControlDraft = {
    enabled: source.enabled === true,
    selectable: source.selectable !== false,
    defaultSelected: source.defaultSelected === true,
    allowSequential: source.allowSequential !== false,
    allowParallel: source.allowParallel !== false,
    dependsOnTaskIds: cloneStringArray(source.dependsOnTaskIds),
    blocksTaskIds: cloneStringArray(source.blocksTaskIds),
  };
  const prefStage = Number(source.preferredStage);
  const prefOrder = Number(source.preferredOrder);
  if (Number.isFinite(prefStage) && prefStage > 0) control.preferredStage = Math.trunc(prefStage);
  if (Number.isFinite(prefOrder) && prefOrder >= 0) control.preferredOrder = Math.trunc(prefOrder);
  const extra = collectRawExtras(source, AGENT_CONTROL_MANAGED_KEYS);
  if (Object.keys(extra).length > 0) control.extra = extra;
  return control;
}

function taskFromRaw(raw: unknown, index = 0): PlotTaskDraft {
  const rec = isPlainRecord(raw) ? raw : {};
  const vnextTask = normalizePlotTask(rec, index);
  const promptGroup = Array.isArray(rec.promptGroup) && rec.promptGroup.length > 0
    ? cloneSegments(rec.promptGroup)
    : (vnextTask?.prompt ? [{ role: 'USER', content: vnextTask.prompt, deletable: true, mainSlot: 'A' as const, isMain: true }] : buildDefaultPlotPromptGroup());

  const minLength = Number(rec.minLength ?? rec.minResponseLength ?? vnextTask?.minResponseLength ?? 0);
  const maxRetries = Number(rec.maxRetries ?? 3);

  return {
    id: String(vnextTask?.id || rec.id || `plotTask${index + 1}`),
    name: String(vnextTask?.name || rec.name || `剧情任务${index + 1}`),
    enabled: rec.enabled !== false && (vnextTask ? vnextTask.enabled : true),
    promptGroup,
    extractTags: typeof rec.extractTags === 'string' ? rec.extractTags : (vnextTask?.extractTags ?? ''),
    extractInjectTags: typeof rec.extractInjectTags === 'string' ? rec.extractInjectTags : (vnextTask?.extractInjectTags ?? ''),
    allowEmptyTags: rec.allowEmptyTags === true || vnextTask?.allowEmptyTags === true,
    finalDirectiveTemplate: typeof rec.finalDirectiveTemplate === 'string' ? rec.finalDirectiveTemplate : '',
    minLength: Number.isFinite(minLength) ? minLength : 0,
    maxRetries: Number.isFinite(maxRetries) ? maxRetries : 3,
    mergeStrategy: String(rec.mergeStrategy || 'append'),
    stage: Number.isFinite(Number(rec.stage)) ? Number(rec.stage) : (vnextTask?.stage ?? 1),
    order: Number.isFinite(Number(rec.order)) ? Number(rec.order) : (vnextTask?.order ?? index),
    description: typeof rec.description === 'string' ? rec.description : '',
    triggerWhen: typeof rec.triggerWhen === 'string' ? rec.triggerWhen : '',
    agentControl: cloneAgentControl(rec.agentControl),
    taskApiPreset: String(
      rec.taskApiPreset
      ?? rec.presetId
      ?? rec.apiPresetId
      ?? vnextTask?.taskApiPreset
      ?? vnextTask?.presetId
      ?? '',
    ),
    rawExtras: collectRawExtras(rec, TASK_MANAGED_KEYS),
  };
}

function tasksFromRaw(rawList: unknown[]): PlotTaskDraft[] {
  return rawList.map((t, i) => taskFromRaw(t, i));
}

function makeUniqueTaskId(existing: readonly PlotTaskDraft[]): string {
  const used = new Set(existing.map(t => t.id));
  const base = `plotTask${Date.now()}`;
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}_${n}`;
  return id;
}

function makeDefaultTask(index: number, existing: readonly PlotTaskDraft[] = []): PlotTaskDraft {
  return {
    id: makeUniqueTaskId(existing),
    name: `剧情任务${index + 1}`,
    enabled: true,
    promptGroup: cloneSegments(buildDefaultPlotPromptGroup()),
    extractTags: '',
    extractInjectTags: '',
    allowEmptyTags: false,
    finalDirectiveTemplate: '',
    minLength: 0,
    maxRetries: 3,
    mergeStrategy: 'append',
    stage: 1,
    order: index,
    description: '',
    triggerWhen: '',
    agentControl: {
      enabled: false,
      selectable: true,
      defaultSelected: false,
      allowSequential: true,
      allowParallel: true,
      dependsOnTaskIds: [],
      blocksTaskIds: [],
    },
    taskApiPreset: '',
    rawExtras: {},
  };
}

export function usePlotTaskEditing() {
  const tasks = ref<PlotTaskDraft[]>([]);
  const currentTaskId = ref<string>('');
  const finalDirective = ref<string>('');

  const currentTask = computed<PlotTaskDraft | null>(
    () => tasks.value.find(t => t.id === currentTaskId.value) || null,
  );

  function loadFromRaw(rawTasks: unknown[], rawFinalDirective: string): void {
    const list = tasksFromRaw(Array.isArray(rawTasks) ? rawTasks : []);
    if (list.length === 0) list.push(makeDefaultTask(0));
    tasks.value = list;
    currentTaskId.value = list[0]?.id ?? '';
    finalDirective.value = String(rawFinalDirective || '');
  }

  function selectTask(taskId: string): void {
    if (tasks.value.some(t => t.id === taskId)) currentTaskId.value = taskId;
  }

  function addTask(): void {
    const next = makeDefaultTask(tasks.value.length, tasks.value);
    tasks.value = [...tasks.value, next];
    currentTaskId.value = next.id;
  }

  function deleteCurrentTask(): void {
    if (tasks.value.length <= 1) return;
    const idx = tasks.value.findIndex(t => t.id === currentTaskId.value);
    if (idx < 0) return;
    const target = tasks.value[idx];
    if (!target) return;
    const removedId = target.id;
    const copy = tasks.value.slice();
    copy.splice(idx, 1);
    tasks.value = copy.map(t => {
      const { dependsOnTaskIds, blocksTaskIds } = t.agentControl;
      if (!dependsOnTaskIds.includes(removedId) && !blocksTaskIds.includes(removedId)) return t;
      return {
        ...t,
        agentControl: {
          ...t.agentControl,
          dependsOnTaskIds: dependsOnTaskIds.filter(id => id !== removedId),
          blocksTaskIds: blocksTaskIds.filter(id => id !== removedId),
        },
      };
    });
    currentTaskId.value = copy[Math.max(0, idx - 1)]?.id ?? '';
  }

  function moveCurrent(delta: -1 | 1): void {
    const idx = tasks.value.findIndex(t => t.id === currentTaskId.value);
    if (idx < 0) return;
    const target = idx + delta;
    if (target < 0 || target >= tasks.value.length) return;
    const copy = tasks.value.slice();
    const a = copy[idx];
    const b = copy[target];
    if (!a || !b) return;
    copy[idx] = b;
    copy[target] = a;
    tasks.value = copy;
  }

  function patchCurrent(patch: Partial<PlotTaskDraft>): void {
    const idx = tasks.value.findIndex(t => t.id === currentTaskId.value);
    if (idx < 0) return;
    const existing = tasks.value[idx];
    if (!existing) return;
    const copy = tasks.value.slice();
    copy[idx] = { ...existing, ...patch };
    tasks.value = copy;
  }

  function addSegment(position: 'top' | 'bottom'): void {
    if (!currentTask.value) return;
    const newSeg: PlotPromptSegment = {
      role: 'USER',
      content: '',
      deletable: true,
      mainSlot: '',
    };
    const segments = currentTask.value.promptGroup.slice();
    if (position === 'top') segments.unshift(newSeg);
    else segments.push(newSeg);
    patchCurrent({ promptGroup: segments });
  }

  function deleteSegment(index: number): void {
    if (!currentTask.value) return;
    const segments = currentTask.value.promptGroup.slice();
    const target = segments[index];
    if (!target || target.deletable === false) return;
    segments.splice(index, 1);
    patchCurrent({ promptGroup: segments });
  }

  function moveSegment(index: number, delta: -1 | 1): void {
    if (!currentTask.value) return;
    const segments = currentTask.value.promptGroup.slice();
    const target = index + delta;
    if (index < 0 || index >= segments.length || target < 0 || target >= segments.length) return;
    const a = segments[index];
    const b = segments[target];
    if (!a || !b) return;
    segments[index] = b;
    segments[target] = a;
    patchCurrent({ promptGroup: ensureMainSlotIntegrity(segments) });
  }

  function updateSegment(index: number, patch: Partial<PlotPromptSegment>): void {
    if (!currentTask.value) return;
    const segments = currentTask.value.promptGroup.slice();
    const existing = segments[index];
    if (!existing) return;
    segments[index] = { ...existing, ...patch };
    if (patch.mainSlot === 'A' || patch.mainSlot === 'B') {
      for (let i = 0; i < segments.length; i++) {
        if (i === index) continue;
        const other = segments[i];
        if (other && other.mainSlot === patch.mainSlot) {
          segments[i] = { ...other, mainSlot: '' };
        }
      }
    }
    patchCurrent({ promptGroup: ensureMainSlotIntegrity(segments) });
  }

  /** 序列化整套 tasks + finalDirective，写回到 preset.raw 上。 */
  function serializeIntoPresetRaw(rawPreset: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = { ...rawPreset };
    out.plotTasks = tasks.value.map((t, i) => {
      const { extra: agentExtra, ...agentKnown } = t.agentControl ?? {
        enabled: false,
        selectable: true,
        defaultSelected: false,
        allowSequential: true,
        allowParallel: true,
        dependsOnTaskIds: [],
        blocksTaskIds: [],
      };
      return {
        // Unknown raw task fields first, so managed fields below always win.
        ...(t.rawExtras ? cloneLosslessField(t.rawExtras) as Record<string, unknown> : {}),
        id: t.id,
        name: t.name,
        enabled: t.enabled,
        promptGroup: t.promptGroup.map(seg => ({
          ...(seg.extra ? cloneLosslessField(seg.extra) as Record<string, unknown> : {}),
          role: seg.role,
          content: seg.content,
          deletable: seg.deletable !== false,
          ...(seg.mainSlot ? { mainSlot: seg.mainSlot } : {}),
          ...(seg.isMain === true || seg.mainSlot === 'A' ? { isMain: true } : {}),
          ...(seg.isMain2 === true || seg.mainSlot === 'B' ? { isMain2: true } : {}),
        })),
        extractTags: t.extractTags,
        extractInjectTags: t.extractInjectTags,
        allowEmptyTags: t.allowEmptyTags === true,
        finalDirectiveTemplate: t.finalDirectiveTemplate,
        minLength: t.minLength,
        minResponseLength: t.minLength,
        maxRetries: t.maxRetries,
        mergeStrategy: t.mergeStrategy,
        stage: t.stage,
        order: i,
        description: t.description,
        triggerWhen: t.triggerWhen,
        ...(t.taskApiPreset ? { taskApiPreset: t.taskApiPreset } : {}),
        agentControl: {
          ...(agentExtra ? cloneLosslessField(agentExtra) as Record<string, unknown> : {}),
          ...agentKnown,
          dependsOnTaskIds: cloneStringArray(t.agentControl?.dependsOnTaskIds),
          blocksTaskIds: cloneStringArray(t.agentControl?.blocksTaskIds),
          ...(Number.isFinite(t.agentControl?.preferredStage) ? { preferredStage: Math.trunc(Number(t.agentControl.preferredStage)) } : {}),
          ...(Number.isFinite(t.agentControl?.preferredOrder) ? { preferredOrder: Math.trunc(Number(t.agentControl.preferredOrder)) } : {}),
        },
      };
    });
    out.finalSystemDirective = finalDirective.value;
    // The UI edits `plotTasks`; drop a stale domain-shaped duplicate so the
    // two arrays can never diverge on the next load.
    delete out.tasks;
    return out;
  }

  return {
    tasks,
    currentTaskId,
    currentTask,
    finalDirective,
    loadFromRaw,
    selectTask,
    addTask,
    deleteCurrentTask,
    moveCurrent,
    patchCurrent,
    addSegment,
    deleteSegment,
    moveSegment,
    updateSegment,
    serializeIntoPresetRaw,
  };
}
