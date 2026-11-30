import { defineStore } from 'pinia';
import { setWarnLogEnabledByDevOption_ACU as applyWarnLogEnabled } from '../../shared/log-buffer';
import {
  EXTRA_PROMPT_DEFAULT_SELECTION_ACU,
  EXTRA_PROMPT_KIND_KEYS_ACU,
  SCOPE_GUARD_DEFAULT_TARGETS_ACU,
  SCOPE_GUARD_TARGET_KEYS_ACU,
  setExtraPromptSelection_ACU as applyExtraPromptSelection,
  setScopeGuardPromptEnabled_ACU as applyScopeGuardPrompt,
  setScopeGuardTargets_ACU as applyScopeGuardTargets,
  type ExtraPromptKind_ACU,
  type ScopeGuardTarget_ACU,
} from '../../service/ai/scope-guard-prompt';
import { readSection, writeSection } from './persistence';

const SECTION_KEY = 'devOptions';

export interface DevOptionsState {
  developerOptionsEnabled: boolean;
  plotAdvanced: boolean;
  warnLogEnabled: boolean;
  apiReconfirm: boolean;
  scopeGuardPrompt: boolean;
  extraPrompts: Record<ExtraPromptKind_ACU, boolean>;
  scopeGuardTargets: Record<ScopeGuardTarget_ACU, boolean>;
}

interface PersistedShape {
  developerOptionsEnabled?: unknown;
  plotAdvanced?: unknown;
  warnLogEnabled?: unknown;
  apiReconfirm?: unknown;
  scopeGuardPrompt?: unknown;
  extraPrompts?: unknown;
  scopeGuardTargets?: unknown;
}

function normalizeScopeGuardTargets(raw: unknown): Record<ScopeGuardTarget_ACU, boolean> {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return Object.fromEntries(SCOPE_GUARD_TARGET_KEYS_ACU.map(key => [
    key,
    typeof source[key] === 'boolean' ? source[key] : SCOPE_GUARD_DEFAULT_TARGETS_ACU[key],
  ])) as Record<ScopeGuardTarget_ACU, boolean>;
}

function normalizeExtraPrompts(raw: unknown): Record<ExtraPromptKind_ACU, boolean> {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return Object.fromEntries(EXTRA_PROMPT_KIND_KEYS_ACU.map(key => [
    key,
    typeof source[key] === 'boolean' ? source[key] : EXTRA_PROMPT_DEFAULT_SELECTION_ACU[key],
  ])) as Record<ExtraPromptKind_ACU, boolean>;
}

function loadFromStorage(): DevOptionsState {
  const raw = readSection<PersistedShape>(SECTION_KEY) ?? {};
  return {
    developerOptionsEnabled: raw.developerOptionsEnabled === true,
    plotAdvanced: raw.plotAdvanced === true,
    warnLogEnabled: raw.warnLogEnabled === true,
    apiReconfirm: raw.apiReconfirm !== false,
    scopeGuardPrompt: raw.scopeGuardPrompt === true,
    extraPrompts: normalizeExtraPrompts(raw.extraPrompts),
    scopeGuardTargets: normalizeScopeGuardTargets(raw.scopeGuardTargets),
  };
}

function persist(state: DevOptionsState): void {
  writeSection(SECTION_KEY, {
    developerOptionsEnabled: state.developerOptionsEnabled,
    plotAdvanced: state.plotAdvanced,
    warnLogEnabled: state.warnLogEnabled,
    apiReconfirm: state.apiReconfirm,
    scopeGuardPrompt: state.scopeGuardPrompt,
    extraPrompts: { ...state.extraPrompts },
    scopeGuardTargets: { ...state.scopeGuardTargets },
  });
}

export const useDevOptionsStore = defineStore('acu-v2-dev-options', {
  state: (): DevOptionsState => {
    const state = loadFromStorage();
    applyWarnLogEnabled(state.warnLogEnabled);
    return state;
  },
  actions: {
    setDeveloperOptionsEnabled(enabled: boolean): void {
      this.developerOptionsEnabled = !!enabled;
      persist(this.$state);
    },
    setPlotAdvanced(enabled: boolean): void {
      this.plotAdvanced = !!enabled;
      persist(this.$state);
    },
    setWarnLogEnabled(enabled: boolean): void {
      this.warnLogEnabled = !!enabled;
      applyWarnLogEnabled(this.warnLogEnabled);
      persist(this.$state);
    },
    setApiReconfirm(enabled: boolean): void {
      this.apiReconfirm = !!enabled;
      persist(this.$state);
    },
    setScopeGuardPrompt(enabled: boolean): void {
      this.scopeGuardPrompt = !!enabled;
      applyScopeGuardPrompt(this.scopeGuardPrompt);
      persist(this.$state);
    },
    setExtraPromptKind(kind: ExtraPromptKind_ACU, enabled: boolean): void {
      if (!EXTRA_PROMPT_KIND_KEYS_ACU.includes(kind)) return;
      this.extraPrompts = { ...this.extraPrompts, [kind]: !!enabled };
      applyExtraPromptSelection(this.extraPrompts);
      persist(this.$state);
    },
    setScopeGuardTarget(target: ScopeGuardTarget_ACU, enabled: boolean): void {
      if (!SCOPE_GUARD_TARGET_KEYS_ACU.includes(target)) return;
      this.scopeGuardTargets = { ...this.scopeGuardTargets, [target]: !!enabled };
      applyScopeGuardTargets(this.scopeGuardTargets);
      persist(this.$state);
    },
    refresh(): void {
      const next = loadFromStorage();
      this.developerOptionsEnabled = next.developerOptionsEnabled;
      this.plotAdvanced = next.plotAdvanced;
      this.warnLogEnabled = next.warnLogEnabled;
      this.apiReconfirm = next.apiReconfirm;
      this.scopeGuardPrompt = next.scopeGuardPrompt;
      this.extraPrompts = next.extraPrompts;
      this.scopeGuardTargets = next.scopeGuardTargets;
      applyWarnLogEnabled(this.warnLogEnabled);
      applyScopeGuardPrompt(this.scopeGuardPrompt);
      applyExtraPromptSelection(this.extraPrompts);
      applyScopeGuardTargets(this.scopeGuardTargets);
    },
  },
});
