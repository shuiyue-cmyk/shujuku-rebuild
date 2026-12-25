/**
 * mount — 把 Vue + Pinia 应用挂载到 host document 的 #acu-app-v2 容器（D15 / D15.1 / D16）
 *
 * 设计要点：
 * - 容器物理隔离于旧 popup（id=acu-app-v2，不复用 #popup）
 * - 容器、所有 SFC <style>、未来主题节点都注入同一个 host document
 * - 应用生命周期：首次打开惰性创建 + mount，后续打开/关闭只切换 display；
 *   根 Vue app 与 Pinia 保留，当前页面组件在重开时由 MainArea key remount。
 */
import { effectScope, onScopeDispose, watch, type App as VueApp, type EffectScope } from 'vue';
import { createPinia, type Pinia } from 'pinia';
import {
  TT_MOBILE_SURFACE,
  applyTtMobileSurface,
  getUiLogger,
  setGlobalBuildBadgeVisible,
} from '../../ui-bridge';
import App from '../../presentation-v3/App.vue';
import { useAppearanceStore } from '../stores/appearance-store';
import { installManualOptimizationReviewHandlerAtBoot_ACU } from '../stores/content-replace-store';
import { useRootShellStore } from '../stores/root-shell-store';
import { applyAppearance, __resetAppearanceInjectorForTests } from '../theme/appearance-injector';
import { applyTheme } from '../theme/theme-injector';
import { hostStyleSkinFor_ACU, systemPrefersDark_ACU, watchSystemColorScheme_ACU } from '../theme/effective-theme';
import { applyHostStyleSkin_ACU } from '../theme/host-style-skin';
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
import { __resetSfcStyleRuntimeForTests } from '../build/sfc-style-runtime';

const ROOT_ID = 'acu-app-v2';

interface MountedState {
  vueApp: VueApp;
  pinia: Pinia;
  root: HTMLElement;
  /** 主题跟随（界面风格 / 颜色模式 / 系统明暗）的监听，销毁时一并停掉。 */
  themeScope: EffectScope;
  /** appearance `$subscribe` 的退订函数，销毁时调用，避免重复 mount 累积订阅。 */
  unsubscribeAppearance: () => void;
  /**
   * 手动正文优化 Diff 复核处理器的启动注册退订函数（根挂载时安装）。
   * 仅测试销毁时调用；关闭面板必须保留注册——复核在生成结束时到达，
   * 与当前页面是否打开无关。
   */
  disposeManualReview: () => void;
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
      getUiLogger().error(`[ACU-V2] render error (${info}):`, err);
    } finally {
      renderErrorReentry_ACU = false;
    }
  };
}

