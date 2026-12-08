import { SillyTavern_API_ACU } from '../../shared/host-api';
import { cleanChatName_ACU } from '../../shared/utils';
import {
  fetchCharacterChatNames_ACU,
  getLastCharacterChatSaveAttempt_ACU,
  getOpenCharacterChatAvatar_ACU,
} from '../../data/gateways/chat-gateway';

export interface CharacterChatRef_ACU {
  avatar: string;
  name: string;
}

const DELETION_EVENT_WINDOW_MS_ACU = 5000;
let openChat_ACU: CharacterChatRef_ACU | null = null;
let closedChat_ACU: (CharacterChatRef_ACU & { at: number }) | null = null;

export function initializeChatDeletionGuard_ACU(): void {
  const avatar = getOpenCharacterChatAvatar_ACU();
  const name = String(SillyTavern_API_ACU?.chatId ?? '').trim();
  openChat_ACU = avatar && name ? { avatar, name: cleanChatName_ACU(name) } : null;
}

export function noteChatSwitchForDeletionGuard_ACU(): void {
  const previous = openChat_ACU;
  const sameCharacter = previous && getOpenCharacterChatAvatar_ACU() === previous.avatar;
  closedChat_ACU = sameCharacter ? { ...previous, at: Date.now() } : null;
  initializeChatDeletionGuard_ACU();
}

export function takeDeletedOpenChatCandidate_ACU(deletedChatName: string): CharacterChatRef_ACU | null {
  const closed = closedChat_ACU;
  const save = getLastCharacterChatSaveAttempt_ACU();
  if (!closed || getOpenCharacterChatAvatar_ACU() !== closed.avatar || !deletedChatName
      || closed.name !== cleanChatName_ACU(deletedChatName)
      || Date.now() - closed.at > DELETION_EVENT_WINDOW_MS_ACU
      || !save || save.avatar !== closed.avatar || save.name !== closed.name
      || Math.abs(save.at - closed.at) > DELETION_EVENT_WINDOW_MS_ACU) return null;
  closedChat_ACU = null;
  return { avatar: closed.avatar, name: closed.name };
}

export async function checkDeletedChatResurrection_ACU(chat: CharacterChatRef_ACU): Promise<'present' | 'absent' | 'unknown'> {
  // CHAT_DELETED 只带文件名，无法区分被写回、同名新建或导入的文件。
  const names = await fetchCharacterChatNames_ACU(chat.avatar);
  return names ? (names.has(chat.name) ? 'present' : 'absent') : 'unknown';
}
