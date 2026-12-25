/**
 * router-store — 一级页路由
 *
 * 设计要点：
 * - 不引 vue-router；activePageId 直接驱动主区 <component :is>
 * - sidebar 数据驱动：`visiblePages` 按可见性过滤注册表
 * - activePageId 持久化到 acu_v2_ui_state.router；关闭后再开保留页面
 *   抽屉 / 滚动是页面内部状态，不在路由层处理（关闭/重开不持久化）
 */
import { defineStore } from 'pinia';
import {
  ACU_V2_BASIC_PAGE_ID,
  ACU_V2_DEFAULT_PAGE_ID,
  ACU_V2_PAGE_REGISTRY,
  ACU_V2_SUPPORT_PAGE_ID,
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
import { useUiModeStore } from './ui-mode-store';
import { setContentReplaceEnabledBySettings, syncContentReplaceAvailability } from './content-replace-gate';
import {
  getUiBridge,
  isDecisionRecallStandaloneActive,
  normalizeDecisionRecallSettings,
  readSectionFromSettings,
  readTokenSavingsSettings,
} from '../../ui-bridge';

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
  /** D7 / 4.1 中"默认隐藏 / 受控开启"feature gate 的开关表。 */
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

function readContinuationEnabled(): boolean {
  const settings = readSectionFromSettings<Record<string, unknown> | undefined>('continuationSettings', undefined);
  if (settings && typeof settings === 'object' && !Array.isArray(settings) && typeof settings['enabled'] === 'boolean') {
    return settings['enabled'];
  }
  return readSectionFromSettings<unknown>('continuationPageEnabled', true) !== false;
}

function readVectorIndexEnabled(): boolean {
  const bridge = getUiBridge();
  const globalFlag = bridge?.runtime.services.settings.getSnapshot().globalMeta.summaryVectorIndexModeGlobal;
  if (typeof globalFlag === 'boolean') {
    return globalFlag;
  }
  return readSectionFromSettings<unknown>('summaryVectorIndexModeDefault', false) === true;
}

function readPlotEnabled(): boolean {
  const bridge = getUiBridge();
  const globalFlag = bridge?.runtime.services.settings.getSnapshot().globalMeta.plotEnabledGlobal;
  if (typeof globalFlag === 'boolean') {
    return globalFlag;
  }
  const plot = readSectionFromSettings<Record<string, unknown> | undefined>('plotSettings', undefined);
  return plot?.['enabled'] === true;
}

function readInitialFeatureGates(): Record<string, boolean> {
  const rawRecall = readSectionFromSettings<unknown>('decisionRecallSettings', undefined);

  return {
    [FEATURE_GATE_CONTENT_REPLACE]: syncContentReplaceAvailability(),
    [FEATURE_GATE_TOKEN_SAVINGS]: readTokenSavingsSettings().enabled,
    [FEATURE_GATE_CONTINUATION]: readContinuationEnabled(),
    [FEATURE_GATE_PLOT]: readPlotEnabled(),
    [FEATURE_GATE_VECTOR_INDEX]: readVectorIndexEnabled(),
    [FEATURE_GATE_DECISION_RECALL]: normalizeDecisionRecallSettings(rawRecall).enabled,
    [FEATURE_FLAG_PLOT_PAUSED]: isDecisionRecallStandaloneActive(rawRecall),
  };
}

function readInitialActiveId(featureGates: Record<string, boolean>): string {
  const persisted = readSection<PersistedRouter>(SECTION_KEY);
  if (persisted && isKnownPage(persisted.activePageId)) {
    const activePageId = normalizePageId(persisted.activePageId) || persisted.activePageId;
    // 重载后先留出可操作入口，避免重型续写页因历史数据异常反复卡住面板。
    // 只影响新 store 初始化；本次会话内仍允许主动进入并保留当前页。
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
  if (uiMode.isBasicMode) return page.id === ACU_V2_BASIC_PAGE_ID || page.id === ACU_V2_SUPPORT_PAGE_ID;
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
      const isBasic = useUiModeStore().isBasicMode;
      for (const page of this.visiblePages) {
        const group: AcuV2PageGroup = isBasic ? 'overview' : page.group;
        out[group].push(page);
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
      // 切到当前不可见的页（如功能 gate 关闭后又试图回到对应页）
      // 时拒绝切换，让 sidebar 保持一致状态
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
    /**
     * 按设置权威源整体刷新功能页入口。导入设置、恢复默认、切聊天、重新打开界面等
     * 非仪表盘途径改了开关后调用，入口隐藏时一并收回当前页。
     */
    syncFeatureGatesFromSettings(): void {
      this.featureGates = { ...this.featureGates, ...readInitialFeatureGates() };
      this.ensureActiveVisible();
    },
    /** 当前页变成不可见时回退到默认页。 */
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
