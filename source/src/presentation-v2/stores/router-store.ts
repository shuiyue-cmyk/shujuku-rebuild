import { defineStore } from 'pinia';
import {
  ACU_V2_BASIC_PAGE_ID,
  ACU_V2_DEFAULT_PAGE_ID,
  ACU_V2_PAGE_REGISTRY,
  FEATURE_GATE_CONTENT_REPLACE,
  FEATURE_GATE_TOKEN_SAVINGS,
  FEATURE_FLAG_PLOT_PAUSED,
  FEATURE_GATE_CONTINUATION,
  FEATURE_GATE_DECISION_RECALL,
  FEATURE_GATE_PLOT,
  FEATURE_GATE_VECTOR_INDEX,
} from '../router/page-registry';
import type { AcuV2Page, AcuV2PageGroup } from '../router/page-types';
import { ACU_V2_PAGE_GROUPS } from '../router/page-types';
import { readSection, writeSection } from './persistence';
import { settings_ACU } from '../../service/runtime/state-manager';
import { useUiModeStore } from './ui-mode-store';
import { setContentReplaceEnabledBySettings, syncContentReplaceAvailability } from './content-replace-gate';
import { isDecisionRecallStandaloneActive_ACU, normalizeDecisionRecallSettings_ACU } from '../../service/decision-recall/decision-recall-settings';
import { readTokenSavingsSettings_ACU } from '../../service/optimization/token-savings-settings';

const SECTION_KEY = 'router';
const LEGACY_PAGE_ID_ALIASES: Record<string, string> = {
  'sql-console': 'advanced-tools',
  'log-viewer': 'advanced-tools',
};

interface PersistedRouter {
  activePageId: string;
}

interface RouterState {
  activePageId: string;
  featureGates: Record<string, boolean>;
}

function normalizePageId(id: unknown): string | null {
  if (typeof id !== 'string') return null;
  return LEGACY_PAGE_ID_ALIASES[id] || id;
}

function isKnownPage(id: unknown): id is string {
  const normalized = normalizePageId(id);
  return Boolean(normalized && ACU_V2_PAGE_REGISTRY.some(p => p.id === normalized));
}

function readInitialFeatureGates(): Record<string, boolean> {
  return {
    [FEATURE_GATE_CONTENT_REPLACE]: syncContentReplaceAvailability(),
    [FEATURE_GATE_TOKEN_SAVINGS]: readTokenSavingsSettings_ACU().enabled,
    [FEATURE_GATE_CONTINUATION]: settings_ACU?.continuationPageEnabled !== false,
    [FEATURE_GATE_PLOT]: settings_ACU?.plotSettings?.enabled === true,
    [FEATURE_GATE_VECTOR_INDEX]: settings_ACU?.summaryVectorIndexModeDefault === true,
    [FEATURE_GATE_DECISION_RECALL]: normalizeDecisionRecallSettings_ACU(settings_ACU?.decisionRecallSettings).enabled,
    [FEATURE_FLAG_PLOT_PAUSED]: isDecisionRecallStandaloneActive_ACU(settings_ACU?.decisionRecallSettings),
  };
}

function readInitialActiveId(featureGates: Record<string, boolean>): string {
  const persisted = readSection<PersistedRouter>(SECTION_KEY);
  if (persisted && isKnownPage(persisted.activePageId)) {
    const activePageId = normalizePageId(persisted.activePageId) || persisted.activePageId;
    if (activePageId === 'continuation') return defaultVisiblePageId();
    const page = ACU_V2_PAGE_REGISTRY.find(p => p.id === activePageId);
    const initialState: RouterState = {
      activePageId,
      featureGates,
    };
    if (page && isPageVisible(page, initialState)) return activePageId;
  }
  return defaultVisiblePageId();
}

function isPageVisible(page: AcuV2Page, state: RouterState): boolean {
  const uiMode = useUiModeStore();
  if (uiMode.isBasicMode) return page.id === ACU_V2_BASIC_PAGE_ID;
  if (page.id === ACU_V2_BASIC_PAGE_ID) return false;
  if (page.featureGate && !state.featureGates[page.featureGate]) return false;
  if (page.visibleWhen && !page.visibleWhen()) return false;
  return true;
}

function defaultVisiblePageId(): string {
  return useUiModeStore().isBasicMode ? ACU_V2_BASIC_PAGE_ID : ACU_V2_DEFAULT_PAGE_ID;
}

export const useRouterStore = defineStore('acu-v2-router', {
  state: (): RouterState => {
    const featureGates = readInitialFeatureGates();
    return {
      activePageId: readInitialActiveId(featureGates),
      featureGates,
    };
  },
  getters: {
    pageRegistry: (): readonly AcuV2Page[] => ACU_V2_PAGE_REGISTRY,
    groups: (): typeof ACU_V2_PAGE_GROUPS => ACU_V2_PAGE_GROUPS,
    visiblePages(state): AcuV2Page[] {
      return ACU_V2_PAGE_REGISTRY.filter(p => isPageVisible(p, state));
    },
    visiblePagesByGroup(): Record<AcuV2PageGroup, AcuV2Page[]> {
      const out: Record<AcuV2PageGroup, AcuV2Page[]> = {
        overview: [],
        config: [],
        feature: [],
        tool: [],
        developer: [],
      };
      for (const page of this.visiblePages) {
        out[page.group].push(page);
      }
      return out;
    },
    activePage(state): AcuV2Page | null {
      return ACU_V2_PAGE_REGISTRY.find(p => p.id === state.activePageId) ?? null;
    },
  },
  actions: {
    setActivePage(id: string): void {
      const normalizedId = normalizePageId(id);
      if (!normalizedId) return;
      const target = ACU_V2_PAGE_REGISTRY.find(p => p.id === normalizedId);
      if (!target) return;
      if (!isPageVisible(target, this)) return;
      this.activePageId = normalizedId;
      this.persist();
    },
    setFeatureGate(key: string, on: boolean): void {
      const next = key === FEATURE_GATE_CONTENT_REPLACE
        ? setContentReplaceEnabledBySettings(on)
        : on;
      this.featureGates = { ...this.featureGates, [key]: next };
      this.ensureActiveVisible();
    },
    syncFeatureGate(key: string, on: boolean): void {
      this.featureGates = { ...this.featureGates, [key]: on };
      this.ensureActiveVisible();
    },
    syncFeatureGatesFromSettings(): void {
      this.featureGates = { ...this.featureGates, ...readInitialFeatureGates() };
      this.ensureActiveVisible();
    },
    ensureActiveVisible(): void {
      const current = this.activePage;
      if (current && isPageVisible(current, this)) return;
      this.activePageId = defaultVisiblePageId();
      this.persist();
    },
    persist(): void {
      writeSection(SECTION_KEY, { activePageId: this.activePageId } satisfies PersistedRouter);
    },
  },
});
