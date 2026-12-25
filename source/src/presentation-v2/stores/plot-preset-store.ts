/**
 * plot-preset-store — 剧情推进页状态边界（vnext 适配）
 *
 * Vue 组件只读写本 store；底层通过 vnext `services.settings` + `services.plot` 存取。
 * 未绑定 ui-bridge 时优雅降级到内存态。
 */
import { defineStore } from 'pinia';
import {
  getCurrentChatId,
  getUiBridge,
  readSectionFromSettings,
  writeSectionToSettings,
} from '../../ui-bridge';
import {
  createBuiltinTimeRecallPreset,
  normalizePlotPreset,
} from '../../domain/plot/plot-presets';
import { useToastStore } from './toast-store';

/** 剧情推进预设的 v2 视图。 */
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

export const PLOT_RATE_FIELDS = ['rateMain', 'ratePersonal', 'rateErotic', 'rateCuckold', 'recallCount'] as const;
export type PlotRateField = (typeof PLOT_RATE_FIELDS)[number];

const SECTION_PLOT_SETTINGS = 'plotSettings';
const SECTION_PLOT_API_PRESET = 'plotApiPreset';
const SECTION_PLOT_TASK_OVERRIDES = 'plotTaskApiPresetOverridesById';
const SECTION_PLOT_BINDINGS = 'plotPresetBindingsByChat';
const SECTION_PLOT_BINDINGS_LEGACY = 'plotPresetBindings';

const DEFAULT_PLOT_RATES: Record<PlotRateField, number> = {
  rateMain: 1,
  ratePersonal: 1,
  rateErotic: 0,
  rateCuckold: 1,
  recallCount: 20,
};

const BUILTIN_DEFAULT_PRESET = createBuiltinTimeRecallPreset();

// In-memory fallback used when ui-bridge is unbound.
let fallbackPlotSettings: Record<string, any> = {
  enabled: false,
  pendingDisguiseEnabled: false,
  promptPresets: [],
  lastUsedPresetName: '',
  plotTasks: clone(BUILTIN_DEFAULT_PRESET.tasks),
};
let fallbackPageApiPreset = '';
let fallbackTaskOverrides: Record<string, string> = {};
let fallbackChatBindings: Record<string, string> = {};

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null));
}

function normalizeSelectionValue(value: unknown): string {
  const s = String(value ?? '').trim();
  if (!s || s === '__default__' || s === 'default') return '';
  return s;
}

function isDefaultSelection(value: unknown): boolean {
  return normalizeSelectionValue(value) === '';
}

function readPlotSettingsObj(): Record<string, any> {
  if (!getUiBridge()) return ensurePlotShape(clone(fallbackPlotSettings));
  const raw = readSectionFromSettings<Record<string, any> | undefined>(SECTION_PLOT_SETTINGS, undefined);
  return ensurePlotShape(raw ? clone(raw) : {});
}

function ensurePlotShape(plot: Record<string, any>): Record<string, any> {
  if (!Array.isArray(plot['promptPresets'])) plot['promptPresets'] = [];
  if (typeof plot['lastUsedPresetName'] !== 'string') plot['lastUsedPresetName'] = '';
  plot['enabled'] = plot['enabled'] === true;
  plot['pendingDisguiseEnabled'] = plot['pendingDisguiseEnabled'] === true;
  if (!Array.isArray(plot['plotTasks'])) plot['plotTasks'] = [];
  return plot;
}

function writePlotSettingsObj(next: Record<string, any>): Promise<boolean> {
  fallbackPlotSettings = clone(next);
  const bridge = getUiBridge();
  if (!bridge) return Promise.resolve(true);
  return writeSectionToSettings(SECTION_PLOT_SETTINGS, () => clone(next), {});
}

function readPlotEnabledAuthoritative(plot: Record<string, any>): boolean {
  const bridge = getUiBridge();
  if (!bridge) {
    return typeof plot['enabled'] === 'boolean' ? plot['enabled'] : true;
  }
  const globalVal = bridge.runtime.services.settings.getSnapshot().globalMeta.plotEnabledGlobal;
  if (typeof globalVal === 'boolean') return globalVal;
  return typeof plot['enabled'] === 'boolean' ? plot['enabled'] : true;
}

