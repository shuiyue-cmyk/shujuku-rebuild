/**
 * usePlotPresetManagement — 剧情推进抽屉的状态机（D23.3）
 *
 * 与 useApiPresetManagement 形态一致：drawerView = closed/manage/create/edit。
 * edit 视图内嵌 usePlotTaskEditing，drawer 关闭时丢弃 draft。
 * Backed by `src/` (`services.plot` + `plot-presets`). Zero legacy imports.
 */
import { computed, reactive, ref } from 'vue';
import {
  exportPlotPresetJson,
  importPlotPresetJson,
} from '../../domain/plot/plot-presets';
import { getUiBridge } from '../../ui-bridge/runtime-context';
import { useDialogStore } from '../stores/dialog-store';
import {
  getDefaultPlotPresetRawForV2,
  getDefaultPlotRateValueForV2,
  PLOT_RATE_FIELDS,
  type PlotRateField,
  usePlotPresetStore,
} from '../stores/plot-preset-store';
import { useToastStore } from '../stores/toast-store';
import { usePlotTaskEditing } from './usePlotTaskEditing';

export type PlotDrawerView = 'closed' | 'manage' | 'create' | 'edit';
export type { PlotRateField } from '../stores/plot-preset-store';

export interface PlotContextRulePair {
  start: string;
  end: string;
}

interface PlotPresetMeta {
  name: string;
  /** 任务数（用于管理列表的副信息）。 */
  taskCount: number;
}

interface DraftMeta {
  name: string;
  taskApiPreset: string;
}

interface DraftContextRules {
  extractRules: PlotContextRulePair[];
  excludeRules: PlotContextRulePair[];
}

type PlotRateDraft = Record<PlotRateField, number>;

const DEFAULT_NEW_PRESET_NAME = '新预设';

function emptyDraftMeta(): DraftMeta {
  return { name: '', taskApiPreset: '' };
}

function emptyContextRules(): DraftContextRules {
  return { extractRules: [], excludeRules: [] };
}

function coercePlotRate(field: PlotRateField, value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : getDefaultPlotRateValueForV2(field);
}

function readDraftRates(raw: Record<string, unknown> | null | undefined): PlotRateDraft {
  return PLOT_RATE_FIELDS.reduce((acc, field) => {
    acc[field] = coercePlotRate(field, raw?.[field]);
    return acc;
  }, {} as PlotRateDraft);
}

function writeDraftRates(raw: Record<string, unknown>, rates: PlotRateDraft): void {
  for (const field of PLOT_RATE_FIELDS) {
    raw[field] = coercePlotRate(field, rates[field]);
  }
}

function emptyDraftRates(): PlotRateDraft {
  return readDraftRates(null);
}

function defaultRawPreset(): Record<string, unknown> {
  return getDefaultPlotPresetRawForV2();
}

/**
 * Tasks array of a raw preset in either shape: the UI shape (`plotTasks`)
 * or the domain shape (`tasks`, e.g. presets imported through the public
 * API). Reading only `plotTasks` would silently replace a domain-shaped
 * preset's tasks with a fresh default task on edit.
 */
function rawTasksOf(raw: Record<string, unknown> | null | undefined): unknown[] {
  if (!raw) return [];
  if (Array.isArray(raw['plotTasks'])) return raw['plotTasks'] as unknown[];
  if (Array.isArray(raw['tasks'])) return raw['tasks'] as unknown[];
  return [];
}

function uniquePresetName(baseName: string, names: string[]): string {
  const normalizedBase = String(baseName || '').trim();
  if (!normalizedBase) return '';
  const usedNames = new Set(names.map(name => String(name || '').trim()).filter(Boolean));
  if (!usedNames.has(normalizedBase)) return normalizedBase;
  for (let i = 2; i <= 99; i += 1) {
    const candidate = `${normalizedBase} (${i})`;
    if (!usedNames.has(candidate)) return candidate;
  }
  return `${normalizedBase} (${Date.now()})`;
}

function buildBoundaryRulesFromLegacyTags(legacyTags: string): PlotContextRulePair[] {
  return String(legacyTags || '')
    .split(/[,，\n]/)
    .map(tag => tag.trim())
    .filter(Boolean)
    .map(tag => ({ start: `<${tag}>`, end: `</${tag}>` }));
}

