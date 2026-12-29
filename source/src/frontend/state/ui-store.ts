import { defineStore } from 'pinia';
import { readUiSection, patchUiSection } from './storage';

export type FrontendNavTab = 'chat' | 'tables' | 'plot' | 'settings';
export type FrontendUiMode = 'basic' | 'advanced';

export interface FrontendDetailRoute {
  kind: string;
  targetId?: string;
  title?: string;
}

interface FrontendUiStoreState {
  isOpen: boolean;
  activeTab: FrontendNavTab;
  detail: FrontendDetailRoute | null;
  searchOpen: boolean;
  mode: FrontendUiMode;
  developerOptionsEnabled: boolean;
  warnLogEnabled: boolean;
  drafts: Record<string, Record<string, unknown>>;
  scrollPositions: Record<string, number>;
  refreshTick: number;
}

function readInitialMode(): FrontendUiMode {
  const raw = readUiSection<{ mode?: unknown }>('uiMode');
  return raw?.mode === 'advanced' ? 'advanced' : 'basic';
}

function readInitialDevOptions(): { developerOptionsEnabled: boolean; warnLogEnabled: boolean } {
  const raw = readUiSection<{ developerOptionsEnabled?: unknown; warnLogEnabled?: unknown }>('devOptions');
  return {
    developerOptionsEnabled: raw?.developerOptionsEnabled === true,
    warnLogEnabled: raw?.warnLogEnabled === true,
  };
}

function readInitialTab(): FrontendNavTab {
  const raw = readUiSection<{ activeTab?: unknown }>('frontendNav');
  const tab = raw?.activeTab;
  return tab === 'tables' || tab === 'plot' || tab === 'settings' ? tab : 'chat';
}

export const useFrontendUiStore = defineStore('acu-frontend-ui', {
  state: (): FrontendUiStoreState => {
    const dev = readInitialDevOptions();
    return {
      isOpen: false,
      activeTab: readInitialTab(),
      detail: null,
      searchOpen: false,
      mode: readInitialMode(),
      developerOptionsEnabled: dev.developerOptionsEnabled,
      warnLogEnabled: dev.warnLogEnabled,
      drafts: {},
      scrollPositions: {},
      refreshTick: 0,
    };
  },
  actions: {
    setOpen(open: boolean): void {
      this.isOpen = open;
      if (open) this.refreshTick += 1;
    },
    navigate(tab: FrontendNavTab, detail: FrontendDetailRoute | null = null): void {
      this.activeTab = tab;
      this.detail = detail;
      this.searchOpen = false;
      patchUiSection('frontendNav', { activeTab: tab });
    },
    openDetail(detail: FrontendDetailRoute): void {
      this.detail = detail;
    },
    closeDetail(): void {
      this.detail = null;
    },
    setSearchOpen(open: boolean): void {
      this.searchOpen = open;
    },
    /** 切换基础/高手模式仅改变信息密度与入口可见性，绝不启停任何业务功能。 */
    setMode(mode: FrontendUiMode): void {
      this.mode = mode === 'advanced' ? 'advanced' : 'basic';
      patchUiSection('uiMode', { mode: this.mode });
    },
    setDeveloperOptionsEnabled(enabled: boolean): void {
      this.developerOptionsEnabled = enabled === true;
      patchUiSection('devOptions', { developerOptionsEnabled: this.developerOptionsEnabled });
    },
    setWarnLogEnabled(enabled: boolean): void {
      this.warnLogEnabled = enabled === true;
      patchUiSection('devOptions', { warnLogEnabled: this.warnLogEnabled });
    },
    setDraft(key: string, value: Record<string, unknown>): void {
      this.drafts[key] = value;
    },
    getDraft<T extends Record<string, unknown>>(key: string): T | undefined {
      return this.drafts[key] as T | undefined;
    },
    clearDraft(key: string): void {
      delete this.drafts[key];
    },
    setScrollPosition(key: string, value: number): void {
      this.scrollPositions[key] = value;
    },
    getScrollPosition(key: string): number {
      return this.scrollPositions[key] ?? 0;
    },
    bumpRefresh(): void {
      this.refreshTick += 1;
    },
  },
});
