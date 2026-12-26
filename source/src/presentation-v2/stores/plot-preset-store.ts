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
import { createBuiltinTimeRecallPreset } from '../../domain/plot/plot-presets';
import type { PlotPresetConfig } from '../../domain/m4-contracts';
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
  // Master default for new presets (PW-10): 25, not 20.
  recallCount: 25,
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
  if (!getUiBridge()) return Promise.resolve(true);
  // Route through writeSectionToSettings so the optimistic pending overlay is
  // installed synchronously: refreshFromSettings() immediately after this
  // call (before persistence settles) must already see the new binding
  // instead of bouncing back to the global default (P0-F4 race).
  const currentWrite = writeSectionToSettings<Record<string, string>>(
    SECTION_PLOT_BINDINGS,
    () => ({ ...bindings }),
    {},
  );
  const legacyWrite = writeSectionToSettings<Record<string, string>>(
    SECTION_PLOT_BINDINGS_LEGACY,
    () => ({ ...bindings }),
    {},
  );
  return Promise.all([currentWrite, legacyWrite]).then(results => results.every(Boolean));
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

function parseBuiltinRulePairs(raw: string | undefined): Array<{ start: string; end: string }> {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: Array<{ start: string; end: string }> = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const start = String(rec['start'] ?? '');
      const end = String(rec['end'] ?? '');
      if (start && end) out.push({ start, end });
    }
    return out;
  } catch {
    return [];
  }
}

export function getDefaultPlotPresetRawForV2(): Record<string, any> {
  const builtin = createBuiltinTimeRecallPreset();
  // Carry the builtin defaults the drawer edits (contextTurns, tag-filter
  // rules, final directive) so a create-from-default preset does not lose
  // them on its first save.
  return {
    name: '',
    ...DEFAULT_PLOT_RATES,
    contextTurns: builtin.contextTurns,
    contextExtractRules: [],
    contextExcludeRules: parseBuiltinRulePairs(builtin.contextExcludeRules),
    finalSystemDirective: builtin.finalSystemDirective ?? '',
    plotTasks: clone(builtin.tasks),
  };
}

/**
 * Structural view of the plot domain methods the store mirrors writes to.
 * The shared `IPlotDomain` contract only declares preset CRUD; the active
 * preset / chat-binding setters live on the concrete service.
 */
interface PlotDomainSyncSurface {
  upsertPreset?: (preset: PlotPresetConfig) => Promise<boolean>;
  deletePreset?: (presetId: string) => Promise<boolean>;
  setActivePreset?: (presetId: string) => Promise<boolean>;
  setActivePresetForCurrentChat?: (presetId: string, chatId?: string) => Promise<boolean>;
  clearActivePresetForCurrentChat?: (chatId?: string) => Promise<boolean>;
}

function getPlotDomainSync(): PlotDomainSyncSurface | null {
  const bridge = getUiBridge();
  if (!bridge) return null;
  return bridge.runtime.services.plot as unknown as PlotDomainSyncSurface;
}

/**
 * Mirrors one raw (UI-shaped, `plotTasks`) preset into the plot domain.
 * The RAW object is passed verbatim — never a normalized copy — so the
 * domain's draft-raw upsert stores exactly what the store persisted
 * (segment deletable/mainSlot, task description/triggerWhen/..., context
 * rules in UI array shape) instead of rewriting `promptPresets` with a
 * lossy tasks-shaped normalization (P0-F3). On rename the old domain entry
 * is removed first so no ghost preset lingers in the domain mirror list.
 * Returns false only on an explicit domain failure (`false` or throw);
 * a missing bridge/method is a no-op success.
 */
async function syncPresetToDomain(raw: Record<string, any>, previousName = ''): Promise<boolean> {
  const plotService = getPlotDomainSync();
  if (!plotService) return true;
  try {
    const oldName = String(previousName || '').trim();
    const newName = String(raw['name'] ?? '').trim();
    if (oldName && newName && oldName !== newName && typeof plotService.deletePreset === 'function') {
      await plotService.deletePreset(oldName);
    }
    if (typeof plotService.upsertPreset !== 'function') return true;
    const result: unknown = await plotService.upsertPreset(clone(raw) as unknown as PlotPresetConfig);
    return result !== false;
  } catch {
    return false;
  }
}

