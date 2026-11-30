import { SillyTavern_API_ACU } from '../../shared/host-api';
import { deleteCharacterChatFile_ACU, fetchCharacterChatNames_ACU } from '../../data/gateways/chat-gateway';

export interface CharacterChatRef_ACU {
  avatar: string;
  name: string;
}

export type DeletedChatResurrectionOutcome_ACU = 'absent' | 'redeleted' | 'reopened' | 'delete_failed' | 'unknown';

const DELETION_FOLLOWS_SWITCH_WITHIN_MS_ACU = 30_000;

let openChat_ACU: CharacterChatRef_ACU | null = null;
let closedChat_ACU: (CharacterChatRef_ACU & { at: number }) | null = null;

function readOpenCharacterChat_ACU(): CharacterChatRef_ACU | null {
  const api = SillyTavern_API_ACU;
  if (api.groupId) return null;
  const avatar = api.characters?.[Number(api.characterId)]?.avatar;
  const name = api.chatId;
  return avatar && name ? { avatar: String(avatar), name: String(name) } : null;
}

export function noteChatSwitchForDeletionGuard_ACU(): void {
  closedChat_ACU = openChat_ACU ? { ...openChat_ACU, at: Date.now() } : null;
  openChat_ACU = readOpenCharacterChat_ACU();
}

export function takeDeletedOpenChatCandidate_ACU(deletedChatName: string): CharacterChatRef_ACU | null {
  const closed = closedChat_ACU;
  closedChat_ACU = null;
  if (!closed || closed.name !== deletedChatName || Date.now() - closed.at > DELETION_FOLLOWS_SWITCH_WITHIN_MS_ACU) return null;
  return { avatar: closed.avatar, name: closed.name };
}

export async function redeleteResurrectedChat_ACU(chat: CharacterChatRef_ACU): Promise<DeletedChatResurrectionOutcome_ACU> {
  const names = await fetchCharacterChatNames_ACU(chat.avatar);
  if (!names) return 'unknown';
  if (!names.has(chat.name)) return 'absent';
  const open = readOpenCharacterChat_ACU();
  if (open?.avatar === chat.avatar && open.name === chat.name) return 'reopened';
  return (await deleteCharacterChatFile_ACU(chat.avatar, chat.name)) ? 'redeleted' : 'delete_failed';
}
