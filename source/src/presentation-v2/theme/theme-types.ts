
export type AcuV2BuiltinThemeId =
  | 'default-light'
  | 'default-dark'
  | 'creamy-minimal'
  | 'jirai-kei'
  | 'claude'
  | 'claude-night'
  | 'mist-blue'
  | 'midnight';

export type AcuV2CustomThemeId = `custom:${string}`;

export type AcuV2ThemeId = AcuV2BuiltinThemeId | AcuV2CustomThemeId;

export type AcuV2ColorScheme = 'light' | 'dark';

export interface AcuV2ThemeTokens {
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

export interface AcuV2Theme {
  id: AcuV2ThemeId;
  name: string;
  colorScheme: AcuV2ColorScheme;
  tokens: AcuV2ThemeTokens;
}

export const ACU_V2_CUSTOM_THEME_FILE_KIND = 'acu-v2-theme';
export const ACU_V2_CUSTOM_THEME_FILE_VERSION = 1;

export interface AcuV2CustomThemeFile {
  kind: typeof ACU_V2_CUSTOM_THEME_FILE_KIND;
  version: typeof ACU_V2_CUSTOM_THEME_FILE_VERSION;
  theme: {
    id?: AcuV2CustomThemeId;
    name: string;
    colorScheme: AcuV2ColorScheme;
    tokens: AcuV2ThemeTokens;
  };
}

export const TOKEN_VAR_MAP: Record<keyof AcuV2ThemeTokens, string> = {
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