function normalizeRulePairs(rules: unknown, legacyTags: unknown): PlotContextRulePair[] {
  const normalized: PlotContextRulePair[] = [];
  const dedup = new Set<string>();

  const pushRule = (startRaw: unknown, endRaw: unknown): void => {
    const start = String(startRaw ?? '').trim();
    const end = String(endRaw ?? '').trim();
    if (!start || !end) return;
    const key = `${start}\u0000${end}`;
    if (dedup.has(key)) return;
    dedup.add(key);
    normalized.push({ start, end });
  };

  // Domain-normalized presets persist rules as a JSON string; presets saved
  // by older builds may carry a single `start|end` pipe string. Parse both
  // back into pairs instead of dropping them (they feed the legacy-tag
  // fallback only when genuinely absent).
  if (typeof rules === 'string') {
    const text = rules.trim();
    if (text.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (Array.isArray(parsed)) {
          for (const rule of parsed) {
            if (typeof rule === 'string') {
              const parts = rule.split('|');
              if (parts.length >= 2) pushRule(parts.shift(), parts.join('|'));
              continue;
            }
            if (rule && typeof rule === 'object') {
              const rec = rule as Record<string, unknown>;
              pushRule(rec.start ?? rec.begin ?? rec.open, rec.end ?? rec.close ?? rec.finish);
            }
          }
        }
      } catch {
        // fall through to the legacy-tag fallback below
      }
    } else if (text.includes('|')) {
      const parts = text.split('|');
      pushRule(parts.shift(), parts.join('|'));
    }
  }

  if (Array.isArray(rules)) {
    for (const rule of rules) {
      if (!rule) continue;
      if (typeof rule === 'string') {
        const parts = rule.split('|');
        if (parts.length >= 2) {
          const start = parts.shift();
          pushRule(start, parts.join('|'));
        }
        continue;
      }
      if (typeof rule === 'object') {
        const rec = rule as Record<string, unknown>;
        pushRule(rec.start ?? rec.begin ?? rec.open, rec.end ?? rec.close ?? rec.finish);
      }
    }
  }

  if (normalized.length === 0 && legacyTags) {
    for (const rule of buildBoundaryRulesFromLegacyTags(String(legacyTags))) {
      pushRule(rule.start, rule.end);
    }
  }

  return normalized;
}

function coerceRulePairs(rules: unknown): PlotContextRulePair[] {
  return Array.isArray(rules)
    ? rules.map((rule) => {
        const rec = rule && typeof rule === 'object' ? rule as Record<string, unknown> : {};
        return {
          start: String(rec.start ?? ''),
          end: String(rec.end ?? ''),
        };
      })
    : [];
}

function rulesForSave(rules: PlotContextRulePair[]): PlotContextRulePair[] {
  return normalizeRulePairs(rules, '');
}

