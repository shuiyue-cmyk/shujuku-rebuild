/**
 * Snapshot of the active chat/isolation scope captured before opening a
 * destructive confirmation dialog, verified again before executing the action.
 */
import { getUiBridge } from '../../ui-bridge/runtime-context';

export interface ChatActionScope_ACU {
  chatIdentity: string;
  isolationKey: string;
}

export const CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU = '确认期间当前聊天或隔离标识已切换，本次操作未执行；请在当前聊天重新操作。';

function readScope(): ChatActionScope_ACU {
  const bridge = getUiBridge();
  if (!bridge) {
    return { chatIdentity: '', isolationKey: '' };
  }
  return {
    chatIdentity: String(bridge.runtime.services.host.getChatId() ?? ''),
    isolationKey: String(bridge.runtime.services.settings.getActiveIsolationCode() ?? ''),
  };
}

export function captureChatActionScope_ACU(): ChatActionScope_ACU {
  return readScope();
}

export function isChatActionScopeCurrent_ACU(scope: ChatActionScope_ACU | null | undefined): boolean {
  if (!scope) return true;
  const current = readScope();
  return current.chatIdentity === scope.chatIdentity
    && current.isolationKey === scope.isolationKey;
}
