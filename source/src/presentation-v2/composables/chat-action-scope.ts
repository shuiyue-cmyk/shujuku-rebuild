import { currentChatFileIdentifier_ACU, getCurrentIsolationKey_ACU } from '../../service/runtime/state-manager';

export interface ChatActionScope_ACU {
  chatIdentity: string;
  isolationKey: string;
}

export const CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU = '确认期间当前聊天或隔离标识已切换，本次操作未执行；请在当前聊天重新操作。';

export function captureChatActionScope_ACU(): ChatActionScope_ACU {
  return {
    chatIdentity: String(currentChatFileIdentifier_ACU || ''),
    isolationKey: String(getCurrentIsolationKey_ACU() || ''),
  };
}

export function isChatActionScopeCurrent_ACU(scope: ChatActionScope_ACU | null | undefined): boolean {
  if (!scope) return true;
  return String(currentChatFileIdentifier_ACU || '') === scope.chatIdentity
    && String(getCurrentIsolationKey_ACU() || '') === scope.isolationKey;
}