async function writePlotEnabledBiDirectional(enabled: boolean): Promise<boolean> {
  const next = enabled === true;
  fallbackPlotSettings = { ...fallbackPlotSettings, enabled: next };
  const bridge = getUiBridge();
  if (!bridge) return true;
  const settings = bridge.runtime.services.settings;
  const activeCode = settings.getActiveIsolationCode();
  const res = await settings.withWrite(draft => {
    draft.globalMeta.plotEnabledGlobal = next;
    const profile = draft.profiles[activeCode];
    if (!profile) return;
    const current = profile.sections[SECTION_PLOT_SETTINGS];
    const obj = current && typeof current === 'object' && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
    obj['enabled'] = next;
    profile.sections[SECTION_PLOT_SETTINGS] = obj;
  });
  return res.ok;
}

function readPageApiPreset(): string {
  if (!getUiBridge()) return fallbackPageApiPreset;
  const raw = readSectionFromSettings<unknown>(SECTION_PLOT_API_PRESET, '');
  return typeof raw === 'string' ? raw : '';
}

function readTaskOverrides(): Record<string, string> {
  const raw = getUiBridge()
    ? readSectionFromSettings<unknown>(SECTION_PLOT_TASK_OVERRIDES, {})
    : fallbackTaskOverrides;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' && v.trim()) cleaned[k] = v.trim();
  }
  return cleaned;
}

function extractBindingsMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' && v.trim()) out[k] = v.trim();
    else if (v && typeof v === 'object' && typeof (v as { presetName?: unknown }).presetName === 'string') {
      const name = String((v as { presetName: string }).presetName).trim();
      if (name) out[k] = name;
    }
  }
  return out;
}

function readChatBindings(): Record<string, string> {
  if (!getUiBridge()) return { ...fallbackChatBindings };
  const legacyRaw = readSectionFromSettings<unknown>(SECTION_PLOT_BINDINGS_LEGACY, undefined);
  const currentRaw = readSectionFromSettings<unknown>(SECTION_PLOT_BINDINGS, undefined);
  return {
    ...extractBindingsMap(legacyRaw),
    ...extractBindingsMap(currentRaw),
  };
}

function writeChatBindings(bindings: Record<string, string>): Promise<boolean> {
  fallbackChatBindings = { ...bindings };
  const bridge = getUiBridge();
  if (!bridge) return Promise.resolve(true);
  const settings = bridge.runtime.services.settings;
  const activeCode = settings.getActiveIsolationCode();
  return settings.withWrite(draft => {
    const profile = draft.profiles[activeCode];
    if (!profile) return;
    profile.sections[SECTION_PLOT_BINDINGS] = { ...bindings };
    profile.sections[SECTION_PLOT_BINDINGS_LEGACY] = { ...bindings };
  }).then(res => res.ok);
}

function readPresetList(plot?: Record<string, any>): AcuV2PlotPreset[] {
  const obj = plot ?? readPlotSettingsObj();
  const rawList = obj['promptPresets'];
  if (!Array.isArray(rawList)) return [];
  const seen = new Set<string>();
  const out: AcuV2PlotPreset[] = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const name = String((raw as Record<string, unknown>)['name'] ?? '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, raw: clone(raw as Record<string, any>) });
  }
  return out;
}

function findPresetIndex(presets: AcuV2PlotPreset[], name: string): number {
  const normalized = String(name || '').trim();
  if (!normalized) return -1;
  return presets.findIndex(p => p.name === normalized);
}

export function getDefaultPlotRateValueForV2(field: PlotRateField): number {
  return DEFAULT_PLOT_RATES[field];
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
    const name = String((candidate as Record<string, unknown>)['name'] ?? '').trim();
    if (!name) continue;
    out.push({ ...clone(candidate as Record<string, any>), name });
  }
  return out;
}

