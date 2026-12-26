/**
 * presentation-v2/bootstrap — 新 UI 启动入口
 *
 * 由 vnext bootstrap / entry-extension 在扩展初始化后调用。
 *
 * 注册"打开新 UI"菜单按钮；点击时惰性挂载 Vue 应用。
 */
import {
  getUiBridge,
  getUiLogger,
  readSectionFromSettings,
  shouldShowToastByMutePolicy,
  showHostToastWithHandle,
  type UiToastHandle,
  type UiToastPayload,
} from '../../ui-bridge';
import { registerAcuV2MenuButton } from './menu-button';
import { getAcuV2PiniaForBridge } from './mount';
import { useRootShellStore } from '../stores/root-shell-store';
import { useToastStore } from '../stores/toast-store';
import { hostStyleSkinFor_ACU, readPersistedEffectiveTheme_ACU, watchSystemColorScheme_ACU } from '../theme/effective-theme';
import { applyHostStyleSkin_ACU } from '../theme/host-style-skin';
import { getAcuHostDocument, getAcuHostWindow } from './host-document';
import { applyTheme } from '../theme/theme-injector';
import {
  installAutoCardUpdaterV2Api_ACU,
  openAcuV2Shell_ACU,
  openVisualizerSurface_ACU,
  requestVisualizerExternalRefresh_ACU,
  isVisualizerSurfaceActive_ACU,
} from '../surfaces/visualizer/open-visualizer-surface';

export { openAcuV2App, closeAcuV2App } from './mount';
export { openVisualizerSurface_ACU } from '../surfaces/visualizer/open-visualizer-surface';

function isToastMuteEnabledForHost_ACU(): boolean {
  try {
    const uiPrefs = readSectionFromSettings<Record<string, unknown> | null>('uiPreferences', null);
    if (uiPrefs && typeof uiPrefs === 'object' && 'toastMuteEnabled' in uiPrefs) {
      return uiPrefs['toastMuteEnabled'] === true;
    }
    return readSectionFromSettings<boolean>('toastMuteEnabled', false) === true;
  } catch {
    return false;
  }
}

/**
 * showToast 实现：先统一按「静默提示框」策略判定是否展示；
 * V2 shell 已挂载且打开时走 Pinia toast-store（可携带 "打开数据管理"/"终止" 等 action，并支持更新与关闭）；
 * 否则用酒馆页面上的插件提示框（与面板内提示同一设计、跟随主题与皮肤）；再不可用只记日志。
 * 绝不抛错——toast 通道不允许反向破坏调用方（加载/合并/填表/规划）流程。
 */
function showAcuV2Toast_ACU(payload: UiToastPayload): UiToastHandle | void {
  if (!shouldShowToastByMutePolicy(payload, isToastMuteEnabledForHost_ACU())) {
    return;
  }
  const logger = getUiLogger();
  try {
    const pinia = getAcuV2PiniaForBridge();
    if (pinia) {
      const shell = useRootShellStore(pinia);
      if (shell.isOpen) {
        const toastStore = useToastStore(pinia);
        const displayText = payload.title && !payload.text.startsWith(payload.title)
          ? `${payload.title}：${payload.text}`
          : payload.text;
        const id = toastStore.notify(payload.kind, displayText, {
          muteable: false,
          ...(payload.persistent ? { durationMs: 0, dismissible: false } : {}),
          ...(payload.durationMs !== undefined ? { durationMs: payload.durationMs } : {}),
          ...(payload.action ? {
            action: {
              label: payload.action.label,
              onClick: payload.action.onClick,
            },
          } : {}),
        });
        if (id) {
          return {
            update: (nextText: string, nextKind = payload.kind) => {
              const formatted = payload.title && !nextText.startsWith(payload.title)
                ? `${payload.title}：${nextText}`
                : nextText;
              toastStore.update(id, nextKind, formatted, {
                muteable: false,
                ...(payload.persistent ? { durationMs: 0, dismissible: false } : {}),
              });
            },
            dismiss: () => toastStore.dismiss(id),
          };
        }
        return;
      }
    }
  } catch (error) {
    logger.warn('[ACU-V2] toast-store 通道不可用，回退酒馆页面提示框:', error);
  }
  // 面板没打开：用酒馆页面上的插件提示框（与面板内提示同一设计、跟随主题与皮肤）。
  const hostHandle = showHostToastWithHandle(payload, getAcuHostDocument());
  if (hostHandle) return hostHandle;
  logger.warn(`[ACU toast:${payload.kind}] ${payload.text}`);
}

