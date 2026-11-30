import { onBeforeUnmount, ref, watch, type Ref } from 'vue';
import { currentChatFileIdentifier_ACU } from '../../service/runtime/state-manager';
import { SillyTavern_API_ACU } from '../../shared/host-api';
import { cleanChatName_ACU, logDebug_ACU, logWarn_ACU } from '../../shared/utils';
import { useDialogStore } from '../stores/dialog-store';
import { useApiPresetStore } from '../stores/api-preset-store';
import { usePlotPresetStore } from '../stores/plot-preset-store';

const chatChangedTick = ref(0);

const chatMutationTick = ref(0);

const CHAT_MUTATION_DEBOUNCE_MS = 300;

export function useChatChangedTick(): Ref<number> {
  return chatChangedTick;
}

export function watchChatChanged_ACU(cb: () => void): void {
  const lastKey = ref<string | null>(null);
  watch(useChatChangedTick(), () => {
    const key = String(currentChatFileIdentifier_ACU || '').trim();
    if (lastKey.value !== null && key === lastKey.value) return;
    lastKey.value = key;
    cb();
  });
}

export function useChatMutationTick(): Ref<number> {
  return chatMutationTick;
}

export function useChatChangedListener(): void {
  const eventSource = SillyTavern_API_ACU?.eventSource;
  const eventTypes = SillyTavern_API_ACU?.eventTypes;

  if (!eventSource || !eventTypes?.CHAT_CHANGED) {
    logWarn_ACU('[ACU-V2] useChatChangedListener: eventSource 不可用，跳过订阅');
    return;
  }

  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let mutationTimer: ReturnType<typeof setTimeout> | null = null;

  function onChatMutated(): void {
    if (mutationTimer) clearTimeout(mutationTimer);
    mutationTimer = setTimeout(() => {
      mutationTimer = null;
      chatMutationTick.value++;
    }, CHAT_MUTATION_DEBOUNCE_MS);
  }

  const mutationEventNames = (['MESSAGE_DELETED', 'MESSAGE_SWIPED'] as const)
    .map(name => (eventTypes as Record<string, string | undefined>)[name])
    .filter((name): name is string => typeof name === 'string' && name.length > 0);

  function onChatChanged(chatFileName: string): void {
    logDebug_ACU(`[ACU-V2] CHAT_CHANGED 收到: "${chatFileName}"，将延迟刷新 v2 store`);
    try {
      useDialogStore().cancelForChatChange(cleanChatName_ACU(String(chatFileName || '')));
    } catch (e) {
      logWarn_ACU('[ACU-V2] CHAT_CHANGED 取消旧聊天弹窗异常', e);
    }

    if (pendingTimer) clearTimeout(pendingTimer);

    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      logDebug_ACU('[ACU-V2] CHAT_CHANGED 延迟刷新开始');
      try {
        usePlotPresetStore().refreshFromSettings();
        useApiPresetStore().refreshFromSettings();
      } catch (e) {
        logWarn_ACU('[ACU-V2] CHAT_CHANGED 刷新 store 异常', e);
      }
      chatChangedTick.value++;
    }, 1500);
  }

  eventSource.on(eventTypes.CHAT_CHANGED, onChatChanged);
  for (const eventName of mutationEventNames) eventSource.on(eventName, onChatMutated);

  onBeforeUnmount(() => {
    if (pendingTimer) clearTimeout(pendingTimer);
    if (mutationTimer) clearTimeout(mutationTimer);
    try {
      eventSource.removeListener(eventTypes.CHAT_CHANGED, onChatChanged);
      for (const eventName of mutationEventNames) eventSource.removeListener(eventName, onChatMutated);
    } catch {  }
  });
}
