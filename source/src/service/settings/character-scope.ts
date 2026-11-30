import { getCurrentCharacterCardKey_ACU } from '../../data/gateways/host-state-gateway';
import { currentChatFileIdentifier_ACU } from '../runtime/state-manager';

export const CHARACTER_SCOPE_DEFAULT_KEY_ACU = 'default';

export interface CharacterScope_ACU {
  key: string;
  reliable: boolean;
}

export function getLegacyChatScopeKey_ACU(): string {
  return currentChatFileIdentifier_ACU || CHARACTER_SCOPE_DEFAULT_KEY_ACU;
}

export function resolveCurrentCharacterScope_ACU(): CharacterScope_ACU {
  const cardKey = getCurrentCharacterCardKey_ACU();
  if (cardKey) return { key: cardKey, reliable: true };
  return { key: getLegacyChatScopeKey_ACU(), reliable: false };
}

export function getCurrentCharacterScopeKey_ACU(): string {
  return resolveCurrentCharacterScope_ACU().key;
}
