/**
 * Theme engine: built-in/custom themes, effective palette resolution, CSS
 * custom-property injection into the host document, UI scale tokens, and
 * host-surface skins for overlays rendered outside `#acu-app-v2`.
 */
import {
  THEME_FILE_KIND,
  THEME_FILE_VERSION,
  type BuiltinThemeId,
  type ColorMode,
  type ColorScheme,
  type CustomThemeId,
  type HostStyleSkin,
  type Theme,
  type ThemeFile,
  type ThemeId,
  type ThemeTokens,
  type UiScale,
  type UiStyle,
} from '@core/types/ui';
import { APP_ROOT_ID, HOST_SURFACE_CLASS } from '@core/constants';
import { logWarn } from '@core/utils/logger';
import { getHostDocument, getHostWindow } from './host-document';
import { readUiSection } from './ui-state';

export { THEME_FILE_KIND, THEME_FILE_VERSION, APP_ROOT_ID, HOST_SURFACE_CLASS };

export const THEME_STYLE_NODE_ID = 'acu-v2-theme';
export const APPEARANCE_STYLE_NODE_ID = 'acu-v2-appearance';
export const THEME_STYLE_ATTR = 'data-ub-theme';
export const DEFAULT_THEME_ID: BuiltinThemeId = 'default-dark';
export const MAX_CUSTOM_THEMES = 24;
export const MAX_THEME_NAME_LENGTH = 40;
export const MAX_TOKEN_VALUE_LENGTH = 240;

