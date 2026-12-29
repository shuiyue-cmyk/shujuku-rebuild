import { getFrontendHostDocument, getFrontendHostWindow } from '../host/host-document';
import {
  FRONTEND_SCALE_OPTIONS,
  FRONTEND_TOKEN_VAR_MAP,
  type FrontendTheme,
  type FrontendThemeTokens,
  type FrontendUiScale,
} from './types';

const THEME_STYLE_ID = 'acu-frontend-theme-tokens';

export function buildThemeCss(theme: FrontendTheme, scale: FrontendUiScale, liquidGlass: boolean): string {
  const vars = (Object.keys(FRONTEND_TOKEN_VAR_MAP) as Array<keyof FrontendThemeTokens>)
    .map((key) => `  ${FRONTEND_TOKEN_VAR_MAP[key]}: ${theme.tokens[key]};`)
    .join('\n');
  const factor = FRONTEND_SCALE_OPTIONS.find((item) => item.value === scale)?.factor ?? '1';
  const glass = liquidGlass
    ? `  --acu-surface-alpha: 0.82;\n  --acu-backdrop: blur(18px) saturate(1.3);`
    : `  --acu-surface-alpha: 1;\n  --acu-backdrop: none;`;
  return `:root, #acu-app-frontend {\n${vars}\n  --acu-ui-scale: ${factor};\n  --acu-font-base: calc(16px * var(--acu-ui-scale));\n  --acu-font-secondary: calc(14px * var(--acu-ui-scale));\n${glass}\n  color-scheme: ${theme.colorScheme};\n}\n`;
}

export function applyFrontendTheme(
  theme: FrontendTheme,
  scale: FrontendUiScale,
  liquidGlass: boolean,
  doc: Document = getFrontendHostDocument(),
): void {
  let node = doc.getElementById(THEME_STYLE_ID) as HTMLStyleElement | null;
  if (!node) {
    node = doc.createElement('style');
    node.id = THEME_STYLE_ID;
    (doc.head || doc.documentElement).appendChild(node);
  }
  node.textContent = buildThemeCss(theme, scale, liquidGlass);
  const root = doc.getElementById('acu-app-frontend');
  if (root) {
    root.setAttribute('data-color-scheme', theme.colorScheme);
    root.setAttribute('data-glass', liquidGlass ? 'on' : 'off');
    root.setAttribute('data-scale', scale);
  }
}

export function readSystemPrefersDark(win: Window = getFrontendHostWindow()): boolean {
  try {
    return typeof win.matchMedia === 'function' && win.matchMedia('(prefers-color-scheme: dark)').matches;
  } catch {
    return false;
  }
}

export function watchSystemPrefersDark(
  win: Window,
  onChange: (dark: boolean) => void,
): () => void {
  try {
    if (typeof win.matchMedia !== 'function') return () => {};
    const mql = win.matchMedia('(prefers-color-scheme: dark)');
    const handler = (event: MediaQueryListEvent) => onChange(event.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handler);
      return () => mql.removeEventListener('change', handler);
    }
    return () => {};
  } catch {
    return () => {};
  }
}
