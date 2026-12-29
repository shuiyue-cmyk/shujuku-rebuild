export type FrontendUiScale = '100' | '110' | '125';
export type FrontendUiStyle = 'default' | 'claude' | 'minimax' | 'astra';
export type FrontendColorMode = 'light' | 'system' | 'dark';
export type FrontendColorScheme = 'light' | 'dark';

export type FrontendBuiltinThemeId =
  | 'default-light'
  | 'default-dark'
  | 'creamy-minimal'
  | 'jirai-kei'
  | 'claude'
  | 'claude-night'
  | 'mist-blue'
  | 'midnight';

export type FrontendCustomThemeId = `custom:${string}`;
export type FrontendThemeId = FrontendBuiltinThemeId | FrontendCustomThemeId;

export interface FrontendThemeTokens {
  bg0: string;
  bg1: string;
  bg2: string;
  sidebarBg: string;
  hoverOverlay: string;
  border: string;
  border2: string;
  text1: string;
  text2: string;
  text3: string;
  accent: string;
  accent2: string;
  onAccent: string;
  accentGlow: string;
  success: string;
  warning: string;
  danger: string;
  fontUi: string;
  fontMono: string;
  radiusLg: string;
  radiusMd: string;
  radiusSm: string;
  shadow: string;
}

export interface FrontendTheme {
  id: FrontendThemeId;
  name: string;
  colorScheme: FrontendColorScheme;
  tokens: FrontendThemeTokens;
}

export interface FrontendThemeFile {
  kind: 'acu-v2-theme';
  version: 1;
  theme: {
    id?: FrontendCustomThemeId;
    name: string;
    colorScheme: FrontendColorScheme;
    tokens: FrontendThemeTokens;
  };
}

export const FRONTEND_TOKEN_VAR_MAP: Record<keyof FrontendThemeTokens, string> = {
  bg0: '--acu-bg-0',
  bg1: '--acu-bg-1',
  bg2: '--acu-bg-2',
  sidebarBg: '--acu-sidebar-bg',
  hoverOverlay: '--acu-hover-overlay',
  border: '--acu-border',
  border2: '--acu-border-2',
  text1: '--acu-text-1',
  text2: '--acu-text-2',
  text3: '--acu-text-3',
  accent: '--acu-accent',
  accent2: '--acu-accent-2',
  onAccent: '--acu-on-accent',
  accentGlow: '--acu-accent-glow',
  success: '--acu-success',
  warning: '--acu-warning',
  danger: '--acu-danger',
  fontUi: '--acu-font-ui',
  fontMono: '--acu-font-mono',
  radiusLg: '--acu-radius-lg',
  radiusMd: '--acu-radius-md',
  radiusSm: '--acu-radius-sm',
  shadow: '--acu-shadow',
};

export const FRONTEND_SCALE_OPTIONS: readonly { value: FrontendUiScale; label: string; factor: string }[] = [
  { value: '100', label: '100%', factor: '1' },
  { value: '110', label: '110%', factor: '1.1' },
  { value: '125', label: '125%', factor: '1.25' },
] as const;

export const FRONTEND_STYLE_OPTIONS: readonly { value: FrontendUiStyle; label: string }[] = [
  { value: 'default', label: '默认' },
  { value: 'claude', label: 'Claude' },
  { value: 'minimax', label: 'Minimax' },
  { value: 'astra', label: 'Astra' },
] as const;

export const FRONTEND_COLOR_MODE_OPTIONS: readonly { value: FrontendColorMode; label: string }[] = [
  { value: 'light', label: '浅色' },
  { value: 'system', label: '跟随系统' },
  { value: 'dark', label: '深色' },
] as const;