export const TOKEN_VAR_MAP: Record<keyof ThemeTokens, string> = {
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

const FONT_UI_DEFAULT = '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const FONT_MONO_DEFAULT = 'Consolas, Menlo, Monaco, "Courier New", monospace';

const THEME_DEFAULT_LIGHT: Theme = {
  id: 'default-light',
  name: '浅色',
  colorScheme: 'light',
  tokens: {
    bg0: '#F2F1ED',
    bg1: '#FFFFFF',
    bg2: '#EBE9E3',
    sidebarBg: '#EEEDE8',
    hoverOverlay: 'rgba(28, 27, 24, 0.06)',
    border: 'rgba(28, 27, 24, 0.08)',
    border2: 'rgba(28, 27, 24, 0.12)',
    text1: '#1C1B18',
    text2: '#4A4842',
    text3: '#75726A',
    accent: '#2F5FD0',
    accent2: '#264FB0',
    onAccent: '#FFFFFF',
    accentGlow: 'rgba(47, 95, 208, 0.20)',
    success: '#3F7A55',
    warning: '#8F6420',
    danger: '#B4483F',
    fontUi: FONT_UI_DEFAULT,
    fontMono: FONT_MONO_DEFAULT,
    radiusLg: '12px',
    radiusMd: '10px',
    radiusSm: '8px',
    shadow: '0 12px 32px rgba(28, 27, 24, 0.12)',
  },
};

const THEME_DEFAULT_DARK: Theme = {
  id: 'default-dark',
  name: '深色',
  colorScheme: 'dark',
  tokens: {
    bg0: '#15181C',
    bg1: '#1E2227',
    bg2: '#272C32',
    sidebarBg: '#121519',
    hoverOverlay: 'rgba(201, 209, 217, 0.07)',
    border: 'rgba(205, 217, 229, 0.07)',
    border2: 'rgba(205, 217, 229, 0.12)',
    text1: '#EEF1F4',
    text2: '#BAC2CB',
    text3: '#8A949F',
    accent: '#7FD6CA',
    accent2: '#69C7BC',
    onAccent: '#15181C',
    accentGlow: 'rgba(127, 214, 202, 0.24)',
    success: '#8DBA9A',
    warning: '#C9A35E',
    danger: '#D07A74',
    fontUi: FONT_UI_DEFAULT,
    fontMono: FONT_MONO_DEFAULT,
    radiusLg: '12px',
    radiusMd: '10px',
    radiusSm: '8px',
    shadow: '0 18px 48px rgba(0, 0, 0, 0.45)',
  },
};

const THEME_CREAMY_MINIMAL: Theme = {
  id: 'creamy-minimal',
  name: '奶油风',
  colorScheme: 'light',
  tokens: {
    bg0: '#F2E8DA',
    bg1: '#FFFBF5',
    bg2: '#EBDFCF',
    sidebarBg: '#F0E5D5',
    hoverOverlay: 'rgba(116, 91, 62, 0.08)',
    border: 'rgba(116, 91, 62, 0.10)',
    border2: 'rgba(116, 91, 62, 0.16)',
    text1: '#463B2F',
    text2: '#6B5844',
    text3: '#8E7860',
    accent: '#5A7A44',
    accent2: '#4D6A3A',
    onAccent: '#FFFBF5',
    accentGlow: 'rgba(90, 122, 68, 0.22)',
    success: '#6E8F57',
    warning: '#A2773F',
    danger: '#A75A55',
    fontUi: FONT_UI_DEFAULT,
    fontMono: FONT_MONO_DEFAULT,
    radiusLg: '18px',
    radiusMd: '16px',
    radiusSm: '12px',
    shadow: '0 8px 24px rgba(92, 70, 44, 0.10)',
  },
};

const THEME_JIRAI_KEI: Theme = {
  id: 'jirai-kei',
  name: '地雷色',
  colorScheme: 'dark',
  tokens: {
    bg0: '#2B2B2B',
    bg1: '#1F1F1F',
    bg2: 'rgba(255, 196, 212, 0.08)',
    sidebarBg: '#1F1F1F',
    hoverOverlay: 'rgba(255, 196, 212, 0.12)',
    border: 'transparent',
    border2: 'transparent',
    text1: '#FFFFFF',
    text2: 'rgba(255, 255, 255, 0.70)',
    text3: 'rgba(255, 255, 255, 0.50)',
    accent: '#FFC4D4',
    accent2: '#FFD9E4',
    onAccent: '#2B2B2B',
    accentGlow: 'rgba(255, 196, 212, 0.25)',
    success: '#E5A0B5',
    warning: '#FFB38B',
    danger: '#D96C6C',
    fontUi: FONT_UI_DEFAULT,
    fontMono: FONT_MONO_DEFAULT,
    radiusLg: '18px',
    radiusMd: '16px',
    radiusSm: '12px',
    shadow: '0 8px 24px rgba(0, 0, 0, 0.45)',
  },
};

const THEME_CLAUDE: Theme = {
  id: 'claude',
  name: 'Claude',
  colorScheme: 'light',
  tokens: {
    bg0: '#F0EEE6',
    bg1: '#FAF9F5',
    bg2: '#E8E5DA',
    sidebarBg: '#EBE8DE',
    hoverOverlay: 'rgba(31, 30, 29, 0.06)',
    border: 'rgba(31, 30, 29, 0.09)',
    border2: 'rgba(31, 30, 29, 0.15)',
    text1: '#1F1E1D',
    text2: '#3D3D3A',
    text3: '#73726C',
    accent: '#BA5A36',
    accent2: '#A64E2D',
    onAccent: '#FFFFFF',
    accentGlow: 'rgba(217, 119, 87, 0.22)',
    success: '#5C7F4E',
    warning: '#A06A1E',
    danger: '#B5453A',
    fontUi: 'ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    fontMono: FONT_MONO_DEFAULT,
    radiusLg: '14px',
    radiusMd: '10px',
    radiusSm: '8px',
    shadow: '0 10px 30px rgba(31, 30, 29, 0.10)',
  },
};

const THEME_CLAUDE_NIGHT: Theme = {
  id: 'claude-night',
  name: 'Claude 夜',
  colorScheme: 'dark',
  tokens: {
    bg0: '#1F1E1D',
    bg1: '#2A2927',
    bg2: '#34332F',
    sidebarBg: '#1A1918',
    hoverOverlay: 'rgba(250, 249, 245, 0.06)',
    border: 'rgba(250, 249, 245, 0.07)',
    border2: 'rgba(250, 249, 245, 0.12)',
    text1: '#FAF9F5',
    text2: '#C2C0B6',
    text3: '#97958C',
    accent: '#D97757',
    accent2: '#E28B6E',
    onAccent: '#1F1E1D',
    accentGlow: 'rgba(217, 119, 87, 0.26)',
    success: '#8FB27F',
    warning: '#D4A35A',
    danger: '#E07B6E',
    fontUi: 'ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    fontMono: FONT_MONO_DEFAULT,
    radiusLg: '14px',
    radiusMd: '10px',
    radiusSm: '8px',
    shadow: '0 18px 48px rgba(0, 0, 0, 0.50)',
  },
};

const THEME_MIST_BLUE: Theme = {
  id: 'mist-blue',
  name: '雾蓝',
  colorScheme: 'light',
  tokens: {
    bg0: '#E9EEF3',
    bg1: '#F8FAFC',
    bg2: '#DFE6ED',
    sidebarBg: '#E3E9EF',
    hoverOverlay: 'rgba(27, 36, 48, 0.06)',
    border: 'rgba(27, 36, 48, 0.08)',
    border2: 'rgba(27, 36, 48, 0.12)',
    text1: '#1B2430',
    text2: '#43505F',
    text3: '#647183',
    accent: '#3B6FB6',
    accent2: '#315E9C',
    onAccent: '#FFFFFF',
    accentGlow: 'rgba(59, 111, 182, 0.22)',
    success: '#3E7D63',
    warning: '#9A6B22',
    danger: '#B04A4A',
    fontUi: FONT_UI_DEFAULT,
    fontMono: FONT_MONO_DEFAULT,
    radiusLg: '14px',
    radiusMd: '12px',
    radiusSm: '10px',
    shadow: '0 12px 32px rgba(27, 36, 48, 0.12)',
  },
};

const THEME_MIDNIGHT: Theme = {
  id: 'midnight',
  name: '午夜紫',
  colorScheme: 'dark',
  tokens: {
    bg0: '#0F1020',
    bg1: '#191A2E',
    bg2: '#23243B',
    sidebarBg: '#0C0D1A',
    hoverOverlay: 'rgba(169, 155, 255, 0.08)',
    border: 'rgba(169, 155, 255, 0.09)',
    border2: 'rgba(169, 155, 255, 0.16)',
    text1: '#ECEBFA',
    text2: '#B9B8D6',
    text3: '#8786A8',
    accent: '#A99BFF',
    accent2: '#BDB2FF',
    onAccent: '#14132A',
    accentGlow: 'rgba(169, 155, 255, 0.28)',
    success: '#7FC8A9',
    warning: '#E0B36A',
    danger: '#F07E8C',
    fontUi: FONT_UI_DEFAULT,
    fontMono: FONT_MONO_DEFAULT,
    radiusLg: '16px',
    radiusMd: '12px',
    radiusSm: '10px',
    shadow: '0 18px 48px rgba(0, 0, 0, 0.55)',
  },
};

export const BUILTIN_THEMES: readonly Theme[] = [
  THEME_DEFAULT_LIGHT,
  THEME_DEFAULT_DARK,
  THEME_CREAMY_MINIMAL,
  THEME_JIRAI_KEI,
  THEME_CLAUDE,
  THEME_CLAUDE_NIGHT,
  THEME_MIST_BLUE,
  THEME_MIDNIGHT,
];

export const LEGACY_THEME_ALIASES: Readonly<Record<string, BuiltinThemeId>> = {
  'strawberry-dragon': 'creamy-minimal',
};

const FRIENDLY_THEME_ALIASES: Readonly<Record<string, BuiltinThemeId>> = {
  dark: 'default-dark',
  light: 'default-light',
  'ink-dark': 'default-dark',
  parchment: 'creamy-minimal',
  midnight: 'midnight',
  rose: 'jirai-kei',
};

// ── Style palettes ──────────────────────────────────────────────────────────

const CLAUDE_FONT_UI = 'ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
const CLAUDE_FONT_MONO = '"SF Mono", ui-monospace, Menlo, Consolas, "Liberation Mono", monospace';

const CLAUDE_STYLE_THEME_LIGHT: Theme = Object.freeze({
  id: 'claude',
  name: 'Claude 风格（浅色）',
  colorScheme: 'light',
  tokens: Object.freeze({
    bg0: '#fcfcfb',
    bg1: '#ffffff',
    bg2: '#f5f5f3',
    sidebarBg: '#f5f5f3',
    hoverOverlay: 'rgba(20, 20, 20, 0.05)',
    border: 'rgba(20, 20, 20, 0.10)',
    border2: 'rgba(20, 20, 20, 0.20)',
    text1: '#151515',
    text2: '#525252',
    text3: '#767676',
    accent: '#d97757',
    accent2: '#cc5a36',
    onAccent: '#ffffff',
    accentGlow: 'rgba(217, 119, 87, 0.25)',
    success: '#2f8a57',
    warning: '#b26b12',
    danger: '#dc2626',
    fontUi: CLAUDE_FONT_UI,
    fontMono: CLAUDE_FONT_MONO,
    radiusLg: '16px',
    radiusMd: '10px',
    radiusSm: '8px',
    shadow: '0 0 0 1px rgba(20, 20, 20, 0.10), 0 8px 24px rgba(0, 0, 0, 0.12), 0 2px 6px rgba(0, 0, 0, 0.08)',
  }),
} as Theme);

const CLAUDE_STYLE_THEME_DARK: Theme = Object.freeze({
  id: 'claude-night',
  name: 'Claude 风格（深色）',
  colorScheme: 'dark',
  tokens: Object.freeze({
    bg0: '#151515',
    bg1: '#1a1a19',
    bg2: '#20201e',
    sidebarBg: '#0b0b0a',
    hoverOverlay: 'rgba(255, 255, 255, 0.05)',
    border: 'rgba(255, 255, 255, 0.09)',
    border2: 'rgba(255, 255, 255, 0.18)',
    text1: '#f5f5f5',
    text2: '#a3a3a3',
    text3: '#8a8a87',
    accent: '#d97757',
    accent2: '#e08264',
    onAccent: '#ffffff',
    accentGlow: 'rgba(217, 119, 87, 0.35)',
    success: '#5fb37f',
    warning: '#e0a54b',
    danger: '#f87171',
    fontUi: CLAUDE_FONT_UI,
    fontMono: CLAUDE_FONT_MONO,
    radiusLg: '16px',
    radiusMd: '10px',
    radiusSm: '8px',
    shadow: 'inset 0 0 0 1px rgba(255, 255, 255, 0.10), 0 8px 28px rgba(0, 0, 0, 0.65), 0 2px 8px rgba(0, 0, 0, 0.45)',
  }),
} as Theme);

const MINIMAX_FONT_UI = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
const MINIMAX_FONT_MONO = '"SF Mono", ui-monospace, Menlo, Consolas, "Liberation Mono", monospace';

const MINIMAX_STYLE_THEME_LIGHT: Theme = Object.freeze({
  id: 'custom:minimax-light',
  name: 'Minimax 风格（浅色）',
  colorScheme: 'light',
  tokens: Object.freeze({
    bg0: '#F2F4F7',
    bg1: '#FFFFFF',
    bg2: '#E6E9EF',
    sidebarBg: '#EBEEF3',
    hoverOverlay: 'rgba(17, 24, 39, 0.05)',
    border: 'rgba(17, 24, 39, 0.09)',
    border2: 'rgba(17, 24, 39, 0.16)',
    text1: '#111827',
    text2: '#3B4557',
    text3: '#5C6779',
    accent: '#4C5BDC',
    accent2: '#3F4CC4',
    onAccent: '#FFFFFF',
    accentGlow: 'rgba(76, 91, 220, 0.22)',
    success: '#2E7D5B',
    warning: '#9A6700',
    danger: '#C0362C',
    fontUi: MINIMAX_FONT_UI,
    fontMono: MINIMAX_FONT_MONO,
    radiusLg: '10px',
    radiusMd: '8px',
    radiusSm: '6px',
    shadow: '0 16px 40px rgba(17, 24, 39, 0.16)',
  }),
} as Theme);

const MINIMAX_STYLE_THEME_DARK: Theme = Object.freeze({
  id: 'custom:minimax-dark',
  name: 'Minimax 风格（深色）',
  colorScheme: 'dark',
  tokens: Object.freeze({
    bg0: '#0F1115',
    bg1: '#161920',
    bg2: '#1F232B',
    sidebarBg: '#0B0D11',
    hoverOverlay: 'rgba(255, 255, 255, 0.05)',
    border: 'rgba(255, 255, 255, 0.08)',
    border2: 'rgba(255, 255, 255, 0.14)',
    text1: '#E9ECF2',
    text2: '#AAB2C0',
    text3: '#848E9E',
    accent: '#8C9EFF',
    accent2: '#A6B3FF',
    onAccent: '#0F1115',
    accentGlow: 'rgba(140, 158, 255, 0.28)',
    success: '#5CBF8E',
    warning: '#E0A84C',
    danger: '#F0736A',
    fontUi: MINIMAX_FONT_UI,
    fontMono: MINIMAX_FONT_MONO,
    radiusLg: '10px',
    radiusMd: '8px',
    radiusSm: '6px',
    shadow: '0 18px 48px rgba(0, 0, 0, 0.55)',
  }),
} as Theme);

const ASTRA_BASE = {
  fontUi: 'system-ui, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
  fontMono: 'ui-monospace, "Cascadia Mono", Menlo, Consolas, monospace',
  radiusLg: '18px',
  radiusMd: '12px',
  radiusSm: '9px',
};

const ASTRA_STYLE_THEME_LIGHT: Theme = Object.freeze({
  id: 'custom:astra-light',
  name: 'Astra 风格（浅色）',
  colorScheme: 'light',
  tokens: Object.freeze({
    ...ASTRA_BASE,
    bg0: '#EFF5F2',
    bg1: '#FFFEFA',
    bg2: '#DFECE7',
    sidebarBg: '#10373D',
    hoverOverlay: 'rgba(0, 91, 87, 0.07)',
    border: 'rgba(14, 77, 76, 0.13)',
    border2: 'rgba(14, 77, 76, 0.26)',
    text1: '#112F34',
    text2: '#365557',
    text3: '#526B6B',
    accent: '#006963',
    accent2: '#00534F',
    onAccent: '#FFFFFF',
    accentGlow: 'rgba(0, 105, 99, 0.18)',
    success: '#286C43',
    warning: '#8E580B',
    danger: '#AD3642',
    shadow: '0 16px 52px rgba(9, 55, 56, 0.19), 0 2px 8px rgba(9, 55, 56, 0.08)',
  }),
} as Theme);

const ASTRA_STYLE_THEME_DARK: Theme = Object.freeze({
  id: 'custom:astra-dark',
  name: 'Astra 风格（深色）',
  colorScheme: 'dark',
  tokens: Object.freeze({
    ...ASTRA_BASE,
    bg0: '#091B25',
    bg1: '#102B35',
    bg2: '#193944',
    sidebarBg: '#071820',
    hoverOverlay: 'rgba(158, 237, 220, 0.08)',
    border: 'rgba(163, 224, 214, 0.14)',
    border2: 'rgba(163, 224, 214, 0.27)',
    text1: '#EFF9F5',
    text2: '#C2DAD8',
    text3: '#99B8BB',
    accent: '#76E2CF',
    accent2: '#A4F2DF',
    onAccent: '#062C31',
    accentGlow: 'rgba(118, 226, 207, 0.20)',
    success: '#98DFA5',
    warning: '#F6C373',
    danger: '#FF98A0',
    shadow: '0 20px 56px rgba(0, 8, 16, 0.5), 0 0 0 1px rgba(163, 224, 214, 0.12)',
  }),
} as Theme);

type PaletteStyle = Exclude<UiStyle, 'default'>;

export const STYLE_THEMES: Record<PaletteStyle, Record<ColorScheme, Theme>> = {
  claude: { light: CLAUDE_STYLE_THEME_LIGHT, dark: CLAUDE_STYLE_THEME_DARK },
  minimax: { light: MINIMAX_STYLE_THEME_LIGHT, dark: MINIMAX_STYLE_THEME_DARK },
  astra: { light: ASTRA_STYLE_THEME_LIGHT, dark: ASTRA_STYLE_THEME_DARK },
};

// ── Theme validation & resolution ───────────────────────────────────────────

export function isCustomThemeId(id: unknown): id is CustomThemeId {
  return typeof id === 'string' && /^custom:[a-z0-9][a-z0-9_-]{2,48}$/i.test(id);
}

function isBuiltinThemeId(id: unknown): id is BuiltinThemeId {
  return typeof id === 'string' && BUILTIN_THEMES.some(theme => theme.id === id);
}

function isColorScheme(value: unknown): value is ColorScheme {
  return value === 'light' || value === 'dark';
}

function sanitizeThemeName(value: unknown): string {
  const name = String(value || '').trim().replace(/\s+/g, ' ').slice(0, MAX_THEME_NAME_LENGTH);
  return name || '自定义主题';
}

function sanitizeSlug(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  return slug || 'theme';
}

function isSafeTokenValue(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TOKEN_VALUE_LENGTH) return false;
  if (/[;{}<>!]/.test(trimmed)) return false;
  if (trimmed.includes('/*') || trimmed.includes('*/')) return false;
  if (trimmed.includes('\\')) return false;
  if (/(?:^|[^a-z-])(?:-[a-z]+-)?(?:url|image-set|image|src|cross-fade|element|paint)\s*\(/i.test(trimmed)) return false;
  if (/[a-z][a-z0-9+.-]*:\/\/|["']\s*\/\//i.test(trimmed)) return false;
  return true;
}

function sanitizeThemeTokens(value: unknown): ThemeTokens | null {
  if (!value || typeof value !== 'object') return null;
  const source = value as Record<string, unknown>;
  const result: Partial<ThemeTokens> = {};
  const keys = Object.keys(TOKEN_VAR_MAP) as Array<keyof ThemeTokens>;
  for (const key of keys) {
    if (!isSafeTokenValue(source[key])) return null;
    result[key] = (source[key] as string).trim();
  }
  return result as ThemeTokens;
}

function makeUniqueCustomThemeId(name: string, existing: readonly Theme[]): CustomThemeId {
  const base = `custom:${sanitizeSlug(name)}`;
  let candidate = base as CustomThemeId;
  let index = 2;
  while (existing.some(theme => theme.id === candidate)) {
    candidate = `${base}-${index}` as CustomThemeId;
    index += 1;
  }
  return candidate;
}

export function findBuiltinThemeByName(name: string): Theme | undefined {
  const normalized = sanitizeThemeName(name);
  return BUILTIN_THEMES.find(theme => sanitizeThemeName(theme.name) === normalized);
}

export function normalizeThemeSource(source: unknown, existing: readonly Theme[]): Theme {
  const record = source && typeof source === 'object' ? source as Record<string, unknown> : null;
  const wrappedFile = record && record.kind === THEME_FILE_KIND
    ? record as { version?: unknown; theme?: unknown }
    : null;
  if (wrappedFile) {
    if (wrappedFile.version !== THEME_FILE_VERSION) {
      throw new Error('主题文件版本不受支持。');
    }
  }
  const payload = wrappedFile ? wrappedFile.theme : source;
  if (!payload || typeof payload !== 'object') {
    throw new Error('主题文件格式不正确。');
  }
  const theme = payload as Record<string, unknown>;
  const name = sanitizeThemeName(theme.name);
  const colorScheme = theme.colorScheme;
  const tokens = sanitizeThemeTokens(theme.tokens);
  if (!isColorScheme(colorScheme) || !tokens) {
    throw new Error('主题文件缺少 v2 主题所需的颜色模式或 token。');
  }
  const id = isCustomThemeId(theme.id)
    ? theme.id
    : makeUniqueCustomThemeId(name, existing);
  return { id, name, colorScheme, tokens };
}

export function sanitizePersistedThemes(value: unknown): {
  customThemes: Theme[];
  builtinOverridesByCustomId: Record<string, BuiltinThemeId>;
} {
  if (!Array.isArray(value)) return { customThemes: [], builtinOverridesByCustomId: {} };
  const customThemes: Theme[] = [];
  const builtinOverridesByCustomId: Record<string, BuiltinThemeId> = {};
  for (const item of value) {
    if (customThemes.length >= MAX_CUSTOM_THEMES) break;
    try {
      const normalized = normalizeThemeSource(item, customThemes);
      if (!isCustomThemeId((item as { id?: unknown })?.id)) continue;
      const builtinOverride = findBuiltinThemeByName(normalized.name);
      if (builtinOverride) {
        builtinOverridesByCustomId[normalized.id] = builtinOverride.id as BuiltinThemeId;
        continue;
      }
      const index = customThemes.findIndex(theme => theme.id === normalized.id);
      if (index >= 0) customThemes[index] = normalized;
      else customThemes.push(normalized);
    } catch {
      // Skip corrupted persisted themes, keep the rest.
    }
  }
  return { customThemes, builtinOverridesByCustomId };
}

export function resolveThemeById(id: ThemeId, custom: readonly Theme[]): Theme | undefined {
  const direct = BUILTIN_THEMES.find(theme => theme.id === id) ?? custom.find(theme => theme.id === id);
  if (direct) return direct;
  const alias = LEGACY_THEME_ALIASES[String(id)] ?? FRIENDLY_THEME_ALIASES[String(id)];
  return alias ? BUILTIN_THEMES.find(theme => theme.id === alias) : undefined;
}

export interface EffectiveThemeInput {
  uiStyle: UiStyle;
  colorMode: ColorMode;
  systemPrefersDark: boolean;
}

export function resolveEffectiveTheme(active: Theme, input: EffectiveThemeInput): Theme {
  if (input.uiStyle === 'default') return active;
  const dark = input.colorMode === 'dark'
    || (input.colorMode === 'system' && input.systemPrefersDark);
  return STYLE_THEMES[input.uiStyle][dark ? 'dark' : 'light'];
}

/** Object-identity match: only embedded style palettes trigger host-surface skins. */
export function hostStyleSkinFor(theme: Theme): HostStyleSkin | null {
  for (const style of Object.keys(STYLE_THEMES) as PaletteStyle[]) {
    if (theme === STYLE_THEMES[style][theme.colorScheme]) {
      return { style, colorScheme: theme.colorScheme };
    }
  }
  return null;
}

const DARK_QUERY = '(prefers-color-scheme: dark)';

export function systemPrefersDark(win: Window): boolean {
  try {
    return typeof win.matchMedia === 'function' && win.matchMedia(DARK_QUERY).matches === true;
  } catch {
    return false;
  }
}

export function watchSystemColorScheme(win: Window, onChange: (dark: boolean) => void): () => void {
  let query: MediaQueryList | null = null;
  try {
    query = typeof win.matchMedia === 'function' ? win.matchMedia(DARK_QUERY) : null;
  } catch {
    query = null;
  }
  if (!query || typeof query.addEventListener !== 'function') return () => {};
  const listener = (event: MediaQueryListEvent) => onChange(event.matches === true);
  query.addEventListener('change', listener);
  return () => query?.removeEventListener('change', listener);
}

function normalizeUiStyle(value: unknown): UiStyle {
  return value === 'claude' || value === 'minimax' || value === 'astra' ? value : 'default';
}

function normalizeColorMode(value: unknown): ColorMode {
  return value === 'light' || value === 'dark' ? value : 'system';
}

interface PersistedThemeSection {
  activeId?: unknown;
  customThemes?: unknown;
}

export function readPersistedActiveTheme(): Theme {
  const persisted = readUiSection<PersistedThemeSection>('theme');
  const { customThemes, builtinOverridesByCustomId } = sanitizePersistedThemes(persisted?.customThemes);
  const rawId = persisted?.activeId;
  const resolvedId = typeof rawId === 'string' && builtinOverridesByCustomId[rawId]
    ? builtinOverridesByCustomId[rawId]
    : rawId;
  const direct = resolveThemeById(resolvedId as ThemeId, customThemes);
  return direct ?? BUILTIN_THEMES.find(theme => theme.id === DEFAULT_THEME_ID)!;
}

export function readPersistedEffectiveTheme(win: Window = getHostWindow()): Theme {
  const appearance = readUiSection<{ uiStyle?: unknown; claudeColorMode?: unknown }>('appearance');
  return resolveEffectiveTheme(readPersistedActiveTheme(), {
    uiStyle: normalizeUiStyle(appearance?.uiStyle),
    colorMode: normalizeColorMode(appearance?.claudeColorMode),
    systemPrefersDark: systemPrefersDark(win),
  });
}

// ── Import / export helpers ─────────────────────────────────────────────────

export function parseThemeFileText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('主题文件不是有效 JSON。');
  }
}

export function buildThemeFile(theme: Theme): ThemeFile {
  const isCustom = isCustomThemeId(theme.id);
  return {
    kind: THEME_FILE_KIND,
    version: THEME_FILE_VERSION,
    theme: {
      ...(isCustom ? { id: theme.id as CustomThemeId } : {}),
      name: theme.name,
      colorScheme: theme.colorScheme,
      tokens: { ...theme.tokens },
    },
  };
}

// ── Theme CSS injection ─────────────────────────────────────────────────────

function buildThemeCss(theme: Theme): string {
  const lines: string[] = [];
  const keys = Object.keys(TOKEN_VAR_MAP) as Array<keyof ThemeTokens>;
  for (const key of keys) {
    lines.push(`  ${TOKEN_VAR_MAP[key]}: ${theme.tokens[key]};`);
  }
  return `#${APP_ROOT_ID},
.${HOST_SURFACE_CLASS} {
${lines.join('\n')}
}

.${HOST_SURFACE_CLASS} {
  color-scheme: ${theme.colorScheme};
}

#${APP_ROOT_ID} {
  scrollbar-color: color-mix(in srgb, var(--acu-text-3) 55%, transparent) transparent;
  scrollbar-width: thin;
}

#${APP_ROOT_ID} ::-webkit-scrollbar {
  width: 10px;
  height: 10px;
}

#${APP_ROOT_ID} ::-webkit-scrollbar-track {
  background: transparent;
}

#${APP_ROOT_ID} ::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--acu-text-3) 42%, transparent);
  background-clip: content-box;
  border: 2px solid transparent;
  border-radius: 999px;
}

#${APP_ROOT_ID} ::-webkit-scrollbar-thumb:hover {
  background: color-mix(in srgb, var(--acu-accent) 62%, var(--acu-text-3));
  background-clip: content-box;
}

#${APP_ROOT_ID} ::-webkit-scrollbar-corner {
  background: transparent;
}

#${APP_ROOT_ID} :is(.acu-input, .acu-textarea)::placeholder {
  color: var(--acu-text-3) !important;
  -webkit-text-fill-color: var(--acu-text-3) !important;
  opacity: 1 !important;
}

/* Keep Font Awesome icons tied to v2 component colors despite host CSS injection. */
#${APP_ROOT_ID} :is(.fa, .fas, .far, .fab, .fa-solid, .fa-regular, .fa-brands, [class^="fa-"], [class*=" fa-"]) {
  color: var(--acu-icon-color, currentColor) !important;
}
`;
}

export function applyTheme(theme: Theme): void {
  const doc = getHostDocument();
  let style = doc.getElementById(THEME_STYLE_NODE_ID) as HTMLStyleElement | null;
  if (!style) {
    style = doc.createElement('style');
    style.id = THEME_STYLE_NODE_ID;
    // Attribute kept alongside the canonical id for selectors/tools expecting data-ub-theme.
    style.setAttribute(THEME_STYLE_ATTR, '');
    doc.head.appendChild(style);
  }
  style.textContent = buildThemeCss(theme);

  const root = doc.getElementById(APP_ROOT_ID);
  if (root) {
    root.style.colorScheme = theme.colorScheme;
  }
}

// ── Appearance scale injection ──────────────────────────────────────────────

export interface UiScaleOption {
  value: UiScale;
  cssScale: '1' | '1.1' | '1.25';
}

export const UI_SCALE_OPTIONS: Readonly<Record<UiScale, UiScaleOption>> = {
  '100': { value: '100', cssScale: '1' },
  '110': { value: '110', cssScale: '1.1' },
  '125': { value: '125', cssScale: '1.25' },
};

export function uiScaleOptionFor(value: UiScale): UiScaleOption {
  return UI_SCALE_OPTIONS[value] ?? UI_SCALE_OPTIONS['100'];
}

function scaledPx(base: number, scale: number): string {
  return `${Math.round(base * scale * 100) / 100}px`;
}

function buildAppearanceCss(option: UiScaleOption): string {
  const scale = Number(option.cssScale);
  const px = (base: number) => scaledPx(base, scale);
  return `#${APP_ROOT_ID} {
  --acu-ui-scale: ${option.cssScale};

  --acu-font-size-micro: ${px(10)};
  --acu-font-size-caption: ${px(11)};
  --acu-font-size-body: ${px(12)};
  --acu-font-size-body-lg: ${px(13)};
  --acu-font-size-section-title: ${px(12)};
  --acu-font-size-list-title: ${px(13)};
  --acu-font-size-panel-title: ${px(15)};
  --acu-font-size-page-title: ${px(22)};
  --acu-font-size-page-title-compact: ${px(18)};

  --acu-line-height-caption: 1.5;
  --acu-line-height-body: 1.45;
  --acu-line-height-readable: 1.55;

  --acu-space-025: ${px(1)};
  --acu-space-050: ${px(2)};
  --acu-space-075: ${px(3)};
  --acu-space-1: ${px(4)};
  --acu-space-125: ${px(5)};
  --acu-space-150: ${px(6)};
  --acu-space-175: ${px(7)};
  --acu-space-2: ${px(8)};
  --acu-space-225: ${px(9)};
  --acu-space-250: ${px(10)};
  --acu-space-3: ${px(12)};
  --acu-space-350: ${px(14)};
  --acu-space-4: ${px(16)};
  --acu-space-450: ${px(18)};
  --acu-space-5: ${px(20)};
  --acu-space-6: ${px(24)};
  --acu-space-7: ${px(28)};
  --acu-space-8: ${px(32)};
  --acu-space-850: ${px(34)};
  --acu-space-9: ${px(36)};
  --acu-space-10: ${px(40)};
  --acu-space-12: ${px(48)};
  --acu-space-1250: ${px(50)};

  --acu-control-height-sm: ${px(26)};
  --acu-control-height-md: ${px(32)};
  --acu-control-padding-y-sm: ${px(3)};
  --acu-control-padding-x-sm: ${px(7)};
  --acu-control-padding-y-md: ${px(6)};
  --acu-control-padding-x-md: ${px(9)};
  --acu-button-height-sm: ${px(28)};
  --acu-button-height-md: ${px(32)};
  --acu-icon-button-size-sm: ${px(22)};
  --acu-icon-button-size-md: ${px(32)};
  --acu-icon-inline-sm: ${px(10)};
  --acu-icon-inline-md: ${px(13)};
  --acu-checkbox-size: ${px(16)};
  --acu-checkbox-icon-size: ${px(12)};
  --acu-segment-height-sm: ${px(24)};
  --acu-segment-height-md: ${px(30)};
  --acu-toggle-width: ${px(36)};
  --acu-toggle-height: ${px(20)};
  --acu-toggle-radius: ${px(10)};
  --acu-toggle-thumb-size: ${px(16)};
  --acu-toggle-thumb-shift: ${px(16)};

  --acu-page-padding: ${px(20)};
  --acu-page-padding-compact: ${px(14)};
  --acu-page-gap: ${px(14)};
  --acu-panel-padding: ${px(16)};
  --acu-panel-gap: ${px(12)};
  --acu-panel-grid-gap: ${px(16)};
  --acu-sidebar-width: ${px(220)};
  --acu-shell-header-height: ${px(50)};
  --acu-shell-header-height-compact: ${px(48)};
  --acu-shell-header-action-size: ${px(30)};
  --acu-mobile-nav-width: ${px(360)};
  --acu-mobile-nav-edge-gap: ${px(24)};

  --acu-menu-offset: ${px(6)};
  --acu-menu-padding: ${px(4)};
  --acu-menu-min-width: ${px(240)};
  --acu-menu-width: ${px(300)};
  --acu-menu-max-height: ${px(240)};
  --acu-menu-section-gap: ${px(8)};
  --acu-menu-option-padding-y: ${px(7)};
  --acu-menu-option-padding-x: ${px(10)};
  --acu-menu-swatch-size: ${px(18)};
  --acu-menu-action-size: ${px(24)};

  --acu-dialog-edge-gap: ${px(18)};
  --acu-dialog-edge-gap-compact: ${px(12)};
  --acu-dialog-width: ${px(440)};
  --acu-dialog-max-height: ${px(560)};
  --acu-dialog-choice-min-width: ${px(128)};
  --acu-drawer-width: ${px(480)};
  --acu-toast-top: ${px(62)};
  --acu-toast-top-compact: ${px(58)};
  --acu-toast-width: ${px(360)};
  --acu-toast-edge-gap: ${px(18)};
  --acu-toast-edge-gap-compact: ${px(12)};
}
`;
}

export function applyAppearance(option: UiScaleOption | UiScale): void {
  const normalized = typeof option === 'string' ? uiScaleOptionFor(option) : option;
  const doc = getHostDocument();
  let style = doc.getElementById(APPEARANCE_STYLE_NODE_ID) as HTMLStyleElement | null;
  if (!style) {
    style = doc.createElement('style');
    style.id = APPEARANCE_STYLE_NODE_ID;
    doc.head.appendChild(style);
  }
  // Any appearance field change calls this; skip identical CSS to avoid
  // rewriting the sheet mid-frame (WebKit drops sidebar transitions).
  const css = buildAppearanceCss(normalized);
  if (style.textContent !== css) style.textContent = css;

  const root = doc.getElementById(APP_ROOT_ID);
  if (root) {
    if (root.style.getPropertyValue('--acu-ui-scale') !== normalized.cssScale) {
      root.style.setProperty('--acu-ui-scale', normalized.cssScale);
    }
    if (root.getAttribute('data-acu-ui-scale') !== normalized.value) {
      root.setAttribute('data-acu-ui-scale', normalized.value);
    }
  }
}

// ── Host-surface skins ──────────────────────────────────────────────────────

export const HOST_SKIN_NODE_IDS = {
  claude: 'acu-v2-host-claude-skin',
  minimax: 'acu-v2-host-minimax-skin',
  astra: 'acu-v2-host-astra-skin',
} as const;

function setHostSkinCss(id: string, css: string): void {
  const doc = getHostDocument();
  let style = doc.getElementById(id);
  if (!style) {
    if (!css) return;
    style = doc.createElement('style');
    style.id = id;
    (doc.head || doc.body).appendChild(style);
  }
  if (style.textContent !== css) style.textContent = css;
}

const SKIN_SURFACE = `.${HOST_SURFACE_CLASS}`;
const SKIN_DIALOG = `:is(${SKIN_SURFACE}.acu-hd-dialog, ${SKIN_SURFACE} .acu-hd-dialog)`;
const SKIN_TOAST = `#toast-container > .acu-toast.toast${SKIN_SURFACE}`;

function buildClaudeSkinCss(colorScheme: ColorScheme): string {
  const S = SKIN_SURFACE;
  const DIALOG = SKIN_DIALOG;
  const TOAST = SKIN_TOAST;
  const dark = colorScheme === 'dark';
  const scrim = dark ? 'rgba(0, 0, 0, 0.55)' : 'rgba(0, 0, 0, 0.30)';
  const ring = dark ? 'inset 0 0 0 1px rgba(255, 255, 255, 0.09)' : 'inset 0 0 0 1px rgba(20, 20, 20, 0.10)';
  const fillSecondary = dark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(0, 0, 0, 0.06)';
  const fillSecondaryHover = dark ? 'rgba(255, 255, 255, 0.15)' : 'rgba(0, 0, 0, 0.10)';
  const clayInk = dark ? '#e08264' : '#c4532f';
  const claySoft = dark ? 'rgba(217, 119, 87, 0.15)' : '#fbf3ef';
  const focus = `inset 0 0 0 1px var(--acu-bg-0), 0 0 0 1.5px var(--acu-accent), 0 0 6px 1px rgba(217, 119, 87, ${dark ? '0.35' : '0.25'})`;
  return `/* UnbirthDB：Claude 风格下的面板外弹窗 */
:is(${S}.acu-hd-layer, ${S}.acu-hd-scrim) {
  background: ${scrim};
  -webkit-backdrop-filter: blur(2px);
  backdrop-filter: blur(2px);
}

${DIALOG},
${S} .acu-hd-busy {
  border: 0;
  border-radius: 16px;
  background: var(--acu-bg-1);
  box-shadow: var(--acu-shadow);
  animation-duration: 200ms;
  animation-timing-function: cubic-bezier(0.34, 1.3, 0.64, 1);
}

${DIALOG} {
  gap: 16px;
  padding: 20px;
  font-size: 14px;
}

${S}.acu-hd-dialog:not(.acu-hd-dialog--floating),
${S} .acu-hd-dialog:not(.acu-hd-dialog--floating) {
  width: min(448px, 100%);
}

${S} .acu-hd-head,
${DIALOG} .acu-hd-head {
  align-items: flex-start;
  gap: 14px;
}

${DIALOG} .acu-hd-glyph {
  width: 32px;
  height: 32px;
  border-radius: 10px;
  background: ${claySoft};
  color: ${clayInk};
  font-size: 14px;
}

${DIALOG} .acu-hd-glyph.is-danger {
  background: color-mix(in srgb, var(--acu-danger) 11%, transparent);
  color: var(--acu-danger);
}

${DIALOG} .acu-hd-title {
  font: 600 16px/1.25 var(--acu-font-ui);
  letter-spacing: -0.005em;
  text-wrap: balance;
}

${DIALOG} .acu-hd-meta {
  padding: 1px 6px;
  border-radius: 5px;
  background: ${claySoft};
  color: ${clayInk};
  font-size: 11px;
  font-weight: 500;
}

${DIALOG} .acu-hd-message {
  color: var(--acu-text-2);
  font-size: 13px;
  line-height: 1.6;
  text-wrap: pretty;
}

${DIALOG} .acu-hd-item {
  padding: 12px 14px;
  border: 0;
  border-radius: 12px;
  background: var(--acu-bg-0);
  box-shadow: ${ring};
  font-size: 13px;
}

${DIALOG} .acu-hd-item__plan {
  border-radius: 8px;
  background: ${claySoft};
  font-size: 12px;
}

${DIALOG} .acu-hd-tag {
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 500;
}

${DIALOG} .acu-hd-tag--accent {
  padding: 0;
  color: ${clayInk};
}

${S} .acu-hd-actions .acu-hd-btn {
  gap: 6px;
  height: 32px;
  padding: 0 14px;
  border: 0;
  border-radius: 8px;
  background: ${fillSecondary};
  color: var(--acu-text-1);
  font: 500 13px/1 var(--acu-font-ui);
  transition: background-color 150ms cubic-bezier(0.16, 1, 0.3, 1), color 150ms ease, box-shadow 150ms ease, transform 100ms ease;
}

${S} .acu-hd-actions .acu-hd-btn:hover:not(:disabled) {
  background: ${fillSecondaryHover};
}

${S} .acu-hd-actions .acu-hd-btn:focus-visible {
  outline: none;
  box-shadow: ${focus};
}

${S} .acu-hd-actions .acu-hd-btn:disabled {
  opacity: 0.35;
}

${S} .acu-hd-actions .acu-hd-btn--primary {
  background: var(--acu-accent);
  color: #ffffff;
  box-shadow: 0 1px 1px rgba(0, 0, 0, 0.06);
}

${S} .acu-hd-actions .acu-hd-btn--primary:hover:not(:disabled) {
  background: var(--acu-accent-2);
}

${S} .acu-hd-actions .acu-hd-btn--soft {
  background: ${claySoft};
  color: ${clayInk};
}

${S} .acu-hd-actions .acu-hd-btn--soft:hover:not(:disabled) {
  background: color-mix(in srgb, var(--acu-accent) 18%, transparent);
}

${S} .acu-hd-actions .acu-hd-btn--ghost {
  background: transparent;
  color: var(--acu-text-2);
}

${S} .acu-hd-actions .acu-hd-btn--ghost:hover:not(:disabled) {
  background: var(--acu-hover-overlay);
  color: var(--acu-text-1);
}

${S} .acu-hd-actions .acu-hd-btn--danger {
  background: #dc2626;
  color: #ffffff;
}

${S} .acu-hd-actions .acu-hd-btn--danger:hover:not(:disabled) {
  background: ${dark ? '#ef4444' : '#b91c1c'};
  color: #ffffff;
}

${S} .acu-hd-busy {
  gap: 12px;
  padding: 24px 20px 20px;
}

${S} .acu-hd-busy__text {
  font-size: 13px;
  font-weight: 500;
}

${S} .acu-hd-spinner {
  width: 28px;
  height: 28px;
  border-width: 2.5px;
}

@media (max-width: 600px) {
  ${S} .acu-hd-actions .acu-hd-btn {
    height: 40px;
  }
}

${TOAST} {
  border: 0 !important;
  border-radius: 12px !important;
  background: var(--acu-bg-1) !important;
  box-shadow: var(--acu-shadow) !important;
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
  font-size: 13px !important;
}

${TOAST}:hover {
  box-shadow: var(--acu-shadow) !important;
}

${TOAST} .toast-title {
  font: 500 11px/1.45 var(--acu-font-ui) !important;
  letter-spacing: 0 !important;
}

${TOAST} .toast-message {
  font: 400 13px/1.55 var(--acu-font-ui) !important;
}

${TOAST} .toast-close-button {
  border-radius: 6px !important;
}

${TOAST} :is(.acu-toast-action, .qrf-abort-btn) {
  min-height: 26px;
  padding: 3px 10px !important;
  border: 0 !important;
  border-radius: 8px !important;
  background: color-mix(in srgb, var(--acu-toast-tone) 12%, transparent) !important;
  font: 500 12px/1.4 var(--acu-font-ui) !important;
}

${TOAST} :is(.acu-toast-action, .qrf-abort-btn):hover {
  background: color-mix(in srgb, var(--acu-toast-tone) 20%, transparent) !important;
}

${TOAST} .toast-progress {
  opacity: 0.35 !important;
}

@media (prefers-reduced-motion: reduce) {
  ${DIALOG},
  ${S} .acu-hd-busy {
    animation: none;
  }
}
`;
}

function buildMinimaxSkinCss(colorScheme: ColorScheme): string {
  const S = SKIN_SURFACE;
  const DIALOG = SKIN_DIALOG;
  const TOAST = SKIN_TOAST;
  const scrim = colorScheme === 'dark' ? 'rgba(0, 0, 0, 0.60)' : 'rgba(8, 10, 16, 0.50)';
  return `/* UnbirthDB：Minimax 风格下的面板外弹窗 */
:is(${S}.acu-hd-layer, ${S}.acu-hd-scrim) {
  background: ${scrim};
}

${DIALOG},
${S} .acu-hd-busy {
  border-color: var(--acu-border-2);
  border-radius: 12px;
}

${DIALOG} .acu-hd-glyph {
  border-radius: 6px;
}

${DIALOG} .acu-hd-meta {
  border-radius: 4px;
}

${DIALOG} .acu-hd-item {
  border-color: var(--acu-border-2);
  border-radius: 8px;
  background: var(--acu-bg-0);
}

${DIALOG} .acu-hd-item__plan {
  border-radius: 6px;
}

${S} .acu-hd-actions .acu-hd-btn {
  border-radius: 6px;
}

${S} .acu-hd-actions .acu-hd-btn--soft {
  border-color: color-mix(in srgb, var(--acu-accent) 40%, transparent);
  background: transparent;
  color: var(--acu-accent);
}

${S} .acu-hd-actions .acu-hd-btn--soft:hover:not(:disabled) {
  background: color-mix(in srgb, var(--acu-accent) 12%, transparent);
}

${TOAST} {
  border-color: var(--acu-border-2) !important;
  border-radius: 12px !important;
  background: var(--acu-bg-1) !important;
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
}

${TOAST} :is(.acu-toast-action, .qrf-abort-btn) {
  border-radius: 6px !important;
}
`;
}

function buildAstraSkinCss(colorScheme: ColorScheme): string {
  const S = SKIN_SURFACE;
  const DIALOG = SKIN_DIALOG;
  const TOAST = SKIN_TOAST;
  const gold = colorScheme === 'dark' ? '#EBC681' : '#A57A34';
  return `
:is(${S}.acu-hd-layer, ${S}.acu-hd-scrim) {
  background: ${colorScheme === 'dark' ? 'rgba(1, 12, 21, 0.68)' : 'rgba(6, 39, 44, 0.44)'};
}

${DIALOG}, ${S} .acu-hd-busy {
  border-radius: var(--acu-radius-lg);
  border-color: var(--acu-border-2);
  box-shadow: inset 0 2px ${gold}, var(--acu-shadow);
}

${DIALOG} .acu-hd-title {
  font-family: Georgia, "Songti SC", "Noto Serif CJK SC", SimSun, serif;
  letter-spacing: 0.06em;
}

${DIALOG} .acu-hd-glyph {
  border-radius: 50%;
  outline: 1px solid var(--acu-border-2);
  outline-offset: 2px;
}

${S} .acu-hd-actions .acu-hd-btn {
  border-radius: 999px;
}

${TOAST} {
  background: var(--acu-bg-1) !important;
  border-radius: var(--acu-radius-md) !important;
  border-inline-start: 3px solid ${gold} !important;
}

${TOAST} :is(.acu-toast-action, .qrf-abort-btn) {
  border-radius: 999px !important;
}
`;
}

export function applyHostStyleSkin(skin: HostStyleSkin | null): void {
  setHostSkinCss(
    HOST_SKIN_NODE_IDS.claude,
    skin?.style === 'claude' ? buildClaudeSkinCss(skin.colorScheme) : '',
  );
  setHostSkinCss(
    HOST_SKIN_NODE_IDS.minimax,
    skin?.style === 'minimax' ? buildMinimaxSkinCss(skin.colorScheme) : '',
  );
  setHostSkinCss(
    HOST_SKIN_NODE_IDS.astra,
    skin?.style === 'astra' ? buildAstraSkinCss(skin.colorScheme) : '',
  );
}

/** Applies the persisted effective theme + host skin before the shell mounts. */
export function applySavedThemeToHostSurfaces(): void {
  try {
    const theme = readPersistedEffectiveTheme(getHostWindow());
    applyTheme(theme);
    applyHostStyleSkin(hostStyleSkinFor(theme));
  } catch (error) {
    logWarn('[ThemeEngine] 应用已保存主题失败，使用默认配色。', error);
  }
}

export function resetThemeForTests(): void {
  const doc = getHostDocument();
  doc.getElementById(THEME_STYLE_NODE_ID)?.remove();
  doc.getElementById(APPEARANCE_STYLE_NODE_ID)?.remove();
  for (const id of Object.values(HOST_SKIN_NODE_IDS)) {
    doc.getElementById(id)?.remove();
  }
  const root = doc.getElementById(APP_ROOT_ID);
  if (root) {
    root.style.removeProperty('--acu-ui-scale');
    root.style.removeProperty('color-scheme');
    root.removeAttribute('data-acu-ui-scale');
  }
}
