import { defineStore } from 'pinia';
import { settings_ACU } from '../../service/runtime/state-manager';
import { saveSettings_ACU } from '../../service/settings/settings-service';
import { useToastStore } from './toast-store';
import { setFeatureApiPreset_ACU } from '../../service/settings/feature-preset-reference-service';
import { DEFAULT_PLOT_SETTINGS_ACU } from '../../shared/defaults-json.js';
import {
  applyGlobalPlotPresetSelectionForEditor_ACU,
  applyPlotPresetToSettings_ACU,
  clearPlotPresetBindingForChat_ACU,
  ensurePlotTasksCompat_ACU,
  getCurrentRuntimePlotPresetName_ACU,
  getPlotPresetBindingForChat_ACU,
  isDefaultPlotPresetSelection_ACU,
  normalizePlotPresetExcludeRules_ACU,
  normalizePlotPresetSelectionValue_ACU,
  persistPlotPresetSelectionState_ACU,
  stripPlotPresetWorldbookEntrySelectionForExport_ACU,
  switchCurrentChatPlotPreset_ACU,
} from '../../service/plot/plot-logic';

export interface AcuV2PlotPreset {
  name: string;
  raw: Record<string, any>;
}

interface PlotPresetState {
  enabled: boolean;
  pendingDisguiseEnabled: boolean;
  presets: AcuV2PlotPreset[];
  defaultPresetName: string;
  activePresetName: string;
  pageApiPresetName: string;
  taskApiOverrides: Record<string, string>;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null));
}

function snapshotPlotSettings_ACU(): Record<string, any> {
  ensureSettingsShape();
  return clone(settings_ACU.plotSettings as Record<string, any>);
}

function savePlotSettingsOrRollback_ACU(snapshot: Record<string, any>): boolean {
  const result = saveSettings_ACU();
  if (!result || result.saved !== false) return true;
  const target = settings_ACU.plotSettings as Record<string, any>;
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, snapshot);
  useToastStore().error(`剧情推进设置保存失败，已撤销本次修改：${result.error || result.warning || '未知错误'}`, { muteable: false });
  return false;
}

function ensureSettingsShape(): void {
  if (!settings_ACU || typeof settings_ACU !== 'object') return;
  if (!settings_ACU.plotSettings || typeof settings_ACU.plotSettings !== 'object') {
    settings_ACU.plotSettings = {};
  }
  const plot = settings_ACU.plotSettings as Record<string, any>;
  if (!Array.isArray(plot.promptPresets)) plot.promptPresets = [];
  if (typeof plot.lastUsedPresetName !== 'string') plot.lastUsedPresetName = '';
  plot.enabled = plot.enabled === true;
  plot.pendingDisguiseEnabled = plot.pendingDisguiseEnabled === true;
  ensurePlotTasksCompat_ACU(plot, { syncLegacy: true });

  if (typeof settings_ACU.plotApiPreset !== 'string') settings_ACU.plotApiPreset = '';
  if (
    !settings_ACU.plotTaskApiPresetOverridesById ||
    typeof settings_ACU.plotTaskApiPresetOverridesById !== 'object' ||
    Array.isArray(settings_ACU.plotTaskApiPresetOverridesById)
  ) {
    settings_ACU.plotTaskApiPresetOverridesById = {};
  }
}

function readPresetList(): AcuV2PlotPreset[] {
  ensureSettingsShape();
  const rawList = (settings_ACU.plotSettings as Record<string, any>).promptPresets as any[];
  if (!Array.isArray(rawList)) return [];
  const seen = new Set<string>();
  const out: AcuV2PlotPreset[] = [];
  for (const raw of rawList) {
    const normalized = normalizePlotPresetExcludeRules_ACU(raw);
    if (!normalized || typeof normalized !== 'object') continue;
    const name = String(normalized.name || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, raw: clone(normalized) });
  }
  return out;
}

function findPresetIndex(presets: AcuV2PlotPreset[], name: string): number {
  const normalized = String(name || '').trim();
  if (!normalized) return -1;
  return presets.findIndex(p => p.name === normalized);
}

export const PLOT_RATE_FIELDS = ['rateMain', 'ratePersonal', 'rateErotic', 'rateCuckold', 'recallCount'] as const;
export type PlotRateField = (typeof PLOT_RATE_FIELDS)[number];

export function getDefaultPlotRateValueForV2(field: PlotRateField): number {
  const n = Number((DEFAULT_PLOT_SETTINGS_ACU as Record<string, any>)[field]);
  return Number.isFinite(n) ? n : 0;
}

function coercePlotRateForExport(field: PlotRateField, value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : getDefaultPlotRateValueForV2(field);
}

function stripDefaultPlotRatesForV2Export(target: Record<string, any>): void {
  if (!target || typeof target !== 'object') return;
  for (const field of PLOT_RATE_FIELDS) {
    if (coercePlotRateForExport(field, target[field]) === getDefaultPlotRateValueForV2(field)) {
      delete target[field];
    }
  }
}

