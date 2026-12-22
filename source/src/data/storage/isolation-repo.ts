/**
 * Isolation identity resolution & validation.
 *
 * Isolation codes are trimmed profile identifiers. `default` and any code whose
 * storage slot collides with `__default__` are reserved. On chat messages the
 * container key is the raw code (not URI-encoded) when isolation is enabled,
 * and the legacy Identity field is `TavernDB_ACU_Identity`.
 */

import {
  LEGACY_IDENTITY_KEY,
  MAX_ISOLATION_HISTORY,
  RESERVED_ISOLATION_CODE_MESSAGE,
  isReservedIsolationCode as isCoreReservedIsolationCode,
  normalizeIsolationCode,
} from '../../core/constants';
import type { ChatMessage, HostCharacter, HostContext } from '../../core/types/host';

export interface IsolationSettingsLike {
  dataIsolationEnabled?: boolean;
  dataIsolationCode?: string | null;
}

export interface IsolationConfig {
  enabled: boolean;
  /** Normalized isolation code (may be empty when disabled). */
  code: string;
  /** Message-container isolation key: the raw code when enabled, otherwise `''`. */
  key: string;
}

export interface IsolationCodeValidation {
  ok: boolean;
  code: string;
  reason?: 'reserved';
  message?: string;
}

export interface CharacterScope {
  key: string;
  /** `true` when the key came from the host character card/group identity. */
  reliable: boolean;
}

export const CHARACTER_SCOPE_DEFAULT_KEY = 'default';

export function normalizeIsolationKey(code: unknown): string {
  return normalizeIsolationCode(code);
}

export function validateIsolationCode(code: unknown): IsolationCodeValidation {
  const normalized = normalizeIsolationKey(code);
  if (isCoreReservedIsolationCode(normalized)) {
    return {
      ok: false,
      code: normalized,
      reason: 'reserved',
      message: RESERVED_ISOLATION_CODE_MESSAGE,
    };
  }
  return { ok: true, code: normalized };
}

export function isValidIsolationCode(code: unknown): boolean {
  return validateIsolationCode(code).ok;
}

export function resolveIsolationConfig(settings?: IsolationSettingsLike | null): IsolationConfig {
  const code = normalizeIsolationKey(settings?.dataIsolationCode);
  const enabled = Boolean(settings?.dataIsolationEnabled);
  return { enabled, code, key: enabled ? code : '' };
}

/** Profile-derived config: non-empty profile code means isolation is enabled. */
export function resolveIsolationConfigForCode(code: unknown): IsolationConfig {
  const normalized = normalizeIsolationKey(code);
  return { enabled: normalized !== '', code: normalized, key: normalized };
}

export function getCurrentIsolationKey(settings?: IsolationSettingsLike | null): string {
  return resolveIsolationConfig(settings).key;
}

function toIsolationConfig(input: IsolationConfig | IsolationSettingsLike | null | undefined): IsolationConfig {
  if (!input) return { enabled: false, code: '', key: '' };
  if ('key' in input && 'enabled' in input && 'code' in input) {
    const config = input as IsolationConfig;
    const code = normalizeIsolationKey(config.code);
    const enabled = Boolean(config.enabled);
    return { enabled, code, key: enabled ? code : '' };
  }
  return resolveIsolationConfig(input as IsolationSettingsLike);
}

// ── History ─────────────────────────────────────────────────────────────────

function resolveHistoryLimit(maxEntries: number): number {
  if (!Number.isFinite(maxEntries)) return MAX_ISOLATION_HISTORY;
  return Math.max(0, Math.floor(maxEntries));
}

export function normalizeIsolationHistory(
  list: unknown,
  maxEntries: number = MAX_ISOLATION_HISTORY,
): string[] {
  const limit = resolveHistoryLimit(maxEntries);
  const seen = new Set<string>();
  const cleaned: string[] = [];
  if (!Array.isArray(list) || limit === 0) return cleaned;
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    cleaned.push(trimmed);
    if (cleaned.length >= limit) break;
  }
  return cleaned;
}