function stripWorldbookSelectionForExport(raw: Record<string, any>): Record<string, any> {
  const copy = clone(raw);
  delete copy['worldbookEntrySelection'];
  return copy;
}

export function getDefaultPlotPresetRawForV2(): Record<string, any> {
  const builtin = createBuiltinTimeRecallPreset();
  return {
    name: '',
    ...DEFAULT_PLOT_RATES,
    plotTasks: clone(builtin.tasks),
  };
}

function syncPresetToDomain(raw: Record<string, any>): void {
  const bridge = getUiBridge();
  if (!bridge) return;
  const normalized = normalizePlotPreset(raw);
  if (!normalized) return;
  void bridge.runtime.services.plot.upsertPreset(normalized);
}

function syncActivePresetToDomain(nameOrId: string): void {
  const bridge = getUiBridge();
  if (!bridge) return;
  const plotService = bridge.runtime.services.plot as {
    setActivePreset?: (presetId: string) => Promise<boolean>;
  };
  if (typeof plotService.setActivePreset === 'function') {
    void plotService.setActivePreset(nameOrId);
  }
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
      return idx >= 0 ? (state.presets[idx] ?? null) : null;
    },
    defaultPreset(state): AcuV2PlotPreset | null {
      const idx = findPresetIndex(state.presets, state.defaultPresetName);
      return idx >= 0 ? (state.presets[idx] ?? null) : null;
    },
    defaultPresetTaskCount(): number {
      const raw = getDefaultPlotPresetRawForV2();
      return Array.isArray(raw['plotTasks']) ? raw['plotTasks'].length : 0;
    },
    isChatOverridden(state): boolean {
      return normalizeSelectionValue(state.activePresetName) !== normalizeSelectionValue(state.defaultPresetName);
    },
    hasPresets(state): boolean {
      return state.presets.length > 0;
    },
  },
  actions: {
    refreshFromSettings(): void {
      const plot = readPlotSettingsObj();
      const authoritativeEnabled = readPlotEnabledAuthoritative(plot);
      plot['enabled'] = authoritativeEnabled;
      this.enabled = authoritativeEnabled;
      this.pendingDisguiseEnabled = plot['pendingDisguiseEnabled'] === true;
      this.presets = readPresetList(plot);
      const defaultName = normalizeSelectionValue(plot['lastUsedPresetName']);
      this.defaultPresetName = findPresetIndex(this.presets, defaultName) >= 0 ? defaultName : '';
      const chatKey = getCurrentChatId();
      const bindings = readChatBindings();
      const boundName = chatKey ? normalizeSelectionValue(bindings[chatKey]) : '';
      this.activePresetName = boundName && findPresetIndex(this.presets, boundName) >= 0
        ? boundName
        : this.defaultPresetName;
      this.pageApiPresetName = readPageApiPreset();
      this.taskApiOverrides = readTaskOverrides();
    },

    async setEnabled(enabled: boolean): Promise<boolean> {
      const next = enabled === true;
      const prev = this.enabled;
      this.enabled = next;
      const ok = await writePlotEnabledBiDirectional(next);
      if (!ok) {
        this.enabled = prev;
        useToastStore().error('剧情推进开关保存失败，已撤销本次修改。', { muteable: false });
      }
      return ok;
    },

    async setPendingDisguiseEnabled(enabled: boolean): Promise<boolean> {
      const next = enabled === true;
      const plot = readPlotSettingsObj();
      const prev = plot['pendingDisguiseEnabled'] === true;
      plot['pendingDisguiseEnabled'] = next;
      this.pendingDisguiseEnabled = next;
      const ok = await writePlotSettingsObj(plot);
      if (!ok) {
        this.pendingDisguiseEnabled = prev;
        fallbackPlotSettings = { ...fallbackPlotSettings, pendingDisguiseEnabled: prev };
        useToastStore().error('剧情推进设置保存失败，已撤销本次修改。', { muteable: false });
      }
      return ok;
    },

    setActivePresetForCurrentChat(name: string): boolean {
      const normalized = normalizeSelectionValue(name);
      if (normalized && findPresetIndex(this.presets, normalized) < 0) return false;
      const chatKey = getCurrentChatId();
      const bindings = readChatBindings();
      if (chatKey) {
        if (normalized) bindings[chatKey] = normalized;
        else delete bindings[chatKey];
        void writeChatBindings(bindings).then(ok => {
          if (!ok) useToastStore().error('剧情推进绑定保存失败。', { muteable: false });
        });
      } else {
        const plot = readPlotSettingsObj();
        plot['lastUsedPresetName'] = normalized;
        void writePlotSettingsObj(plot).then(ok => {
          if (!ok) useToastStore().error('剧情推进设置保存失败。', { muteable: false });
        });
      }
      this.refreshFromSettings();
      syncActivePresetToDomain(this.activePresetName || this.defaultPresetName || 'builtin_time_recall');
      return true;
    },

    setDefaultPreset(name: string): boolean {
      const plot = readPlotSettingsObj();
      if (isDefaultSelection(name)) {
        plot['lastUsedPresetName'] = '';
        void writePlotSettingsObj(plot).then(ok => {
          if (!ok) useToastStore().error('剧情推进默认预设保存失败。', { muteable: false });
        });
        this.refreshFromSettings();
        syncActivePresetToDomain('builtin_time_recall');
        return true;
      }
      const idx = findPresetIndex(this.presets, name);
      if (idx < 0) return false;
      plot['lastUsedPresetName'] = this.presets[idx]!.name;
      void writePlotSettingsObj(plot).then(ok => {
        if (!ok) useToastStore().error('剧情推进默认预设保存失败。', { muteable: false });
      });
      this.refreshFromSettings();
      syncActivePresetToDomain(this.presets[idx]!.name);
      return true;
    },

    setPageApiPreset(name: string): void {
      const next = String(name || '').trim();
      fallbackPageApiPreset = next;
      this.pageApiPresetName = next;
      const bridge = getUiBridge();
      if (bridge) {
        const settings = bridge.runtime.services.settings;
        const activeCode = settings.getActiveIsolationCode();
        void settings.withWrite(draft => {
          const profile = draft.profiles[activeCode];
          if (!profile) return;
          profile.sections[SECTION_PLOT_API_PRESET] = next;
          if (next) {
            profile.featurePresetIds.plot = next;
          } else {
            delete profile.featurePresetIds.plot;
          }
        });
      }
    },

    setTaskApiOverride(taskId: string, presetName: string): void {
      const id = String(taskId || '').trim();
      if (!id) return;
      const next = String(presetName || '').trim();
      const overrides = readTaskOverrides();
      if (next) overrides[id] = next;
      else delete overrides[id];
      fallbackTaskOverrides = { ...overrides };
      this.taskApiOverrides = { ...overrides };
      if (getUiBridge()) {
        void writeSectionToSettings(SECTION_PLOT_TASK_OVERRIDES, () => ({ ...overrides }), {});
      }
    },

    savePreset(preset: AcuV2PlotPreset, originalName = ''): boolean {
      const newName = String(preset.name || '').trim();
      if (!newName) return false;
      const prevPlot = readPlotSettingsObj();
      const plot = clone(prevPlot);
      const list = Array.isArray(plot['promptPresets']) ? (plot['promptPresets'] as any[]) : [];
      const oldName = String(originalName || '').trim();
      const idxByNew = list.findIndex((p: any) => p?.name === newName);
      const idxByOld = oldName ? list.findIndex((p: any) => p?.name === oldName) : -1;
      if (idxByNew >= 0 && newName !== oldName) return false;

      const normalized: Record<string, any> = { ...clone(preset.raw), name: newName };
      if (oldName && oldName !== newName && idxByOld >= 0) {
        list[idxByOld] = normalized;
      } else if (idxByNew >= 0) {
        list[idxByNew] = normalized;
      } else if (idxByOld >= 0) {
        list[idxByOld] = normalized;
      } else {
        list.push(normalized);
      }
      plot['promptPresets'] = list;

      if (oldName && oldName !== newName) {
        if (plot['lastUsedPresetName'] === oldName) plot['lastUsedPresetName'] = newName;
        const bindings = readChatBindings();
        let changed = false;
        for (const [k, v] of Object.entries(bindings)) {
          if (v === oldName) {
            bindings[k] = newName;
            changed = true;
          }
        }
        if (changed) void writeChatBindings(bindings);
      }

      void writePlotSettingsObj(plot).then(ok => {
        if (!ok) {
          fallbackPlotSettings = clone(prevPlot);
          this.refreshFromSettings();
          useToastStore().error('剧情推进预设保存失败，已撤销本次修改。', { muteable: false });
        }
      });
      syncPresetToDomain(normalized);
      this.refreshFromSettings();
      return true;
    },

    deletePreset(name: string): boolean {
      const target = String(name || '').trim();
      if (!target) return false;
      const prevPlot = readPlotSettingsObj();
      const plot = clone(prevPlot);
      const list = Array.isArray(plot['promptPresets']) ? (plot['promptPresets'] as any[]) : [];
      const before = list.length;
      plot['promptPresets'] = list.filter((p: any) => p?.name !== target);
      if (plot['promptPresets'].length === before) return false;
      if (plot['lastUsedPresetName'] === target) plot['lastUsedPresetName'] = '';

      const bindings = readChatBindings();
      let changed = false;
      for (const [k, v] of Object.entries(bindings)) {
        if (v === target) {
          delete bindings[k];
          changed = true;
        }
      }
      if (changed) void writeChatBindings(bindings);

      void writePlotSettingsObj(plot).then(ok => {
        if (!ok) {
          fallbackPlotSettings = clone(prevPlot);
          this.refreshFromSettings();
          useToastStore().error('剧情推进预设删除失败，已撤销本次修改。', { muteable: false });
        }
      });
      const bridge = getUiBridge();
      if (bridge) void bridge.runtime.services.plot.deletePreset(target);
      this.refreshFromSettings();
      return true;
    },

    listImportConflicts(json: string): string[] | null {
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch {
        return null;
      }
      const presetPayloads = normalizeImportedPresetPayloads(parsed);
      if (presetPayloads.length === 0) return null;
      const existing = new Set(readPresetList().map(preset => preset.name));
      return [...new Set(presetPayloads.map(preset => String(preset['name'] || '').trim()))]
        .filter(name => name && existing.has(name));
    },

    importPresetFromJson(json: string): string | null {
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch {
        return null;
      }
      const presetPayloads = normalizeImportedPresetPayloads(parsed);
      if (presetPayloads.length === 0) return null;

      const prevPlot = readPlotSettingsObj();
      const plot = clone(prevPlot);
      const list = Array.isArray(plot['promptPresets']) ? (plot['promptPresets'] as any[]) : [];
      let firstImportedName = '';

      for (const presetPayload of presetPayloads) {
        const name = String(presetPayload['name'] || '').trim();
        if (!name) continue;
        const existingIndex = list.findIndex((preset: any) => preset?.name === name);
        if (existingIndex >= 0) list[existingIndex] = presetPayload;
        else list.push(presetPayload);
        if (!firstImportedName) firstImportedName = name;
        syncPresetToDomain(presetPayload);
      }

      if (!firstImportedName) return null;
      plot['promptPresets'] = list;
      void writePlotSettingsObj(plot).then(ok => {
        if (!ok) {
          fallbackPlotSettings = clone(prevPlot);
          this.refreshFromSettings();
          useToastStore().error('剧情推进预设导入保存失败，已撤销本次修改。', { muteable: false });
        }
      });
      this.refreshFromSettings();
      return firstImportedName;
    },

    exportPresetAsJson(name: string): string | null {
      const idx = findPresetIndex(this.presets, name);
      if (idx < 0) return null;
      const exportable = stripWorldbookSelectionForExport(this.presets[idx]!.raw);
      stripDefaultPlotRatesForV2Export(exportable);
      return JSON.stringify([exportable], null, 2);
    },
  },
});
