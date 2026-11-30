import { refreshMergedDataAndNotify_ACU } from '../../service/worldbook/pipeline';
import { topLevelWindow_ACU } from '../../shared/env';
import { getUiSurface_ACU } from '../../shared/ui-surface-registry';
import { logDebug_ACU } from '../../shared/utils';

const FRONTEND_READBACK_WAIT_MS_ACU = 800;

export async function refreshMergedDataAndNotifyWithUI_ACU(
    { skipNotify = false, notifyMeta, skipReadbackWait = false }: { skipNotify?: boolean; notifyMeta?: { persisted?: boolean }; skipReadbackWait?: boolean } = {},
) {
    const result = await refreshMergedDataAndNotify_ACU();

    let didNotifyFrontend = false;
    try {
        if (!skipNotify && (topLevelWindow_ACU as any).AutoCardUpdaterAPI) {
            (topLevelWindow_ACU as any).AutoCardUpdaterAPI._notifyTableUpdate(notifyMeta);
            didNotifyFrontend = true;
            logDebug_ACU('Notified frontend to refresh UI after data merge.');
        } else if (skipNotify) {
            logDebug_ACU('Skipped frontend table update notification after data merge.');
        }
    } catch (_) {}

    const visualizerActive = getUiSurface_ACU()?.isVisualizerActive?.() === true;
    if (visualizerActive) {
        setTimeout(() => {
            try {
                const surface = getUiSurface_ACU();
                if (surface) {
                    void surface.refreshVisualizer().catch((error: unknown) => {
                        logDebug_ACU('V2 visualizer refresh rejected:', error);
                    });
                }
            } catch (error) {
                logDebug_ACU('Failed to request V2 visualizer refresh:', error);
            }
        }, 200);
    } else {
        logDebug_ACU('Skipped V2 visualizer refresh: surface inactive or not registered.');
    }

    if (didNotifyFrontend && !skipReadbackWait) {
        await new Promise(resolve => setTimeout(resolve, FRONTEND_READBACK_WAIT_MS_ACU));
    }

    return result;
}

export function refreshPresetUIAfterSwitch_ACU() {
    try {
        const surface = getUiSurface_ACU();
        if (surface) {
            void surface.refreshVisualizer().catch((error: unknown) => {
                logDebug_ACU('[refreshPresetUI] V2 可视化编辑器刷新被拒绝:', error);
            });
        }
    } catch (error) {
        logDebug_ACU('[refreshPresetUI] V2 可视化编辑器刷新失败:', error);
    }
}