/** Mirrors the GLOBAL active preset pointer. Chat-scoped selection must never call this. */
async function syncGlobalActivePresetToDomain(nameOrId: string): Promise<boolean> {
  const plotService = getPlotDomainSync();
  if (!plotService || typeof plotService.setActivePreset !== 'function') return true;
  try {
    const result: unknown = await plotService.setActivePreset(nameOrId);
    return result !== false;
  } catch {
    return false;
  }
}

/**
 * Mirrors a chat-scoped binding into the plot domain. Uses the domain's
 * chat-only setter (or its clear counterpart), which never writes the
 * global default (`lastUsedPresetName` / `activePresetId`) — the old store
 * code called the global `setActivePreset` here and polluted the default.
 */
async function syncChatBindingToDomain(presetName: string, chatKey: string): Promise<boolean> {
  const plotService = getPlotDomainSync();
  if (!plotService) return true;
  try {
    if (presetName) {
      if (typeof plotService.setActivePresetForCurrentChat !== 'function') return true;
      const result: unknown = await plotService.setActivePresetForCurrentChat(presetName, chatKey);
      return result !== false;
    }
    if (typeof plotService.clearActivePresetForCurrentChat === 'function') {
      const result: unknown = await plotService.clearActivePresetForCurrentChat(chatKey);
      return result !== false;
    }
    return true;
  } catch {
    return false;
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

    async setActivePresetForCurrentChat(name: string): Promise<boolean> {
      const normalized = normalizeSelectionValue(name);
      if (normalized && findPresetIndex(this.presets, normalized) < 0) return false;
      const chatKey = getCurrentChatId();
      if (chatKey) {
        const bindings = readChatBindings();
        if (normalized) bindings[chatKey] = normalized;
        else delete bindings[chatKey];
        // Optimistic synchronous update: the picker must show the requested
        // preset immediately, never bounce back to the global default while
        // the bindings write is still in flight (P0-F4).
        const prevActive = this.activePresetName;
        this.activePresetName = normalized || this.defaultPresetName;
        const ok = await writeChatBindings(bindings);
        if (!ok) {
          fallbackChatBindings = readChatBindings();
          this.refreshFromSettings();
          if (this.activePresetName === (normalized || this.defaultPresetName)) {
            this.activePresetName = prevActive;
          }
          useToastStore().error('剧情推进绑定保存失败，已撤销本次修改。', { muteable: false });
          return false;
        }
        // Chat scope only: mirror via the domain chat-binding setter, which
        // never touches the global default. Never call the global
        // setActivePreset here (it would overwrite lastUsedPresetName).
        const synced = await syncChatBindingToDomain(normalized, chatKey);
        if (!synced) {
          useToastStore().error('剧情推进绑定已保存，但运行时同步失败。', { muteable: false });
          this.refreshFromSettings();
          return false;
        }
        this.refreshFromSettings();
        // refreshFromSettings recomputes from bindings+default; guard the
        // cleared-binding case so the UI deterministically follows global.
        if (!normalized) this.activePresetName = this.defaultPresetName;
        else if (this.activePresetName !== normalized) this.activePresetName = normalized;
        return true;
      }
      // No chat open: legacy semantics write the global default pointer.
      const prevPlot = readPlotSettingsObj();
      const plot = clone(prevPlot);
      plot['lastUsedPresetName'] = normalized;
      const ok = await writePlotSettingsObj(plot);
      if (!ok) {
        fallbackPlotSettings = clone(prevPlot);
        this.refreshFromSettings();
        useToastStore().error('剧情推进设置保存失败，已撤销本次修改。', { muteable: false });
        return false;
      }
      this.refreshFromSettings();
      await syncGlobalActivePresetToDomain(normalized || 'builtin_time_recall');
      this.refreshFromSettings();
      return true;
    },

    async setDefaultPreset(name: string): Promise<boolean> {
      const prevPlot = readPlotSettingsObj();
      let targetName = '';
      if (!isDefaultSelection(name)) {
        const idx = findPresetIndex(this.presets, name);
        if (idx < 0) return false;
        targetName = this.presets[idx]!.name;
      }
      const plot = clone(prevPlot);
      plot['lastUsedPresetName'] = targetName;
      const ok = await writePlotSettingsObj(plot);
      if (!ok) {
        fallbackPlotSettings = clone(prevPlot);
        this.refreshFromSettings();
        useToastStore().error('剧情推进默认预设保存失败，已撤销本次修改。', { muteable: false });
        return false;
      }
      this.refreshFromSettings();
      // Global default is the only store path allowed to move the domain's
      // global active pointer. Current-chat binding (if any) is untouched.
      const synced = await syncGlobalActivePresetToDomain(targetName || 'builtin_time_recall');
      if (!synced) {
        useToastStore().error('剧情推进默认预设已保存，但运行时同步失败。', { muteable: false });
        this.refreshFromSettings();
        return false;
      }
      this.refreshFromSettings();
      return true;
    },

    async setPageApiPreset(name: string): Promise<boolean> {
      const next = String(name || '').trim();
      const prev = this.pageApiPresetName;
      fallbackPageApiPreset = next;
      this.pageApiPresetName = next;
      const bridge = getUiBridge();
      if (!bridge) return true;
      const settings = bridge.runtime.services.settings;
      const activeCode = settings.getActiveIsolationCode();
      const res = await settings.withWrite(draft => {
        const profile = draft.profiles[activeCode];
        if (!profile) return;
        profile.sections[SECTION_PLOT_API_PRESET] = next;
        if (next) {
          profile.featurePresetIds.plot = next;
        } else {
          delete profile.featurePresetIds.plot;
        }
      });
      if (!res.ok) {
        fallbackPageApiPreset = prev;
        this.pageApiPresetName = prev;
        useToastStore().error('剧情推进 API 预设保存失败，已撤销本次修改。', { muteable: false });
        return false;
      }
      return true;
    },

    async setTaskApiOverride(taskId: string, presetName: string): Promise<boolean> {
      const id = String(taskId || '').trim();
      if (!id) return false;
      const next = String(presetName || '').trim();
      const prevOverrides = { ...this.taskApiOverrides };
      const overrides = readTaskOverrides();
      if (next) overrides[id] = next;
      else delete overrides[id];
      fallbackTaskOverrides = { ...overrides };
      this.taskApiOverrides = { ...overrides };
      if (!getUiBridge()) return true;
      const ok = await writeSectionToSettings<Record<string, string>>(
        SECTION_PLOT_TASK_OVERRIDES,
        () => ({ ...overrides }),
        {},
      );
      if (!ok) {
        fallbackTaskOverrides = { ...prevOverrides };
        this.taskApiOverrides = { ...prevOverrides };
        useToastStore().error('任务 API 预设保存失败，已撤销本次修改。', { muteable: false });
        return false;
      }
      return true;
    },

    async savePreset(preset: AcuV2PlotPreset, originalName = ''): Promise<boolean> {
      const newName = String(preset.name || '').trim();
      if (!newName) return false;
      const prevPlot = readPlotSettingsObj();
      const plot = clone(prevPlot);
      const list = Array.isArray(plot['promptPresets']) ? (plot['promptPresets'] as any[]) : [];
      const oldName = String(originalName || '').trim();
      const idxByNew = list.findIndex((p: any) => p?.name === newName);
      const idxByOld = oldName ? list.findIndex((p: any) => p?.name === oldName) : -1;
      if (idxByNew >= 0 && newName !== oldName) return false;

      const wasDefaultBefore = String(prevPlot['lastUsedPresetName'] || '').trim() === oldName && oldName !== '';
      // Verbatim raw clone: every preset/task/segment field the caller put in
      // `preset.raw` (description, triggerWhen, mergeStrategy,
      // finalDirectiveTemplate, taskApiPreset, contextTurns, segment
      // deletable/mainSlot/isMain/isMain2, unknown extras, ...) survives.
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
      }

      const ok = await writePlotSettingsObj(plot);
      if (!ok) {
        fallbackPlotSettings = clone(prevPlot);
        this.refreshFromSettings();
        useToastStore().error('剧情推进预设保存失败，已撤销本次修改。', { muteable: false });
        return false;
      }
      this.refreshFromSettings();

      if (oldName && oldName !== newName) {
        const bindings = readChatBindings();
        let changed = false;
        for (const [k, v] of Object.entries(bindings)) {
          if (v === oldName) {
            bindings[k] = newName;
            changed = true;
          }
        }
        if (changed) {
          const bindingsOk = await writeChatBindings(bindings);
          if (!bindingsOk) {
            useToastStore().error('预设已保存，但当前聊天绑定同步失败，请重新选择预设。', { muteable: false });
            this.refreshFromSettings();
            return false;
          }
        }
      }

      const synced = await syncPresetToDomain(normalized, oldName);
      if (!synced) {
        useToastStore().error('剧情推进预设已保存，但运行时同步失败。', { muteable: false });
        this.refreshFromSettings();
        return false;
      }
      // Rename of the global default: the domain mirror's active pointer was
      // reset by the old-entry cleanup; restore it to the new name.
      if (wasDefaultBefore && oldName !== newName && plot['lastUsedPresetName'] === newName) {
        await syncGlobalActivePresetToDomain(newName);
      }
      this.refreshFromSettings();
      return true;
    },

    async deletePreset(name: string): Promise<boolean> {
      const target = String(name || '').trim();
      if (!target) return false;
      const prevPlot = readPlotSettingsObj();
      const plot = clone(prevPlot);
      const list = Array.isArray(plot['promptPresets']) ? (plot['promptPresets'] as any[]) : [];
      const before = list.length;
      plot['promptPresets'] = list.filter((p: any) => p?.name !== target);
      if (plot['promptPresets'].length === before) return false;
      if (plot['lastUsedPresetName'] === target) plot['lastUsedPresetName'] = '';

      const ok = await writePlotSettingsObj(plot);
      if (!ok) {
        fallbackPlotSettings = clone(prevPlot);
        this.refreshFromSettings();
        useToastStore().error('剧情推进预设删除失败，已撤销本次修改。', { muteable: false });
        return false;
      }
      this.refreshFromSettings();

      const bindings = readChatBindings();
      let changed = false;
      for (const [k, v] of Object.entries(bindings)) {
        if (v === target) {
          delete bindings[k];
          changed = true;
        }
      }
      if (changed) {
        const bindingsOk = await writeChatBindings(bindings);
        if (!bindingsOk) {
          useToastStore().error('预设已删除，但当前聊天绑定清理失败。', { muteable: false });
          this.refreshFromSettings();
          return false;
        }
      }

      // Mirror cleanup: remove the preset from the domain-owned list too, or
      // listPresets() would resurrect it from the plotPresets section.
      const plotService = getPlotDomainSync();
      if (plotService && typeof plotService.deletePreset === 'function') {
        try {
          await plotService.deletePreset(target);
        } catch {
          // promptPresets (the authoritative raw list) is already updated;
          // the domain mirror is best-effort here.
        }
      }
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
      // PW-13: a single-object (vnext export) payload must report its name
      // conflict too, so callers run the same overwrite confirmation as for
      // array imports instead of silently overwriting the existing preset.
      if (presetPayloads.length === 0) {
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const singleName = String((parsed as Record<string, unknown>)['name'] ?? '').trim();
          if (singleName) {
            const existing = new Set(readPresetList().map(preset => preset.name));
            return existing.has(singleName) ? [singleName] : [];
          }
        }
        return null;
      }
      const existing = new Set(readPresetList().map(preset => preset.name));
      return [...new Set(presetPayloads.map(preset => String(preset['name'] || '').trim()))]
        .filter(name => name && existing.has(name));
    },

    async importPresetFromJson(json: string): Promise<string | null> {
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
      }

      if (!firstImportedName) return null;
      plot['promptPresets'] = list;
      const ok = await writePlotSettingsObj(plot);
      if (!ok) {
        fallbackPlotSettings = clone(prevPlot);
        this.refreshFromSettings();
        useToastStore().error('剧情推进预设导入保存失败，已撤销本次修改。', { muteable: false });
        return null;
      }
      this.refreshFromSettings();
      // Mirror imported presets into the domain with their RAW payloads
      // (all fields verbatim); failures here do not undo the authoritative
      // promptPresets write above.
      for (const presetPayload of presetPayloads) {
        await syncPresetToDomain(presetPayload);
      }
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
