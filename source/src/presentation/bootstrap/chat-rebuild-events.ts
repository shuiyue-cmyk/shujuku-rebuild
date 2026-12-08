import { logWarn_ACU } from '../../shared/utils';

const listeners = new Set<() => void>();

export function onChatRebuildSettled_ACU(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifyChatRebuildSettled_ACU(): void {
  for (const listener of [...listeners]) {
    try { listener(); } catch (error) { logWarn_ACU('[切聊] 刷新面板失败：', error); }
  }
}
