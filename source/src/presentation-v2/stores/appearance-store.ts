/**
 * appearance-store — 新 UI 外观偏好。
 *
 * 本机显示偏好独立持久化到 acu_v2_ui_state.appearance；
 * 不进入主题导入/导出，也不触碰业务配置。
 */
import { defineStore } from 'pinia';
import { readSection, writeSection } from './persistence';

export type AcuUiScale = '100' | '110' | '125';

export interface AcuUiScaleOption {
  value: AcuUiScale;
  label: string;
  cssScale: '1' | '1.1' | '1.25';
}

export const ACU_UI_SCALE_OPTIONS: readonly AcuUiScaleOption[] = [
  { value: '100', label: '100%', cssScale: '1' },
  { value: '110', label: '110%', cssScale: '1.1' },
  { value: '125', label: '125%', cssScale: '1.25' },
] as const;

export const ACU_DEFAULT_UI_SCALE: AcuUiScale = '100';

/** 默认风格使用所选主题，其他风格各有一套外壳、控件与配色。 */
export type AcuUiStyle = 'default' | 'claude' | 'minimax' | 'astra';

export const ACU_UI_STYLE_OPTIONS: readonly { value: AcuUiStyle; label: string }[] = [
  { value: 'default', label: '默认' },
  { value: 'claude', label: 'Claude' },
  { value: 'minimax', label: 'Minimax' },
  { value: 'astra', label: 'Astra' },
] as const;

export const ACU_DEFAULT_UI_STYLE: AcuUiStyle = 'default';

/**
 * 自带配色的风格共用颜色模式。
 * 持久化键沿用 claudeColorMode：改名会让已保存的偏好悄悄回落「跟随系统」。
 */
export type AcuClaudeColorMode = 'light' | 'system' | 'dark';

export const ACU_CLAUDE_COLOR_MODE_OPTIONS: readonly { value: AcuClaudeColorMode; label: string }[] = [
  { value: 'light', label: '浅色' },
  { value: 'system', label: '跟随系统' },
  { value: 'dark', label: '深色' },
] as const;

export const ACU_DEFAULT_CLAUDE_COLOR_MODE: AcuClaudeColorMode = 'system';

const SECTION_KEY = 'appearance';

interface PersistedAppearance {
  uiScale?: unknown;
  uiStyle?: unknown;
  liquidGlass?: unknown;
  showHelp?: unknown;
  railCollapsed?: unknown;
  claudeColorMode?: unknown;
  claudeStyleSuggested?: unknown;
}

interface AppearanceState {
  uiScale: AcuUiScale;
  uiStyle: AcuUiStyle;
  liquidGlass: boolean;
  showHelp: boolean;
  railCollapsed: boolean;
  claudeColorMode: AcuClaudeColorMode;
  /** 默认风格下选 Claude 主题时是否已提示过「有 Claude 整体风格」（只提示一次，不论是否切换） */
  claudeStyleSuggested: boolean;
  /** 宿主窗口当前的系统明暗（不持久化，由挂载时的监听写入）。 */
  systemPrefersDark: boolean;
}

export function isUiScale(value: unknown): value is AcuUiScale {
  return typeof value === 'string' && ACU_UI_SCALE_OPTIONS.some(option => option.value === value);
}

export function normalizeUiScale(value: unknown): AcuUiScale {
  return isUiScale(value) ? value : ACU_DEFAULT_UI_SCALE;
}

export function isUiStyle(value: unknown): value is AcuUiStyle {
  return typeof value === 'string' && ACU_UI_STYLE_OPTIONS.some(option => option.value === value);
}

export function normalizeUiStyle(value: unknown): AcuUiStyle {
  return isUiStyle(value) ? value : ACU_DEFAULT_UI_STYLE;
}

export function normalizeClaudeColorMode(value: unknown): AcuClaudeColorMode {
  return ACU_CLAUDE_COLOR_MODE_OPTIONS.some(option => option.value === value)
    ? value as AcuClaudeColorMode
    : ACU_DEFAULT_CLAUDE_COLOR_MODE;
}

function getScaleOption(value: AcuUiScale): AcuUiScaleOption {
  return ACU_UI_SCALE_OPTIONS.find(option => option.value === value) ?? ACU_UI_SCALE_OPTIONS[0];
}

function readInitialAppearanceState(): AppearanceState {
  const persisted = readSection<PersistedAppearance>(SECTION_KEY);
  return {
    uiScale: normalizeUiScale(persisted?.uiScale),
    uiStyle: normalizeUiStyle(persisted?.uiStyle),
    liquidGlass: persisted?.liquidGlass === true,
    showHelp: persisted?.showHelp === true,
    railCollapsed: persisted?.railCollapsed === true,
    claudeColorMode: normalizeClaudeColorMode(persisted?.claudeColorMode),
    claudeStyleSuggested: persisted?.claudeStyleSuggested === true,
    systemPrefersDark: false,
  };
}

function buildPersistedAppearance(state: AppearanceState): PersistedAppearance {
  return {
    uiScale: state.uiScale,
    uiStyle: state.uiStyle,
    liquidGlass: state.liquidGlass,
    showHelp: state.showHelp,
    railCollapsed: state.railCollapsed,
    claudeColorMode: state.claudeColorMode,
    claudeStyleSuggested: state.claudeStyleSuggested,
  };
}

export const useAppearanceStore = defineStore('acu-v2-appearance', {
  state: (): AppearanceState => readInitialAppearanceState(),
  getters: {
    uiScaleOption(state): AcuUiScaleOption {
      return getScaleOption(state.uiScale);
    },
    uiScaleLabel(state): string {
      return getScaleOption(state.uiScale).label;
    },
    uiScaleCssValue(state): string {
      return getScaleOption(state.uiScale).cssScale;
    },
    isClaudeStyle(state): boolean {
      return state.uiStyle === 'claude';
    },
    isMinimaxStyle(state): boolean {
      return state.uiStyle === 'minimax';
    },
    /** 自带配色的风格：外观里用颜色模式顶替主题网格。 */
    hasOwnPalette(state): boolean {
      return state.uiStyle !== 'default';
    },
  },
  actions: {
    setUiScale(value: AcuUiScale): void {
      if (!isUiScale(value)) return;
      if (this.uiScale === value) return;
      this.uiScale = value;
      this.persist();
    },
    setUiStyle(value: AcuUiStyle): void {
      if (!isUiStyle(value)) return;
      if (this.uiStyle === value) return;
      this.uiStyle = value;
      this.persist();
    },
    setShowHelp(enabled: boolean): void {
      this.showHelp = enabled;
      this.persist();
    },
    setLiquidGlass(enabled: boolean): void {
      if (this.liquidGlass === enabled) return;
      this.liquidGlass = enabled;
      this.persist();
    },
    setClaudeColorMode(value: AcuClaudeColorMode): void {
      if (normalizeClaudeColorMode(value) !== value) return;
      if (this.claudeColorMode === value) return;
      this.claudeColorMode = value;
      this.persist();
    },
    markClaudeStyleSuggested(): void {
      if (this.claudeStyleSuggested) return;
      this.claudeStyleSuggested = true;
      this.persist();
    },
    setSystemPrefersDark(value: boolean): void {
      this.systemPrefersDark = value === true;
    },
    toggleRailCollapsed(): void {
      this.railCollapsed = !this.railCollapsed;
      this.persist();
    },
    persist(): void {
      writeSection(SECTION_KEY, buildPersistedAppearance(this.$state));
    },
  },
});
