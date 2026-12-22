/**
 * useChatChangedListener — 订阅酒馆 CHAT_CHANGED 事件，驱动 v2 store/composable 刷新
 *
 * 根因：settings_ACU / currentChatFileIdentifier_ACU 是普通 JS 变量，
 * 被旧 init.ts 的 CHAT_CHANGED 回调更新后，Vue 无法感知变化。
 * 宿主切聊事件立即取消旧弹窗，插件重建结束后再刷新 store 和页面计数。
 */
import { onBeforeUnmount, ref, watch, type Ref } from 'vue';
import { currentChatFileIdentifier_ACU } from '../../services/ui-bridge/runtime-settings-bridge';
import { SillyTavern_API_ACU } from '../../services/ui-bridge/core-bridge';
import { cleanChatName_ACU, logDebug_ACU, logWarn_ACU } from '../../services/ui-bridge/core-bridge';
import { useDialogStore } from '../stores/dialog-store';
import { useApiPresetStore } from '../stores/api-preset-store';
import { usePlotPresetStore } from '../stores/plot-preset-store';
import { onChatRebuildSettled_ACU } from '../../services/ui-bridge/runtime-settings-bridge';

/** 模块级响应式计数器，每次聊天重建完成后递增。 */
const chatChangedTick = ref(0);

/**
 * 当前聊天内楼层被删除 / 重新生成（swipe）后 +1。
 * 与聊天切换分开计数：切聊天要重建整套 store，楼层变动只需要按楼层锚定的数据重读一遍。
 */
const chatMutationTick = ref(0);

/** 楼层删除会连发事件（批量删除、regenerate 先删后生成），短窗口聚合成一次刷新。 */
const CHAT_MUTATION_DEBOUNCE_MS = 300;

/** 页面级 composable 可 watch 此 ref 来响应聊天切换。 */
export function useChatChangedTick(): Ref<number> {
  return chatChangedTick;
}

/**
 * 聊天切换 tick 的按页守卫版 watch：同聊天重复触发直接跳过，各页 refreshAll 不再空刷。
 * 首次恒放行（lastKey 初始空串）；chatKey 为空（未加载聊天）时只放行一次，后续同空跳过。
 */
export function watchChatChanged_ACU(cb: () => void): void {
  const lastKey = ref<string | null>(null);
  watch(useChatChangedTick(), () => {
    const key = String(currentChatFileIdentifier_ACU || '').trim();
    if (lastKey.value !== null && key === lastKey.value) return;
    lastKey.value = key;
    cb();
  });
}

/** 页面级 composable 可 watch 此 ref 来响应当前聊天内的楼层删除 / swipe。 */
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
    logDebug_ACU(`[ACU-V2] CHAT_CHANGED 收到: "${chatFileName}"，等待聊天重建完成`);
    // 先取消旧会话的未决弹窗，避免在重建期间确认旧操作。
    try {
      useDialogStore().cancelForChatChange(cleanChatName_ACU(String(chatFileName || '')));
    } catch (e) {
      logWarn_ACU('[ACU-V2] CHAT_CHANGED 取消旧聊天弹窗异常', e);
    }
  }

  const unsubscribeRebuild = onChatRebuildSettled_ACU(() => {
    try {
      usePlotPresetStore().refreshFromSettings();
      useApiPresetStore().refreshFromSettings();
    } catch (e) {
      logWarn_ACU('[ACU-V2] CHAT_CHANGED 刷新 store 异常', e);
    }
    chatChangedTick.value++;
  });

  eventSource.on(eventTypes.CHAT_CHANGED, onChatChanged);
  for (const eventName of mutationEventNames) eventSource.on(eventName, onChatMutated);

  onBeforeUnmount(() => {
    unsubscribeRebuild();
    if (mutationTimer) clearTimeout(mutationTimer);
    try {
      eventSource.removeListener(eventTypes.CHAT_CHANGED, onChatChanged);
      for (const eventName of mutationEventNames) eventSource.removeListener(eventName, onChatMutated);
    } catch { /* ignore */ }
  });
}
