/**
 * Character host gateway.
 *
 * Reads the current character card, user identity, and character-bound
 * worldbooks from `SillyTavern.getContext()`. Missing host context or partial
 * fields resolve to null/empty defaults (user name falls back to `用户`).
 */

import type { HostCharacter, HostContext } from '../../core/types/host';

export type HostContextGetter = () => HostContext | undefined;

export interface CharacterGateway {
  getCurrentCharacter(): HostCharacter | null;
  /** Normalized character index as a string (legacy scope-key form), or null. */
  getCurrentCharacterId(): string | null;
  getCurrentCharacterName(): string;
  /** Host user name; falls back to `用户` when unavailable. */
  getUserName(): string;
  getCharacterAvatar(): string | null;
  /** Primary bound worldbook (`data.extensions.world`), or null. */
  getCharacterPrimaryWorldbook(): string | null;
  /** Extra worldbooks from host character lore keyed by avatar basename (`extraBooks`). */
  getCharacterExtraWorldbooks(): string[];
}

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as UnknownRecord) : undefined;
}

function defaultHostContextGetter(): HostContext | undefined {
  try {
    return (globalThis as { SillyTavern?: { getContext?: () => HostContext | undefined } })
      .SillyTavern?.getContext?.();
  } catch {
    return undefined;
  }
}

function readContext(getContext: HostContextGetter): HostContext | undefined {
  try {
    const context = getContext();
    return context && typeof context === 'object' && !Array.isArray(context) ? context : undefined;
  } catch {
    return undefined;
  }
}

function normalizeCharacterId(value: unknown): string | null {
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const normalized = String(value).trim();
  if (!normalized) return null;
  const lower = normalized.toLowerCase();
  return lower === 'null' || lower === 'undefined' ? null : normalized;
}

function readCharacterId(context: HostContext): string | null {
  return normalizeCharacterId(context.characterId) ?? normalizeCharacterId(context.this_chid);
}

function resolveCharacter(context: HostContext): HostCharacter | null {
  const characterId = readCharacterId(context);
  if (characterId === null || !Array.isArray(context.characters)) return null;
  const index = Number(characterId);
  if (!Number.isInteger(index) || index < 0) return null;
  const character = context.characters[index];
  return character && typeof character === 'object' && !Array.isArray(character) ? character : null;
}

function readCharacterName(context: HostContext): string {
  const character = resolveCharacter(context);
  if (typeof character?.name === 'string' && character.name.trim()) return character.name;
  const cardName = character?.data?.name;
  if (typeof cardName === 'string' && cardName.trim()) return cardName;
  return typeof context.name2 === 'string' ? context.name2 : '';
}

function readUserName(context: HostContext | undefined): string {
  const userName = context?.name1;
  return typeof userName === 'string' && userName.trim() ? userName : '用户';
}

function readCharacterAvatar(context: HostContext): string | null {
  const avatar = resolveCharacter(context)?.avatar;
  return typeof avatar === 'string' && avatar.trim() ? avatar : null;
}

function readExtensionWorld(extensions: unknown): string | null {
  const world = asRecord(extensions)?.world;
  return typeof world === 'string' && world.trim() ? world : null;
}

function readPrimaryWorldbook(context: HostContext): string | null {
  const character = resolveCharacter(context);
  if (!character) return null;
  return readExtensionWorld(character.data?.extensions) ?? readExtensionWorld(character.extensions);
}

/**
 * TauriTavern's live `world_info.charLore` is not part of `getContext()`, so
 * hosts that expose it decorate the context under one of the legacy settings
 * locations below; absent exposure degrades to an empty list.
 */
function readCharacterLore(context: HostContext): unknown[] {
  const contextRecord = context as UnknownRecord;
  const candidates: unknown[] = [
    asRecord(asRecord(context.powerUserSettings)?.world_info)?.charLore,
    asRecord(asRecord(contextRecord.worldInfoSettings)?.world_info)?.charLore,
    asRecord(asRecord(contextRecord.world_info_settings)?.world_info)?.charLore,
    asRecord(contextRecord.world_info)?.charLore,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

function readExtraWorldbooks(context: HostContext): string[] {
  const character = resolveCharacter(context);
  const avatar = typeof character?.avatar === 'string' ? character.avatar : '';
  if (!character || !avatar) return [];
  const avatarKey = avatar.replace(/\.[^/.]+$/, '');
  if (!avatarKey) return [];

  const entry = readCharacterLore(context).find(item => asRecord(item)?.name === avatarKey);
  const extraBooks = asRecord(entry)?.extraBooks;
  if (!Array.isArray(extraBooks)) return [];

  const result: string[] = [];
  for (const book of extraBooks) {
    if (typeof book !== 'string' || !book.trim()) continue;
    if (!result.includes(book)) result.push(book);
  }
  return result;
}

export function createCharacterGateway(getContext: HostContextGetter = defaultHostContextGetter): CharacterGateway {
  const read = (): HostContext | undefined => readContext(getContext);

  return {
    getCurrentCharacter(): HostCharacter | null {
      const context = read();
      return context ? resolveCharacter(context) : null;
    },

    getCurrentCharacterId(): string | null {
      const context = read();
      return context ? readCharacterId(context) : null;
    },

    getCurrentCharacterName(): string {
      const context = read();
      return context ? readCharacterName(context) : '';
    },

    getUserName(): string {
      return readUserName(read());
    },

    getCharacterAvatar(): string | null {
      const context = read();
      return context ? readCharacterAvatar(context) : null;
    },

    getCharacterPrimaryWorldbook(): string | null {
      const context = read();
      return context ? readPrimaryWorldbook(context) : null;
    },

    getCharacterExtraWorldbooks(): string[] {
      const context = read();
      return context ? readExtraWorldbooks(context) : [];
    },
  };
}

const defaultCharacterGateway = createCharacterGateway();

export function getCurrentCharacter(): HostCharacter | null {
  return defaultCharacterGateway.getCurrentCharacter();
}

export function getCurrentCharacterId(): string | null {
  return defaultCharacterGateway.getCurrentCharacterId();
}

export function getCurrentCharacterName(): string {
  return defaultCharacterGateway.getCurrentCharacterName();
}

export function getUserName(): string {
  return defaultCharacterGateway.getUserName();
}

export function getCharacterAvatar(): string | null {
  return defaultCharacterGateway.getCharacterAvatar();
}

export function getCharacterPrimaryWorldbook(): string | null {
  return defaultCharacterGateway.getCharacterPrimaryWorldbook();
}

export function getCharacterExtraWorldbooks(): string[] {
  return defaultCharacterGateway.getCharacterExtraWorldbooks();
}