export function addIsolationHistoryCode(
  history: unknown,
  code: unknown,
  maxEntries: number = MAX_ISOLATION_HISTORY,
): string[] {
  const limit = resolveHistoryLimit(maxEntries);
  const normalized = normalizeIsolationHistory(history, limit);
  const trimmed = normalizeIsolationKey(code);
  if (!trimmed) return normalized;
  return [trimmed, ...normalized.filter((item) => item !== trimmed)].slice(0, limit);
}

// ── Legacy message identity ─────────────────────────────────────────────────

function readLegacyIdentity(message: ChatMessage | Record<string, unknown> | null | undefined): unknown {
  if (!message) return undefined;
  return (message as Record<string, unknown>)[LEGACY_IDENTITY_KEY];
}

/**
 * Legacy match rule: enabled isolation requires `Identity === code`;
 * disabled isolation requires the Identity field to be absent/falsy.
 */
export function isLegacyMessageForIsolation(
  message: ChatMessage | Record<string, unknown> | null | undefined,
  configOrSettings: IsolationConfig | IsolationSettingsLike,
): boolean {
  const config = toIsolationConfig(configOrSettings);
  const identity = readLegacyIdentity(message);
  if (config.enabled) return identity === config.code;
  return !identity;
}

export function writeMessageIsolationIdentity(
  message: ChatMessage | Record<string, unknown> | null | undefined,
  configOrSettings: IsolationConfig | IsolationSettingsLike,
): void {
  if (!message) return;
  const config = toIsolationConfig(configOrSettings);
  const record = message as Record<string, unknown>;
  if (config.enabled) {
    record[LEGACY_IDENTITY_KEY] = config.code;
  } else {
    delete record[LEGACY_IDENTITY_KEY];
  }
}

// ── Chat / character scope resolution ───────────────────────────────────────

function readHostContext(): HostContext | undefined {
  try {
    const hostGlobal = globalThis as unknown as {
      SillyTavern?: { getContext?: () => HostContext | null | undefined };
    };
    const context = hostGlobal.SillyTavern?.getContext?.();
    return context ?? undefined;
  } catch {
    return undefined;
  }
}

function normalizeScopeId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const normalized = String(value).trim();
  if (!normalized || normalized.toLowerCase() === 'null' || normalized.toLowerCase() === 'undefined') {
    return null;
  }
  return normalized;
}

function resolveCurrentCharacter(context: HostContext): HostCharacter | undefined {
  const characters = Array.isArray(context.characters) ? context.characters : [];
  const candidateId = context.characterId;
  const rawId = candidateId !== undefined && candidateId !== null && candidateId !== ''
    ? candidateId
    : context.this_chid;
  if (rawId === undefined || rawId === null || rawId === '') return undefined;
  const numericId = Number(rawId);
  if (Number.isInteger(numericId) && numericId >= 0 && numericId < characters.length) {
    return characters[numericId];
  }
  return (characters as unknown as Record<string, HostCharacter | undefined>)[String(rawId)];
}

/**
 * Character-card scope key: group → `group:<id>`, avatar → `char:<avatar>`,
 * name → `charname:<name>`, otherwise the chat file identifier (unreliable) or
 * `default`.
 */
export function resolveCharacterScope(context?: HostContext | null): CharacterScope {
  const ctx = context ?? readHostContext();
  try {
    if (ctx) {
      const groupId = normalizeScopeId(ctx.groupId);
      if (groupId) return { key: `group:${groupId}`, reliable: true };

      const character = resolveCurrentCharacter(ctx);
      const avatar = String(character?.avatar || '').trim();
      if (avatar) return { key: `char:${avatar}`, reliable: true };

      const name = String(character?.name || character?.data?.name || '').trim();
      if (name) return { key: `charname:${name}`, reliable: true };

      let liveChatId: unknown;
      try {
        liveChatId = ctx.getCurrentChatId?.();
      } catch {
        liveChatId = undefined;
      }
      const chatId = normalizeScopeId(liveChatId || ctx.chatId);
      if (chatId) return { key: chatId, reliable: false };
    }
  } catch {
    // Host state can be mid-transition; fall through to the default scope.
  }
  return { key: CHARACTER_SCOPE_DEFAULT_KEY, reliable: false };
}

export function getCurrentCharacterScopeKey(context?: HostContext | null): string {
  return resolveCharacterScope(context).key;
}
