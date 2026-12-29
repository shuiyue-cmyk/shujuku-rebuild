import { subscribe, subscribeToClear } from '../../shared/log-buffer';
import { SillyTavern_API_ACU } from '../../shared/host-api';
import { logDebug_ACU, logError_ACU, logWarn_ACU } from '../../shared/utils';
import { applyTemplateScopeForCurrentChat_ACU, loadSettings_ACU } from '../../service/settings/settings-service';
import { onTableFillRunEnded_ACU } from '../../service/runtime/state-manager';
import { resetScriptStateForNewChat_ACU } from '../../service/worldbook/injection-engine-state';
import { loadAllChatMessages_ACU, refreshMergedDataAndNotify_ACU } from '../../service/worldbook/pipeline';
import { isSqliteMode } from '../../service/table/storage-mode';
import { reloadStorageProvider } from '../../service/table/table-storage-strategy';
import { getFrontendHostWindow } from '../host/host-document';

export type FrontendLifecycleListener = (reason: 'chat_changed' | 'generation_ended' | 'fill_ended' | 'logs_changed' | 'manual') => void;

const listeners = new Set<FrontendLifecycleListener>();
let installed = false;
let chatChangeEpoch = 0;
let teardownFns: Array<() => void> = [];
let logRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let onChatSwitchAbort: (() => void) | null = null;

export function setFrontendChatSwitchAbortHandler(handler: (() => void) | null): void {
  onChatSwitchAbort = handler;
}

export function subscribeFrontendLifecycle(listener: FrontendLifecycleListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notify(reason: 'chat_changed' | 'generation_ended' | 'fill_ended' | 'logs_changed' | 'manual'): void {
  for (const fn of [...listeners]) {
    try { fn(reason); } catch (error) { logWarn_ACU('[新前端生命周期] 订阅回调异常:', error); }
  }
}

function scheduleLogNotify(): void {
  if (logRefreshTimer) return;
  logRefreshTimer = setTimeout(() => {
    logRefreshTimer = null;
    notify('logs_changed');
  }, 250);
}

async function handleChatChanged(chatId: string): Promise<void> {
  const epoch = ++chatChangeEpoch;
  try {
    onChatSwitchAbort?.();
  } catch { /* ignore */ }
  const normalizedChatId = String(chatId || '').trim();
  if (!normalizedChatId) {
    notify('chat_changed');
    return;
  }
  try {
    await resetScriptStateForNewChat_ACU(normalizedChatId, { reason: 'chat_changed' });
    if (epoch !== chatChangeEpoch) return;
    await loadAllChatMessages_ACU();
    if (epoch !== chatChangeEpoch) return;
    applyTemplateScopeForCurrentChat_ACU();
    await refreshMergedDataAndNotify_ACU();
    if (epoch !== chatChangeEpoch) return;
    if (isSqliteMode()) {
      await reloadStorageProvider().catch((): null => null);
    }
    if (epoch !== chatChangeEpoch) return;
    logDebug_ACU(`[新前端生命周期] 聊天切换重建完成: ${normalizedChatId}`);
  } catch (error) {
    logError_ACU('[新前端生命周期] 聊天切换重建失败:', error);
  } finally {
    if (epoch === chatChangeEpoch) notify('chat_changed');
  }
}

/**
 * 安装独立前端的宿主事件与运行时监听（幂等）。
 * 面板关闭时后台监听继续运行；重复调用不会重复注册。
 */
export function installFrontendHostLifecycle(): boolean {
  if (installed) return false;
  installed = true;
  teardownFns = [];

  try {
    loadSettings_ACU();
  } catch (error) {
    logError_ACU('[新前端生命周期] 设置加载失败，保留只读恢复态:', error);
  }

  teardownFns.push(onTableFillRunEnded_ACU(() => notify('fill_ended')));
  teardownFns.push(subscribe(() => scheduleLogNotify()));
  teardownFns.push(subscribeToClear(() => scheduleLogNotify()));

  const win = (() => {
    try { return getFrontendHostWindow() as any; } catch { return null; }
  })();
  const api = SillyTavern_API_ACU || win?.SillyTavern?.getContext?.();
  const eventSource = api?.eventSource;
  const eventTypes = api?.eventTypes;

  if (eventSource && typeof eventSource.on === 'function' && eventTypes) {
    const bindEvent = (eventName: string | undefined, handler: (...args: any[]) => void) => {
      if (!eventName) return;
      eventSource.on(eventName, handler);
      teardownFns.push(() => {
        try { eventSource.removeListener?.(eventName, handler); } catch { /* ignore */ }
      });
    };

    bindEvent(eventTypes.CHAT_CHANGED, (chatId: string) => {
      void handleChatChanged(chatId);
    });
    bindEvent(eventTypes.GENERATION_ENDED, () => {
      notify('generation_ended');
    });
    bindEvent(eventTypes.APP_READY, () => {
      const currentChatId = String(api?.getCurrentChatId?.() || api?.chatId || '').trim();
      if (currentChatId) void handleChatChanged(currentChatId);
      else notify('manual');
    });
  }

  return true;
}

export function isFrontendHostLifecycleInstalled(): boolean {
  return installed;
}

export function disposeFrontendHostLifecycleForTests(): void {
  if (logRefreshTimer) {
    clearTimeout(logRefreshTimer);
    logRefreshTimer = null;
  }
  for (const fn of teardownFns) {
    try { fn(); } catch { /* ignore */ }
  }
  teardownFns = [];
  listeners.clear();
  onChatSwitchAbort = null;
  chatChangeEpoch = 0;
  installed = false;
}