/** 创建根 Vue app 并挂到 root。 */
function mountRootApp(root: HTMLElement, pinia: Pinia, doc: Document): VueApp {
  const vueApp = createHostDocumentApp(App, {
    onClose: () => closeAcuV2App(),
  }, doc);
  vueApp.use(pinia);
  // 渲染异常证据链：Vue 默认只把 setup/render 抛错打到 console，用户侧是主区空白
  // 且运行日志零记录（偶发时无从查起）。收进 log-buffer（含 Debug 导出）以便下次可查。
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

  let root = doc.getElementById(ROOT_ID) as HTMLElement | null;
  if (!root) {
    root = doc.createElement('div');
    root.id = ROOT_ID;
    root.style.display = 'none';
    doc.body.appendChild(root);
  }
  root.setAttribute('data-acu-host-source', source);
  root.setAttribute('data-acu-host-width', String(hostWidth));
  // TT Layout ABI：主挂载 root 声明为全屏交互窗口（ExtensionDEV §5 硬 ABI）。
  // 仅移动端 TauriTavern 的 classifier/firewall/IME 路由会消费该属性；桌面/原版 ST 惰性无影响。
  applyTtMobileSurface(root, TT_MOBILE_SURFACE.FullscreenWindow);
  if (hostWidth > 0 && hostWidth <= 240) {
    getUiLogger().debug(`[ACU-V2] narrow host detected: source=${source}, width=${hostWidth}px`);
  }

  const pinia = createPinia();
  root.textContent = '';
  // 主题与外观：先应用一次，避免首帧缺少 root token；订阅后续变更。
  // 自带配色的风格按颜色模式 / 系统明暗切换。
  const appearanceStore = useAppearanceStore(pinia);
  appearanceStore.setSystemPrefersDark(systemPrefersDark_ACU(hostWindow));
  const themeScope = effectScope(true);
  themeScope.run(() => {
    watch(useEffectiveTheme(pinia), (theme) => {
      applyTheme(theme);
      applyHostStyleSkin_ACU(hostStyleSkinFor_ACU(theme));
    }, { immediate: true });
    onScopeDispose(watchSystemColorScheme_ACU(hostWindow, dark => appearanceStore.setSystemPrefersDark(dark)));
  });

  applyAppearance(appearanceStore.uiScaleOption);
  const unsubscribeAppearance = appearanceStore.$subscribe(() => applyAppearance(appearanceStore.uiScaleOption));

  const vueApp = mountRootApp(root, pinia, doc);

  // 全局注册手动优化 Diff 复核：根挂载即生效，不必先打开「正文替换」页。
  // Pinia 已就绪、ui-bridge 已在启动时绑定；注册按运行时幂等，
  // App.vue onMounted 的同名安装命中同一注册直接复用。
  const disposeManualReview = installManualOptimizationReviewHandlerAtBoot_ACU(pinia);

  state = { vueApp, pinia, root, themeScope, unsubscribeAppearance, disposeManualReview };
  getUiLogger().debug(`[ACU-V2] app mounted into ${source} (id=#${ROOT_ID}, width=${hostWidth}px)`);
  return state;
}

/** 打开新 UI：首次调用执行 mount，后续只切 display + 标记 isOpen。 */
export async function openAcuV2App(): Promise<void> {
  const wasMounted = state !== null;
  const s = ensureMounted();
  renderErrorReportCount_ACU = 0;
  s.root.style.display = '';
  setGlobalBuildBadgeVisible(true, getAcuHostDocument());
  const store = useRootShellStore(s.pinia);
  const wasOpen = store.isOpen;
  store.setOpen(true);
  if (wasMounted && !wasOpen) store.requestOpenRefresh();
}

/** Bridge 层在 Vue 组件外访问现有 Pinia；不会主动创建应用。 */
export function getAcuV2PiniaForBridge(): Pinia | null {
  return state?.pinia ?? null;
}

/** 仅供测试使用：读取已挂载的 Vue app（断言 errorHandler 接线）。 */
export function __getAcuV2AppForTests(): VueApp | null {
  return state?.vueApp ?? null;
}

/**
 * 关闭新 UI：保留根 DOM 与 Pinia 状态，仅隐藏容器并请求滚动重置。
 * - 路由：activePageId 留在 store + localStorage，重开后回到原页
 * - 页面：重开后当前页面 remount；用户明确编辑过且需要保留的草稿必须进入 store / settings
 * - 滚动：通过 scrollResetTick 通知 MainArea / 各页 scroll 容器
 */
export function closeAcuV2App(): void {
  if (!state) return;
  state.root.style.display = 'none';
  setGlobalBuildBadgeVisible(false, getAcuHostDocument());
  const store = useRootShellStore(state.pinia);
  store.setOpen(false);
  store.requestScrollReset();
}

/** 仅供测试使用：销毁应用并重置内部状态。 */
export function __resetAcuV2MountForTests(): void {
  if (state) {
    try {
      state.unsubscribeAppearance();
    } catch {
      /* swallow */
    }
    try {
      state.vueApp.unmount();
    } catch {
      /* swallow */
    }
    state.themeScope.stop();
    try {
      state.disposeManualReview();
    } catch {
      /* swallow */
    }
    state.root.parentNode?.removeChild(state.root);
    state = null;
  }
  __resetUiCloseGuardsForTests();
  __resetToastStoreForTests();
  __resetAppearanceInjectorForTests();
  __resetHostDocumentCacheForTests();
  __resetHostRendererForTests();
  __resetSfcStyleRuntimeForTests();
}