export function usePlotPresetManagement() {
  const store = usePlotPresetStore();
  const dialogStore = useDialogStore();
  const toast = useToastStore();
  const taskEditing = usePlotTaskEditing();

  const drawerView = ref<PlotDrawerView>('closed');
  const originalName = ref<string>('');
  const draftMeta = reactive<DraftMeta>(emptyDraftMeta());
  const contextRules = reactive<DraftContextRules>(emptyContextRules());
  const draftRates = reactive<PlotRateDraft>(emptyDraftRates());
  const draftRaw = ref<Record<string, unknown>>(defaultRawPreset());
  const error = ref<string>('');
  const initialSnapshot = ref<string>('');

  const isDrawerOpen = computed(() => drawerView.value !== 'closed');
  const title = computed(() => {
    switch (drawerView.value) {
      case 'manage':
        return '管理剧情推进预设';
      case 'edit':
        return '编辑剧情推进预设';
      case 'create':
        return '从默认新建剧情推进预设';
      default:
        return '';
    }
  });

  const isDirty = computed<boolean>(() => {
    if (drawerView.value !== 'create' && drawerView.value !== 'edit') return false;
    return takeCurrentSnapshot() !== initialSnapshot.value;
  });

  const presetMeta = computed<PlotPresetMeta[]>(() =>
    store.presets.map(p => ({
      name: p.name,
      taskCount: rawTasksOf(p.raw).length,
    })),
  );

  function takeCurrentSnapshot(): string {
    return JSON.stringify({
      meta: draftMeta,
      contextRules,
      rates: draftRates,
      tasks: taskEditing.tasks.value,
      directive: taskEditing.finalDirective.value,
    });
  }

  function saveSnapshot(): void {
    initialSnapshot.value = takeCurrentSnapshot();
  }

  function confirmIfDirty(): boolean | Promise<boolean> {
    if (!isDirty.value) return true;
    return dialogStore.confirm({
      title: '退出预设编辑',
      message: '你有未保存的修改，确定要退出吗？',
      confirmLabel: '退出',
      confirmVariant: 'danger',
    });
  }

  function resetDraft(): void {
    Object.assign(draftMeta, emptyDraftMeta());
    Object.assign(contextRules, emptyContextRules());
    Object.assign(draftRates, emptyDraftRates());
    draftRaw.value = defaultRawPreset();
    originalName.value = '';
    error.value = '';
    taskEditing.tasks.value = [];
    taskEditing.currentTaskId.value = '';
    taskEditing.finalDirective.value = '';
    initialSnapshot.value = '';
  }

  function openManage(): void {
    error.value = '';
    drawerView.value = 'manage';
  }

  function openCreate(): void {
    resetDraft();
    const raw = defaultRawPreset();
    draftMeta.name = uniquePresetName(DEFAULT_NEW_PRESET_NAME, store.presets.map(p => p.name));
    draftRaw.value = raw;
    contextRules.extractRules = normalizeRulePairs(raw.contextExtractRules, raw.contextExtractTags || '');
    contextRules.excludeRules = normalizeRulePairs(raw.contextExcludeRules, raw.contextExcludeTags || '');
    Object.assign(draftRates, readDraftRates(raw));
    taskEditing.loadFromRaw(
      rawTasksOf(raw),
      typeof raw.finalSystemDirective === 'string' ? raw.finalSystemDirective : '',
    );
    error.value = '';
    drawerView.value = 'create';
    saveSnapshot();
  }

  function openEdit(presetName: string): void {
    const target = store.presets.find(p => p.name === presetName);
    if (!target) return;
    resetDraft();
    originalName.value = target.name;
    draftMeta.name = target.name;
    draftMeta.taskApiPreset = String(target.raw?.taskApiPreset ?? target.raw?.presetId ?? '');
    draftRaw.value = JSON.parse(JSON.stringify(target.raw || {})) as Record<string, unknown>;
    contextRules.extractRules = normalizeRulePairs(target.raw?.contextExtractRules, target.raw?.contextExtractTags || '');
    contextRules.excludeRules = normalizeRulePairs(target.raw?.contextExcludeRules, target.raw?.contextExcludeTags || '');
    Object.assign(draftRates, readDraftRates(target.raw || null));
    taskEditing.loadFromRaw(
      rawTasksOf(target.raw),
      typeof target.raw?.finalSystemDirective === 'string' ? target.raw.finalSystemDirective : '',
    );
    error.value = '';
    drawerView.value = 'edit';
    saveSnapshot();
  }

  function openEditCurrent(): boolean {
    const active = store.activePreset;
    if (!active) {
      openCreate();
      return true;
    }
    openEdit(active.name);
    return true;
  }

  function closeDrawer(): void {
    drawerView.value = 'closed';
    resetDraft();
  }

  function backToManage(): void {
    error.value = '';
    drawerView.value = 'manage';
  }

  function validate(): boolean {
    const name = String(draftMeta.name || '').trim();
    if (!name) {
      error.value = '预设名称不能为空。';
      return false;
    }
    if (taskEditing.tasks.value.length === 0) {
      error.value = '至少需要一个任务。';
      return false;
    }
    if (name !== String(originalName.value || '').trim() && store.presets.some(preset => preset.name === name)) {
      error.value = `已有名为「${name}」的预设，请换一个名字。`;
      return false;
    }
    error.value = '';
    return true;
  }

  function setContextExtractRules(rules: PlotContextRulePair[]): void {
    contextRules.extractRules = coerceRulePairs(rules);
  }

  function setContextExcludeRules(rules: PlotContextRulePair[]): void {
    contextRules.excludeRules = coerceRulePairs(rules);
  }

  function setDraftRate(field: PlotRateField, value: number): void {
    draftRates[field] = coercePlotRate(field, value);
  }

  async function saveDraft(): Promise<boolean> {
    if (!validate()) return false;
    const merged = taskEditing.serializeIntoPresetRaw(draftRaw.value || {});
    const name = String(draftMeta.name || '').trim();
    merged.name = name;
    merged.contextExtractRules = rulesForSave(contextRules.extractRules);
    merged.contextExcludeRules = rulesForSave(contextRules.excludeRules);
    writeDraftRates(merged, draftRates);
    delete merged.contextExtractTags;
    delete merged.contextExcludeTags;
    if (draftMeta.taskApiPreset) {
      merged.taskApiPreset = draftMeta.taskApiPreset;
    }

    // Single authoritative write path: the store persists the raw preset
    // and mirrors it to the domain itself (awaited, failure-checked). Do
    // NOT upsert a normalized copy here — that second queued write used to
    // overwrite the raw promptPresets entry with a lossy tasks-shaped
    // normalization and report success regardless of its result.
    const ok = await store.savePreset({ name, raw: merged }, originalName.value);
    if (!ok) {
      error.value = '预设保存失败，请检查后重试。';
      return false;
    }

    drawerView.value = 'manage';
    resetDraft();
    toast.success('剧情推进预设已保存。');
    return true;
  }

  async function deletePreset(name: string): Promise<boolean> {
    // The store awaits persistence and mirrors the deletion to the domain.
    return store.deletePreset(name);
  }

  async function importFromJsonText(text: string): Promise<boolean> {
    const conflicts = store.listImportConflicts(text) || [];
    // PW-13: single-object (vnext) imports previously bypassed the
    // duplicate-name overwrite confirmation below (it only saw array
    // payloads) and silently overwrote the existing preset. Detect the
    // single-object name here too so BOTH shapes go through one confirm.
    if (conflicts.length === 0) {
      const vnextProbe = importPlotPresetJson(text);
      if (vnextProbe.ok && store.presets.some(preset => preset.name === vnextProbe.preset.name)) {
        conflicts.push(vnextProbe.preset.name);
      }
    }
    if (conflicts.length > 0) {
      const confirmed = await dialogStore.confirm({
        title: '覆盖同名预设',
        message: `导入会覆盖已有的剧情推进预设：${conflicts.map(name => `「${name}」`).join('、')}。被覆盖的预设无法恢复，确定继续吗？`,
        confirmLabel: '覆盖导入',
        confirmVariant: 'danger',
      });
      if (!confirmed) return false;
    }
    let result = await store.importPresetFromJson(text);
    if (!result) {
      // Fallback: try vnext strict single-preset import format (a bare
      // object instead of the exported array). Route it through the same
      // store write path — in UI shape (`plotTasks`) — instead of writing
      // only to the domain mirror, and honor the awaited result.
      const vnextResult = importPlotPresetJson(text);
      if (!vnextResult.ok) {
        error.value = '导入失败：JSON 无效或缺少 name 字段。';
        return false;
      }
      const parsedPreset = JSON.parse(JSON.stringify(vnextResult.preset)) as Record<string, unknown>;
      const domainTasks = parsedPreset['tasks'];
      delete parsedPreset['tasks'];
      if (Array.isArray(domainTasks)) parsedPreset['plotTasks'] = domainTasks;
      const saved = await store.savePreset(
        { name: vnextResult.preset.name, raw: parsedPreset },
        vnextResult.preset.name,
      );
      if (!saved) {
        error.value = '导入失败：预设保存失败，请重试。';
        return false;
      }
      result = vnextResult.preset.name;
    }
    const activated = await store.setActivePresetForCurrentChat(result);
    if (!activated) {
      error.value = '已保存到预设库，但无法切换为当前聊天预设。可在下拉框手动选择。';
      return false;
    }
    toast.success('剧情推进预设 JSON 已导入。', { muteable: false });
    return true;
  }

  function exportPresetAsText(name: string): string | null {
    const legacyJson = store.exportPresetAsJson(name);
    if (legacyJson) return legacyJson;
    const bridge = getUiBridge();
    const vnextPreset = bridge?.runtime.services.plot.listPresets().find(p => p.name === name || p.id === name);
    return vnextPreset ? exportPlotPresetJson(vnextPreset) : null;
  }

  return {
    drawerView,
    isDrawerOpen,
    isDirty,
    title,
    error,
    originalName,
    draftMeta,
    draftRaw,
    contextRules,
    draftRates,
    presetMeta,
    taskEditing,
    setContextExtractRules,
    setContextExcludeRules,
    setDraftRate,
    openManage,
    openCreate,
    openEdit,
    openEditCurrent,
    confirmIfDirty,
    closeDrawer,
    backToManage,
    saveDraft,
    deletePreset,
    importFromJsonText,
    exportPresetAsText,
  };
}
