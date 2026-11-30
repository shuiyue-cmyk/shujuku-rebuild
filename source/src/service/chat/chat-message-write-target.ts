import { getChatArray_ACU } from '../../data/gateways/chat-gateway';
import { currentChatFileIdentifier_ACU } from '../runtime/state-manager';
import { stripMvuUpdateBlocks_ACU } from '../../shared/text-optimization';

export interface ChatMessageWriteTarget_ACU {
  messageIndex: number;
  message: unknown;
  messageId: unknown;
  swipeId: unknown;
  mes: unknown;
  chatIdentity: string;
}

export const CHAT_MESSAGE_TARGET_CHANGED_MESSAGE_ACU = '正文优化期间该楼层已被滑动、删除或修改，或已切换聊天；本次优化结果已丢弃，没有写回。';

export function captureChatMessageWriteTarget_ACU(messageIndex: number): ChatMessageWriteTarget_ACU | null {
  const message = getChatArray_ACU()?.[messageIndex];
  if (!message || typeof message !== 'object') return null;
  return {
    messageIndex,
    message,
    messageId: message.message_id,
    swipeId: message.swipe_id,
    mes: message.mes,
    chatIdentity: String(currentChatFileIdentifier_ACU || ''),
  };
}

export function isChatMessageWriteTargetCurrent_ACU(target: ChatMessageWriteTarget_ACU | null | undefined): boolean {
  if (!target) return false;
  const message = getChatArray_ACU()?.[target.messageIndex];
  return !!message
    && message === target.message
    && message.message_id === target.messageId
    && message.swipe_id === target.swipeId
    && message.mes === target.mes
    && String(currentChatFileIdentifier_ACU || '') === target.chatIdentity;
}

export function findAppendedTailSinceCapture_ACU(target: ChatMessageWriteTarget_ACU | null | undefined): string | null {
  if (!target || typeof target.mes !== 'string') return null;
  const message = getChatArray_ACU()?.[target.messageIndex];
  if (!message
    || message !== target.message
    || message.message_id !== target.messageId
    || message.swipe_id !== target.swipeId
    || String(currentChatFileIdentifier_ACU || '') !== target.chatIdentity) return null;
  const current = message.mes;
  const base = target.mes.trimEnd();
  if (typeof current !== 'string' || !base || current.length <= base.length || !current.startsWith(base)) return null;
  const tail = current.slice(base.length);
  if (!/^\s/.test(tail) || !tail.trim()) return null;
  return stripMvuUpdateBlocks_ACU(tail) === '' ? tail : null;
}