/**
 * 启动即按已保存的主题与界面风格输出 token（自带配色的风格另补弹窗外观）：插件提示框等宿主浮层在面板打开前就会出现，
 * 不能等首次挂载才上色。面板挂载后由 theme store 订阅接管后续切换。
 */
export function applySavedThemeToHostSurfaces_ACU(): void {
  const logger = getUiLogger();
  try {
    applyPersistedThemeToHostSurfaces_ACU();
    // 自带配色的风格选「跟随系统」时，面板没打开过也要随系统明暗切换宿主浮层；只挂一次。
    // 面板挂载后它自己的监听同样按保存的偏好计算，两边结果一致。
    if (!stopHostSystemSchemeWatch_ACU) {
      stopHostSystemSchemeWatch_ACU = watchSystemColorScheme_ACU(getAcuHostWindow(), () => {
        try {
          applyPersistedThemeToHostSurfaces_ACU();
        } catch (error) {
          logger.warn('[ACU-V2] 系统明暗切换后应用主题失败:', error);
        }
      });
    }
  } catch (error) {
    logger.warn('[ACU-V2] 启动时应用主题失败，宿主浮层将使用默认配色:', error);
  }
}

let stopHostSystemSchemeWatch_ACU: (() => void) | null = null;

function applyPersistedThemeToHostSurfaces_ACU(): void {
  const theme = readPersistedEffectiveTheme_ACU(getAcuHostWindow());
  applyTheme(theme);
  applyHostStyleSkin_ACU(hostStyleSkinFor_ACU(theme));
}

export function bootstrapAcuV2(): void {
  const openSettings = async (pageId?: string): Promise<boolean> => {
    const ok = await openAcuV2Shell_ACU();
    if (ok && pageId) {
      const pinia = getAcuV2PiniaForBridge();
      if (pinia) {
        const { useRouterStore } = await import('../stores/router-store');
        useRouterStore(pinia).setActivePage(pageId);
      }
    }
    return ok;
  };
  const openVisualizer = () => openVisualizerSurface_ACU({ source: 'external-api' });

  const bridge = getUiBridge();
  if (bridge) {
    bridge.surfaceRegistry.register({
      openSettings,
      openVisualizer,
      refreshVisualizer: requestVisualizerExternalRefresh_ACU,
      isVisualizerActive: isVisualizerSurfaceActive_ACU,
      showToast: showAcuV2Toast_ACU,
    });
    // Route ALL runtime notices (plot progression, recall, auto-fill,
    // optimization, agent worldbook, completion compat) through the unified
    // themed toast channel so "静默提示框" and host skins work consistently.
    bridge.runtime.setNoticeHandler?.((level, message, title, options) => {
      return showAcuV2Toast_ACU({
        kind: level,
        text: message,
        title,
        ...(options?.category !== undefined ? { category: options.category } : {}),
        ...(options?.muteable !== undefined ? { muteable: options.muteable } : {}),
        ...(options?.durationMs !== undefined ? { durationMs: options.durationMs } : {}),
        ...(options?.persistent !== undefined ? { persistent: options.persistent } : {}),
        ...(options?.action !== undefined ? { action: options.action } : {}),
      });
    });
    // Propagate the real boolean result (panel blocked by the close guard
    // / mount failure must surface as `false`, not a swallowed
    // `Promise<void>` that callers above us read as unconditional success).
    // The holder type still advertises `void`, so the boolean-returning
    // launchers are asserted to it; the runtime value passes through.
    type UiLauncherHooksParam = Parameters<typeof bridge.runtime.setUiLauncherHooks>[0];
    const openVisualizerHook = (async (): Promise<boolean> => openVisualizer()) as unknown as NonNullable<UiLauncherHooksParam['openVisualizer']>;
    const openSettingsHook = (async (pageId?: string): Promise<boolean> => openSettings(pageId)) as unknown as NonNullable<UiLauncherHooksParam['openSettings']>;
    bridge.runtime.setUiLauncherHooks({
      openVisualizer: openVisualizerHook,
      openSettings: openSettingsHook,
    });
  }

  installAutoCardUpdaterV2Api_ACU();
  registerAcuV2MenuButton();
}