function normalizeImportedPresetPayloads(parsed: unknown): Record<string, any>[] {
  if (!Array.isArray(parsed)) return [];
  const out: Record<string, any>[] = [];
  for (const candidate of parsed) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const name = String((candidate as Record<string, any>).name || '').trim();
    if (!name) continue;
    const normalized = normalizePlotPresetExcludeRules_ACU({ ...(candidate as Record<string, any>), name });
    if (normalized && typeof normalized === 'object') out.push(normalized);
  }
  return out;
}

export function getDefaultPlotPresetRawForV2(): Record<string, any> {
  const normalized = normalizePlotPresetExcludeRules_ACU({
    ...clone(DEFAULT_PLOT_SETTINGS_ACU),
    name: '',
  });
  return clone(normalized && typeof normalized === 'object' ? normalized : { name: '', plotTasks: [] });
}

export const usePlotPresetStore = defineStore('acu-v2-plot-presets', {
  state: (): PlotPresetState => ({
    enabled: false,
    pendingDisguiseEnabled: false,
    presets: [],
    defaultPresetName: '',
    activePresetName: '',
    pageApiPresetName: '',
    taskApiOverrides: {},
  }),
  getters: {
    activePreset(state): AcuV2PlotPreset | null {
      const idx = findPresetIndex(state.presets, state.activePresetName);
      return idx >= 0 ? state.presets[idx] : null;
    },
    defaultPreset(state): AcuV2PlotPreset | null {
      const idx = findPresetIndex(state.presets, state.defaultPresetName);
      return idx >= 0 ? state.presets[idx] : null;
    },
    defaultPresetTaskCount(): number {
      const raw = getDefaultPlotPresetRawForV2();
      return Array.isArray(raw.plotTasks) ? raw.plotTasks.length : 0;
    },
    isChatOverridden(state): boolean {
      return normalizePlotPresetSelectionValue_ACU(state.activePresetName) !== normalizePlotPresetSelectionValue_ACU(state.defaultPresetName);
    },
    hasPresets(state): boolean {
      return state.presets.length > 0;
    },
  },
  actions: {
    refreshFromSettings(): void {
      ensureSettingsShape();
      const plot = settings_ACU.plotSettings as Record<string, any>;
      this.enabled = plot.enabled === true;
      this.pendingDisguiseEnabled = plot.pendingDisguiseEnabled === true;
      this.presets = readPresetList();
      const defaultName = normalizePlotPresetSelectionValue_ACU(plot.lastUsedPresetName || '');
      this.defaultPresetName = findPresetIndex(this.presets, defaultName) >= 0 ? defaultName : '';
      this.activePresetName = getCurrentRuntimePlotPresetName_ACU({ fallbackToGlobal: true });
      this.pageApiPresetName = String(settings_ACU.plotApiPreset || '');
      const overrides = (settings_ACU.plotTaskApiPresetOverridesById || {}) as Record<string, any>;
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(overrides)) {
        if (typeof v === 'string' && v.trim()) cleaned[k] = v.trim();
      }
      this.taskApiOverrides = cleaned;
    },

    setPendingDisguiseEnabled(enabled: boolean): void {
      const next = enabled === true;
      const snapshot = snapshotPlotSettings_ACU();
      this.pendingDisguiseEnabled = next;
      (settings_ACU.plotSettings as Record<string, any>).pendingDisguiseEnabled = next;
      if (!savePlotSettingsOrRollback_ACU(snapshot)) this.pendingDisguiseEnabled = snapshot.pendingDisguiseEnabled === true;
    },

    setActivePresetForCurrentChat(name: string): boolean {
      const normalized = normalizePlotPresetSelectionValue_ACU(name);
      const result = switchCurrentChatPlotPreset_ACU(normalized, { source: 'ui_v2', save: true });
      if (!result) return false;
      this.refreshFromSettings();
      return true;
    },

    setDefaultPreset(name: string): boolean {
      if (isDefaultPlotPresetSelection_ACU(name)) {
        const result = applyGlobalPlotPresetSelectionForEditor_ACU('', {
          source: 'ui_v2_set_default',
          save: true,
        });
        if (!result) return false;
        this.refreshFromSettings();
        return true;
      }
      const idx = findPresetIndex(this.presets, name);
      if (idx < 0) return false;
      const result = applyGlobalPlotPresetSelectionForEditor_ACU(this.presets[idx].name, {
        source: 'ui_v2_set_default',
        save: true,
      });
      if (!result) return false;
      this.refreshFromSettings();
      return true;
    },

    setPageApiPreset(name: string): void {
      const next = String(name || '').trim();
      const result = setFeatureApiPreset_ACU('plot', next);
      if (!result.ok) {
        return;
      }
      this.pageApiPresetName = next;
    },

    setTaskApiOverride(taskId: string, presetName: string): void {
      const id = String(taskId || '').trim();
      if (!id) return;
      const next = String(presetName || '').trim();
      const result = setFeatureApiPreset_ACU('plot_task', next, { taskId: id });
      if (!result.ok) {
        return;
      }
      const overrides = (settings_ACU.plotTaskApiPresetOverridesById || {}) as Record<string, any>;
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(overrides)) {
        if (typeof v === 'string' && v.trim()) cleaned[k] = v.trim();
      }
      this.taskApiOverrides = cleaned;
    },

    savePreset(preset: AcuV2PlotPreset, originalName = ''): boolean {
      const newName = String(preset.name || '').trim();
      if (!newName) return false;
      const normalized = normalizePlotPresetExcludeRules_ACU({ ...preset.raw, name: newName });
      if (!normalized) return false;
      const snapshot = snapshotPlotSettings_ACU();
      const plot = settings_ACU.plotSettings as Record<string, any>;
      const list = (plot.promptPresets as any[]) || [];
      const oldName = String(originalName || '').trim();
      const idxByNew = list.findIndex((p: any) => p?.name === newName);
      const idxByOld = oldName ? list.findIndex((p: any) => p?.name === oldName) : -1;
      if (idxByNew >= 0 && newName !== oldName) return false;

      if (oldName && oldName !== newName && idxByOld >= 0 && idxByNew < 0) {
        list[idxByOld] = normalized;
      } else if (idxByNew >= 0) {
        list[idxByNew] = normalized;
      } else if (idxByOld >= 0) {
        list[idxByOld] = normalized;
      } else {
        list.push(normalized);
      }

      if (oldName && oldName !== newName) {
        if (plot.lastUsedPresetName === oldName) plot.lastUsedPresetName = newName;
        const binding = getPlotPresetBindingForChat_ACU();
        if (binding && binding.presetName === oldName) {
          persistPlotPresetSelectionState_ACU(newName, {
            source: 'ui_v2_rename',
            updateGlobal: false,
            save: false,
            persistChatScope: true,
          });
        }
      }

      const activeName = getCurrentRuntimePlotPresetName_ACU({ fallbackToGlobal: true });
      if (activeName === newName || activeName === oldName) {
        applyPlotPresetToSettings_ACU(plot, normalized);
      }

      const saved = savePlotSettingsOrRollback_ACU(snapshot);
      this.refreshFromSettings();
      return saved;
    },

    deletePreset(name: string): boolean {
      const target = String(name || '').trim();
      if (!target) return false;
      const snapshot = snapshotPlotSettings_ACU();
      const plot = settings_ACU.plotSettings as Record<string, any>;
      const list = (plot.promptPresets as any[]) || [];
      const before = list.length;
      plot.promptPresets = list.filter((p: any) => p?.name !== target);
      if (plot.promptPresets.length === before) return false;
      if (plot.lastUsedPresetName === target) plot.lastUsedPresetName = '';
      const binding = getPlotPresetBindingForChat_ACU();
      if (binding && binding.presetName === target) {
        clearPlotPresetBindingForChat_ACU();
      }
      const saved = savePlotSettingsOrRollback_ACU(snapshot);
      this.refreshFromSettings();
      return saved;
    },

    listImportConflicts(json: string): string[] | null {
      let parsed: any;
      try {
        parsed = JSON.parse(json);
      } catch {
        return null;
      }
      const presetPayloads = normalizeImportedPresetPayloads(parsed);
      if (presetPayloads.length === 0) return null;
      const existing = new Set(readPresetList().map(preset => preset.name));
      return [...new Set(presetPayloads.map(preset => String(preset.name || '').trim()))]
        .filter(name => name && existing.has(name));
    },

    importPresetFromJson(json: string): string | null {
      let parsed: any;
      try {
        parsed = JSON.parse(json);
      } catch {
        return null;
      }
      const presetPayloads = normalizeImportedPresetPayloads(parsed);
      if (presetPayloads.length === 0) return null;

      const snapshot = snapshotPlotSettings_ACU();
      const plot = settings_ACU.plotSettings as Record<string, any>;
      const list = (plot.promptPresets as any[]) || [];
      let firstImportedName = '';

      for (const presetPayload of presetPayloads) {
        const name = String(presetPayload.name || '').trim();
        if (!name) continue;
        const existingIndex = list.findIndex((preset: any) => preset?.name === name);
        if (existingIndex >= 0) {
          list[existingIndex] = presetPayload;
        } else {
          list.push(presetPayload);
        }
        if (!firstImportedName) firstImportedName = name;
      }

      if (!firstImportedName) return null;
      plot.promptPresets = list;
      const activeName = getCurrentRuntimePlotPresetName_ACU({ fallbackToGlobal: true });
      const activeImported = activeName ? list.find((preset: any) => preset?.name === activeName) : null;
      if (activeImported && presetPayloads.includes(activeImported)) {
        applyPlotPresetToSettings_ACU(plot, activeImported);
      }
      const saved = savePlotSettingsOrRollback_ACU(snapshot);
      this.refreshFromSettings();
      return saved ? firstImportedName : null;
    },

    exportPresetAsJson(name: string): string | null {
      const idx = findPresetIndex(this.presets, name);
      if (idx < 0) return null;
      const exportable = stripPlotPresetWorldbookEntrySelectionForExport_ACU(this.presets[idx].raw);
      stripDefaultPlotRatesForV2Export(exportable);
      return JSON.stringify([exportable], null, 2);
    },
  },
});
