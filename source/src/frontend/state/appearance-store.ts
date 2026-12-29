import { defineStore } from 'pinia';
import { DEFAULT_FRONTEND_THEME_ID, FRONTEND_BUILTIN_THEMES, resolveEffectiveTheme } from '../theme/themes';
import {
  FRONTEND_COLOR_MODE_OPTIONS,
  FRONTEND_SCALE_OPTIONS,
  FRONTEND_STYLE_OPTIONS,
  FRONTEND_TOKEN_VAR_MAP,
  type FrontendColorMode,
  type FrontendCustomThemeId,
  type FrontendTheme,
  type FrontendThemeFile,
  type FrontendThemeId,
  type FrontendThemeTokens,
  type FrontendUiScale,
  type FrontendUiStyle,
} from '../theme/types';
import { patchUiSection, readUiSection } from './storage';

const MAX_CUSTOM_THEMES = 24;
const LEGACY_ALIASES: Record<string, FrontendThemeId> = {
  'strawberry-dragon': 'creamy-minimal',
};

function isSafeToken(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 240) return false;
  if (/[;{}<>!\\]|\/\*|\*\//.test(trimmed)) return false;
  if (/(?:^|[^a-z-])(?:-[a-z]+-)?(?:url|image-set|image|src|cross-fade|element|paint)\s*\(/i.test(trimmed)) return false;
  if (/[a-z][a-z0-9+.-]*:\/\/|["']\s*\/\//i.test(trimmed)) return false;
  return true;
}

function parseCustomThemes(raw: unknown): FrontendTheme[] {
  if (!Array.isArray(raw)) return [];
  const result: FrontendTheme[] = [];
  for (const item of raw) {
    if (result.length >= MAX_CUSTOM_THEMES) break;
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = obj.id;
    const name = typeof obj.name === 'string' ? obj.name.trim().slice(0, 40) : '';
    const colorScheme = obj.colorScheme;
    const rawTokens = obj.tokens as Record<string, unknown> | undefined;
    if (typeof id !== 'string' || !/^custom:[a-z0-9][a-z0-9_-]{2,48}$/i.test(id)) continue;
    if (!name || (colorScheme !== 'light' && colorScheme !== 'dark') || !rawTokens) continue;
    const tokens: Partial<FrontendThemeTokens> = {};
    let ok = true;
    for (const key of Object.keys(FRONTEND_TOKEN_VAR_MAP) as Array<keyof FrontendThemeTokens>) {
      if (!isSafeToken(rawTokens[key])) {
        ok = false;
        break;
      }
      tokens[key] = rawTokens[key].trim();
    }
    if (!ok) continue;
    result.push({
      id: id as FrontendCustomThemeId,
      name,
      colorScheme,
      tokens: tokens as FrontendThemeTokens,
    });
  }
  return result;
}

function normalizeScale(raw: unknown): FrontendUiScale {
  return FRONTEND_SCALE_OPTIONS.some(o => o.value === raw) ? (raw as FrontendUiScale) : '100';
}

function normalizeStyle(raw: unknown): FrontendUiStyle {
  return FRONTEND_STYLE_OPTIONS.some(o => o.value === raw) ? (raw as FrontendUiStyle) : 'default';
}

function normalizeColorMode(raw: unknown): FrontendColorMode {
  return FRONTEND_COLOR_MODE_OPTIONS.some(o => o.value === raw) ? (raw as FrontendColorMode) : 'system';
}

function normalizeThemeId(raw: unknown, customThemes: readonly FrontendTheme[]): FrontendThemeId {
  if (typeof raw !== 'string') return DEFAULT_FRONTEND_THEME_ID;
  if (FRONTEND_BUILTIN_THEMES.some(t => t.id === raw)) return raw as FrontendThemeId;
  if (customThemes.some(t => t.id === raw)) return raw as FrontendThemeId;
  if (LEGACY_ALIASES[raw]) return LEGACY_ALIASES[raw];
  return DEFAULT_FRONTEND_THEME_ID;
}

export const useFrontendAppearanceStore = defineStore('acu-frontend-appearance', {
  state: () => {
    const appearance = readUiSection<Record<string, unknown>>('appearance') ?? {};
    const theme = readUiSection<Record<string, unknown>>('theme') ?? {};
    const customThemes = parseCustomThemes(theme.customThemes);
    return {
      uiScale: normalizeScale(appearance.uiScale),
      uiStyle: normalizeStyle(appearance.uiStyle),
      liquidGlass: appearance.liquidGlass === true,
      colorMode: normalizeColorMode(appearance.claudeColorMode),
      activeThemeId: normalizeThemeId(theme.activeId, customThemes),
      customThemes,
      systemPrefersDark: false,
    };
  },
  getters: {
    allThemes(state): readonly FrontendTheme[] {
      return [...FRONTEND_BUILTIN_THEMES, ...state.customThemes];
    },
    selectedTheme(state): FrontendTheme {
      return (
        FRONTEND_BUILTIN_THEMES.find(t => t.id === state.activeThemeId)
        ?? state.customThemes.find(t => t.id === state.activeThemeId)
        ?? FRONTEND_BUILTIN_THEMES[0]
      );
    },
    effectiveTheme(state): FrontendTheme {
      const selected =
        FRONTEND_BUILTIN_THEMES.find(t => t.id === state.activeThemeId)
        ?? state.customThemes.find(t => t.id === state.activeThemeId)
        ?? FRONTEND_BUILTIN_THEMES[0];
      return resolveEffectiveTheme({
        selectedTheme: selected,
        uiStyle: state.uiStyle,
        colorMode: state.colorMode,
        systemPrefersDark: state.systemPrefersDark,
      });
    },
  },
  actions: {
    setUiScale(scale: FrontendUiScale): void {
      this.uiScale = normalizeScale(scale);
      patchUiSection('appearance', { uiScale: this.uiScale });
    },
    setUiStyle(style: FrontendUiStyle): void {
      this.uiStyle = normalizeStyle(style);
      patchUiSection('appearance', { uiStyle: this.uiStyle });
    },
    setLiquidGlass(enabled: boolean): void {
      this.liquidGlass = enabled === true;
      patchUiSection('appearance', { liquidGlass: this.liquidGlass });
    },
    setColorMode(mode: FrontendColorMode): void {
      this.colorMode = normalizeColorMode(mode);
      // 保留旧键 claudeColorMode，确保回退旧前端不丢失颜色模式偏好。
      patchUiSection('appearance', { claudeColorMode: this.colorMode });
    },
    setThemeId(id: FrontendThemeId): void {
      this.activeThemeId = normalizeThemeId(id, this.customThemes);
      patchUiSection('theme', { activeId: this.activeThemeId });
    },
    setSystemPrefersDark(dark: boolean): void {
      this.systemPrefersDark = dark === true;
    },
    exportThemeFile(id?: FrontendThemeId): FrontendThemeFile {
      const targetId = id ?? this.activeThemeId;
      const found = this.allThemes.find(t => t.id === targetId) ?? this.selectedTheme;
      return {
        kind: 'acu-v2-theme',
        version: 1,
        theme: {
          ...(found.id.startsWith('custom:') ? { id: found.id as FrontendCustomThemeId } : {}),
          name: found.name,
          colorScheme: found.colorScheme,
          tokens: { ...found.tokens },
        },
      };
    },
    importThemeJson(text: string): FrontendTheme {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error('主题文件不是有效 JSON。');
      }
      const wrapped = parsed && typeof parsed === 'object' && (parsed as Record<string, unknown>).kind === 'acu-v2-theme'
        ? (parsed as Record<string, unknown>).theme
        : parsed;
      if (!wrapped || typeof wrapped !== 'object') throw new Error('主题文件格式不正确。');
      const obj = wrapped as Record<string, unknown>;
      const name = String(obj.name || '自定义主题').trim().slice(0, 40) || '自定义主题';
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'theme';
      const rawId = typeof obj.id === 'string' && /^custom:[a-z0-9][a-z0-9_-]{2,48}$/i.test(obj.id)
        ? obj.id
        : `custom:${slug}-${Date.now().toString(36).slice(-4)}`;
      const [validated] = parseCustomThemes([{ id: rawId, name, colorScheme: obj.colorScheme, tokens: obj.tokens }]);
      if (!validated) throw new Error('主题缺少有效配色或包含不安全的值。');
      const idx = this.customThemes.findIndex(t => t.id === validated.id);
      if (idx >= 0) this.customThemes.splice(idx, 1, validated);
      else if (this.customThemes.length >= MAX_CUSTOM_THEMES) throw new Error(`最多只能保存 ${MAX_CUSTOM_THEMES} 个自定义主题。`);
      else this.customThemes.push(validated);
      this.activeThemeId = validated.id;
      patchUiSection('theme', {
        activeId: this.activeThemeId,
        customThemes: this.customThemes.map(t => ({ ...t, tokens: { ...t.tokens } })),
      });
      return validated;
    },
  },
});
