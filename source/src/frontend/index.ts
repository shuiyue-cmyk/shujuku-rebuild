import { effectScope, onScopeDispose, watch, type App as VueApp, type EffectScope } from 'vue';
import { createPinia, type Pinia } from 'pinia';
import { registerUiSurface_ACU, showHostToast_ACU, type UiToastPayload_ACU } from '../shared/ui-surface-registry';
import { TT_MOBILE_SURFACE_ACU, applyTtMobileSurface_ACU } from '../shared/tt-mobile-surface';
import { logWarn_ACU } from '../shared/utils';
import { getFrontendHostDocument, getFrontendHostWindow } from './host/host-document';
import { createFrontendHostApp, resetFrontendHostRendererForTests } from './host/host-renderer';
import { registerFrontendMenuButton } from './host/menu-button';
import { resetFrontendStyleHostForTests } from './build/sfc-style-runtime';
import { applyFrontendTheme, readSystemPrefersDark, watchSystemPrefersDark } from './theme/injector';
import { useFrontendAppearanceStore } from './state/appearance-store';
import { useFrontendToastStore } from './state/toast-store';
import { useFrontendUiStore } from './state/ui-store';
import { installFrontendHostLifecycle, subscribeFrontendLifecycle } from './runtime/host-lifecycle';
import AppShell from './shell/AppShell.vue';

export const FRONTEND_ROOT_ID = 'acu-app-frontend';

interface MountedFrontend {
  vueApp: VueApp;
  pinia: Pinia;
  root: HTMLElement;
  themeScope: EffectScope;
  unsubscribeLifecycle: () => void;
}

let mounted: MountedFrontend | null = null;
let unregisterMenu: (() => void) | null = null;

function ensureMounted(): MountedFrontend {
  if (mounted) return mounted;
  const doc = getFrontendHostDocument();
  const win = getFrontendHostWindow();
  let root = doc.getElementById(FRONTEND_ROOT_ID) as HTMLElement | null;
  if (!root) {
    root = doc.createElement('div');
    root.id = FRONTEND_ROOT_ID;
    root.style.display = 'none';
    doc.body.appendChild(root);
  }
  applyTtMobileSurface_ACU(root, TT_MOBILE_SURFACE_ACU.FullscreenWindow);

  const pinia = createPinia();
  const appearance = useFrontendAppearanceStore(pinia);
  appearance.setSystemPrefersDark(readSystemPrefersDark(win));

  const themeScope = effectScope(true);
  themeScope.run(() => {
    watch(
      () => [appearance.effectiveTheme, appearance.uiScale, appearance.liquidGlass] as const,
      ([theme, scale, glass]) => applyFrontendTheme(theme, scale, glass, doc),
      { immediate: true },
    );
    onScopeDispose(watchSystemPrefersDark(win, (dark) => appearance.setSystemPrefersDark(dark)));
  });

  const vueApp = createFrontendHostApp(AppShell, { onClose: () => closeFrontendApp() }, doc);
  vueApp.use(pinia);
  vueApp.mount(root);
  const ui = useFrontendUiStore(pinia);
  const unsubscribeLifecycle = subscribeFrontendLifecycle(() => {
    if (ui.isOpen) ui.bumpRefresh();
  });
  mounted = { vueApp, pinia, root, themeScope, unsubscribeLifecycle };
  return mounted;
}

export async function openFrontendApp(): Promise<boolean> {
  const s = ensureMounted();
  s.root.style.display = '';
  useFrontendUiStore(s.pinia).setOpen(true);
  return true;
}

export function closeFrontendApp(): void {
  if (!mounted) return;
  mounted.root.style.display = 'none';
  useFrontendUiStore(mounted.pinia).setOpen(false);
}

function showFrontendToast(payload: UiToastPayload_ACU): void {
  if (mounted) {
    const ui = useFrontendUiStore(mounted.pinia);
    if (ui.isOpen) {
      useFrontendToastStore(mounted.pinia).notify(payload.kind, payload.text, {
        action: payload.action
          ? { label: payload.action.label, onClick: payload.action.onClick }
          : undefined,
      });
      return;
    }
  }
  if (!showHostToast_ACU(payload)) {
    logWarn_ACU(`[UnbirthDB Frontend toast:${payload.kind}] ${payload.text}`);
  }
}

export function bootstrapFrontendApp(): void {
  installFrontendHostLifecycle();
  registerUiSurface_ACU({
    openSettings: () => openFrontendApp(),
    openVisualizer: async () => {
      const ok = await openFrontendApp();
      if (mounted) useFrontendUiStore(mounted.pinia).navigate('tables');
      return ok;
    },
    refreshVisualizer: async () => {
      if (mounted) useFrontendUiStore(mounted.pinia).bumpRefresh();
    },
    isVisualizerActive: () => {
      if (!mounted) return false;
      const ui = useFrontendUiStore(mounted.pinia);
      return ui.isOpen && ui.activeTab === 'tables';
    },
    showToast: showFrontendToast,
  });

  const win = getFrontendHostWindow() as any;
  const api = {
    open: () => openFrontendApp(),
    openApp: () => openFrontendApp(),
    openShell: () => openFrontendApp(),
    openVisualizer: async () => {
      const ok = await openFrontendApp();
      if (mounted) useFrontendUiStore(mounted.pinia).navigate('tables');
      return ok;
    },
    refreshVisualizer: async () => {
      if (mounted) useFrontendUiStore(mounted.pinia).bumpRefresh();
    },
  };
  win.AutoCardUpdaterV2 = { ...(win.AutoCardUpdaterV2 || {}), ...api };

  if (!unregisterMenu) {
    unregisterMenu = registerFrontendMenuButton(() => { void openFrontendApp(); });
  }
}

export function resetFrontendMountForTests(): void {
  unregisterMenu?.();
  unregisterMenu = null;
  if (mounted) {
    mounted.unsubscribeLifecycle();
    try { mounted.vueApp.unmount(); } catch { /* ignore */ }
    mounted.themeScope.stop();
    mounted.root.remove();
    mounted = null;
  }
  resetFrontendHostRendererForTests();
  resetFrontendStyleHostForTests();
}
