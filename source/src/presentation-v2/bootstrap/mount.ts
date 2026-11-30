import { effectScope, onScopeDispose, watch, type App as VueApp, type EffectScope } from 'vue';
import { createPinia, type Pinia } from 'pinia';
import { logDebug_ACU, logError_ACU } from '../../shared/utils';
import { TT_MOBILE_SURFACE_ACU, applyTtMobileSurface_ACU } from '../../shared/tt-mobile-surface';
import { setSfcStyleHost } from '../build/sfc-style-runtime';
import App from '../../presentation-v3/App.vue';
import { useAppearanceStore } from '../stores/appearance-store';
import { useRootShellStore } from '../stores/root-shell-store';
import { applyAppearance, __resetAppearanceInjectorForTests } from '../theme/appearance-injector';
import { applyTheme } from '../theme/theme-injector';
import { hostSkinSchemeFor_ACU, systemPrefersDark_ACU, watchSystemColorScheme_ACU } from '../theme/effective-theme';
import { applyHostClaudeSkin } from '../theme/host-claude-skin';
import { useEffectiveTheme } from '../composables/useEffectiveTheme';
import { __resetUiCloseGuardsForTests } from '../composables/useUiCloseGuard';
import { __resetToastStoreForTests } from '../stores/toast-store';
import {
  __resetHostDocumentCacheForTests,
  getAcuHostDocument,
  getAcuHostSource,
  getAcuHostWindow,
} from './host-document';
import { createHostDocumentApp, __resetHostRendererForTests } from './host-renderer';
import { setGlobalBuildBadgeVisible_ACU } from '../../presentation/bootstrap/install-build-badge';

const ROOT_ID = 'acu-app-v2';

interface MountedState {
  vueApp: VueApp;
  pinia: Pinia;
  root: HTMLElement;
  themeScope: EffectScope;
}

let state: MountedState | null = null;

let renderErrorReportCount_ACU = 0;
let renderErrorReentry_ACU = false;

function createAcuRenderErrorHandler(): (err: unknown, instance: unknown, info: string) => void {
  return (err: unknown, _instance: unknown, info: string) => {
    renderErrorReportCount_ACU += 1;
    if (renderErrorReportCount_ACU > 20 || renderErrorReentry_ACU) {
      console.error('[ACU-V2] render error (suppressed from log-buffer):', info, err);
      return;
    }
    renderErrorReentry_ACU = true;
    try {
      logError_ACU(`[ACU-V2] render error (${info}):`, err);
    } finally {
      renderErrorReentry_ACU = false;
    }
  };
}

function mountRootApp(root: HTMLElement, pinia: Pinia, doc: Document): VueApp {
  const vueApp = createHostDocumentApp(App, {
    onClose: () => closeAcuV2App(),
  }, doc);
  vueApp.use(pinia);
  vueApp.config.errorHandler = createAcuRenderErrorHandler();
  vueApp.mount(root);
  root.removeAttribute('v-cloak');
  root.setAttribute('data-v-app', '');
  return vueApp;
}

function ensureMounted(): MountedState {
  if (state) return state;
  const doc = getAcuHostDocument();
  const hostWindow = getAcuHostWindow();
  const source = getAcuHostSource();
  const hostWidth = Math.round(
    hostWindow.visualViewport?.width ||
      hostWindow.innerWidth ||
      doc.documentElement?.clientWidth ||
      0,
  );

  setSfcStyleHost({ document: doc });

  let root = doc.getElementById(ROOT_ID) as HTMLElement | null;
  if (!root) {
    root = doc.createElement('div');
    root.id = ROOT_ID;
    root.style.display = 'none';
    doc.body.appendChild(root);
  }
  root.setAttribute('data-acu-host-source', source);
  root.setAttribute('data-acu-host-width', String(hostWidth));
  applyTtMobileSurface_ACU(root, TT_MOBILE_SURFACE_ACU.FullscreenWindow);
  if (hostWidth > 0 && hostWidth <= 240) {
    logDebug_ACU(`[ACU-V2] narrow host detected: source=${source}, width=${hostWidth}px`);
  }

  const pinia = createPinia();
  root.textContent = '';
  const appearanceStore = useAppearanceStore(pinia);
  appearanceStore.setSystemPrefersDark(systemPrefersDark_ACU(hostWindow));
  const themeScope = effectScope(true);
  themeScope.run(() => {
    watch(useEffectiveTheme(pinia), (theme) => {
      applyTheme(theme);
      applyHostClaudeSkin(hostSkinSchemeFor_ACU(theme));
    }, { immediate: true });
    onScopeDispose(watchSystemColorScheme_ACU(hostWindow, dark => appearanceStore.setSystemPrefersDark(dark)));
  });

  applyAppearance(appearanceStore.uiScaleOption);
  appearanceStore.$subscribe(() => applyAppearance(appearanceStore.uiScaleOption));

  const vueApp = mountRootApp(root, pinia, doc);

  state = { vueApp, pinia, root, themeScope };
  logDebug_ACU(`[ACU-V2] app mounted into ${source} (id=#${ROOT_ID}, width=${hostWidth}px)`);
  return state;
}

export async function openAcuV2App(): Promise<void> {
  const wasMounted = state !== null;
  const s = ensureMounted();
  renderErrorReportCount_ACU = 0;
  s.root.style.display = '';
  setGlobalBuildBadgeVisible_ACU(true);
  const store = useRootShellStore(s.pinia);
  const wasOpen = store.isOpen;
  store.setOpen(true);
  if (wasMounted && !wasOpen) store.requestOpenRefresh();
}

export function getAcuV2PiniaForBridge(): Pinia | null {
  return state?.pinia ?? null;
}

export function __getAcuV2AppForTests(): VueApp | null {
  return state?.vueApp ?? null;
}

export function closeAcuV2App(): void {
  if (!state) return;
  state.root.style.display = 'none';
  setGlobalBuildBadgeVisible_ACU(false);
  const store = useRootShellStore(state.pinia);
  store.setOpen(false);
  store.requestScrollReset();
}

export function __resetAcuV2MountForTests(): void {
  if (state) {
    try {
      state.vueApp.unmount();
    } catch {
    }
    state.themeScope.stop();
    state.root.parentNode?.removeChild(state.root);
    state = null;
  }
  __resetUiCloseGuardsForTests();
  __resetToastStoreForTests();
  __resetAppearanceInjectorForTests();
  __resetHostDocumentCacheForTests();
  __resetHostRendererForTests();
}


