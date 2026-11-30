import { registerUiSurface_ACU, showHostToast_ACU, type UiToastPayload_ACU } from '../../shared/ui-surface-registry';
import { logWarn_ACU } from '../../shared/utils';
import { registerAcuV2MenuButton } from './menu-button';
import { getAcuV2PiniaForBridge } from './mount';
import { useRootShellStore } from '../stores/root-shell-store';
import { useToastStore } from '../stores/toast-store';
import { hostSkinSchemeFor_ACU, readPersistedEffectiveTheme_ACU, watchSystemColorScheme_ACU } from '../theme/effective-theme';
import { applyHostClaudeSkin } from '../theme/host-claude-skin';
import { getAcuHostWindow } from './host-document';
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

function showAcuV2Toast_ACU(payload: UiToastPayload_ACU): void {
  try {
    const pinia = getAcuV2PiniaForBridge();
    if (pinia) {
      const shell = useRootShellStore(pinia);
      if (shell.isOpen) {
        useToastStore(pinia).notify(payload.kind, payload.text, {
          muteable: false,
          ...(payload.action ? {
            action: {
              label: payload.action.label,
              onClick: payload.action.onClick,
            },
          } : {}),
        });
        return;
      }
    }
  } catch (error) {
    logWarn_ACU('[ACU-V2] toast-store 通道不可用，回退酒馆页面提示框:', error);
  }
  if (showHostToast_ACU(payload)) return;
  logWarn_ACU(`[ACU toast:${payload.kind}] ${payload.text}`);
}

export function applySavedThemeToHostSurfaces_ACU(): void {
  try {
    applyPersistedThemeToHostSurfaces_ACU();
    if (!stopHostSystemSchemeWatch_ACU) {
      stopHostSystemSchemeWatch_ACU = watchSystemColorScheme_ACU(getAcuHostWindow(), () => {
        try {
          applyPersistedThemeToHostSurfaces_ACU();
        } catch (error) {
          logWarn_ACU('[ACU-V2] 系统明暗切换后应用主题失败:', error);
        }
      });
    }
  } catch (error) {
    logWarn_ACU('[ACU-V2] 启动时应用主题失败，宿主浮层将使用默认配色:', error);
  }
}

let stopHostSystemSchemeWatch_ACU: (() => void) | null = null;

function applyPersistedThemeToHostSurfaces_ACU(): void {
  const theme = readPersistedEffectiveTheme_ACU(getAcuHostWindow());
  applyTheme(theme);
  applyHostClaudeSkin(hostSkinSchemeFor_ACU(theme));
}

export function bootstrapAcuV2(): void {
  registerUiSurface_ACU({
    openSettings: openAcuV2Shell_ACU,
    openVisualizer: () => openVisualizerSurface_ACU({ source: 'external-api' }),
    refreshVisualizer: requestVisualizerExternalRefresh_ACU,
    isVisualizerActive: isVisualizerSurfaceActive_ACU,
    showToast: showAcuV2Toast_ACU,
  });
  installAutoCardUpdaterV2Api_ACU();
  registerAcuV2MenuButton();
}
