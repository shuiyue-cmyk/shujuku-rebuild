import type { AcuV2Theme } from './theme-types';
import { TOKEN_VAR_MAP } from './theme-types';
import { getAcuHostDocument } from '../bootstrap/host-document';
import { ACU_HOST_SURFACE_CLASS_ACU } from '../../shared/constants';

export const THEME_STYLE_NODE_ID = 'acu-v2-theme';
export const APP_ROOT_ID = 'acu-app-v2';
export const HOST_SURFACE_CLASS = ACU_HOST_SURFACE_CLASS_ACU;

function buildCss(theme: AcuV2Theme): string {
  const lines: string[] = [];
  const keys = Object.keys(TOKEN_VAR_MAP) as Array<keyof typeof TOKEN_VAR_MAP>;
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

#${APP_ROOT_ID} :is(.fa, .fas, .far, .fab, .fa-solid, .fa-regular, .fa-brands, [class^="fa-"], [class*=" fa-"]) {
  color: var(--acu-icon-color, currentColor) !important;
}
`;
}

export function applyTheme(theme: AcuV2Theme): void {
  const doc = getAcuHostDocument();
  let style = doc.getElementById(THEME_STYLE_NODE_ID) as HTMLStyleElement | null;
  if (!style) {
    style = doc.createElement('style');
    style.id = THEME_STYLE_NODE_ID;
    doc.head.appendChild(style);
  }
  style.textContent = buildCss(theme);

  const root = doc.getElementById(APP_ROOT_ID);
  if (root) {
    root.style.colorScheme = theme.colorScheme;
  }
}

export function __resetThemeInjectorForTests(): void {
  const doc = getAcuHostDocument();
  doc.getElementById(THEME_STYLE_NODE_ID)?.remove();
}
