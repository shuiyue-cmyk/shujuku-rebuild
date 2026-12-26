import { ACU_HOST_SURFACE_CLASS as ACU_HOST_SURFACE_CLASS_ACU } from '../../ui-bridge';
import { setHostSkinCss } from './host-skin-node';
import type { AcuV2ColorScheme } from './theme-types';

const S = `.${ACU_HOST_SURFACE_CLASS_ACU}`;
const DIALOG = `:is(${S}.acu-hd-dialog, ${S} .acu-hd-dialog)`;
const TOAST = `:is(#toast-container > .acu-toast.toast${S}, #acu-host-toast-container > .acu-toast${S})`;

export function applyHostAstraSkin(scheme: AcuV2ColorScheme | null): void {
  const gold = scheme === 'dark' ? '#EBC681' : '#A57A34';
  setHostSkinCss('acu-v2-host-astra-skin', scheme === null ? '' : `
:is(${S}.acu-hd-layer, ${S}.acu-hd-scrim) {
  background: ${scheme === 'dark' ? 'rgba(1, 12, 21, 0.68)' : 'rgba(6, 39, 44, 0.44)'};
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
`);
}
