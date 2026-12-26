/**
 * infra/host/host-gateway.ts — Clean-room TauriTavern / SillyTavern host gateway.
 *
 * Implements `IHostGateway` with explicit dependency injection, zero global
 * mutable state, runtime guards around untrusted host objects, nested coalesced
 * chat save windows, automatic event listener cleanup on dispose, and graceful
 * worldbook degradation when TavernHelper or native APIs are absent.
 */

import type {
  CharacterRecord,
  CharacterWorldbookBinding,
  ChatMessageRecord,
  Clock,
  HostEventListener,
  HostEventSubscribeOptions,
  IHostGateway,
  Logger,
  SaveChatOptions,
  WorldbookEntryRecord,
} from '../../core/contracts';
import { NOOP_LOGGER, SYSTEM_CLOCK } from '../../core/contracts';
import {
  loadVerifiedHostWorldInfoModule,
  type HostWorldInfoModule,
  type HostWorldInfoModuleImporter,
} from './host-world-info-module';

/** Default maximum duration (ms) a coalesced chat save may be deferred within a window. */
export const CHAT_SAVE_COALESCE_DEFER_MAX_MS = 120_000;

export interface HostGatewayOptions {
  readonly getWindow?: () => Record<string, unknown> | null;
  readonly logger?: Logger;
  readonly clock?: Clock;
  readonly coalesceDeferMaxMs?: number;
  /** Test seam: replaces the dynamic import of the host world-info module. */
  readonly importWorldInfoModule?: HostWorldInfoModuleImporter;
}

/** Expected identity of the character a worldbook binding targets (anti-switch guard). */
export interface ExpectedCharacterIdentity {
  readonly avatar?: unknown;
  readonly name?: unknown;
}

// Invisible formatting chars: zero-width/bidi/joiners/BOM + variation selectors
// (U+FE00–U+FE0F) and supplementary variation selectors (U+E0100–U+E01EF).
const WORLDBOOK_NAME_IGNORABLE_CHARS =
  /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\uFE00-\uFE0F]|\uDB40[\uDD00-\uDDEF]/g;

const NATIVE_POSITION_TO_STRING: Readonly<Record<number, string>> = {
  0: 'before_character_definition',
  1: 'after_character_definition',
  2: 'before_author_note',
  3: 'after_author_note',
  5: 'before_example_messages',
  6: 'after_example_messages',
};

const STRING_POSITION_TO_NATIVE: Readonly<Record<string, number>> = {
  before_character_definition: 0,
  after_character_definition: 1,
  before_author_note: 2,
  after_author_note: 3,
  at_depth_as_system: 4,
  at_depth_as_user: 4,
  at_depth_as_assistant: 4,
  before_example_messages: 5,
  after_example_messages: 6,
};

const NATIVE_ROLE_TO_NAME: Readonly<Record<number, 'system' | 'user' | 'assistant'>> = {
  0: 'system',
  1: 'user',
  2: 'assistant',
};

const ROLE_NAME_TO_NATIVE: Readonly<Record<string, number>> = {
  system: 0,
  user: 1,
  assistant: 2,
};

type AnyFn = (...args: unknown[]) => unknown;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getFn(obj: Record<string, unknown> | null, key: string): AnyFn | null {
  if (!obj) return null;
  const candidate = obj[key];
  return typeof candidate === 'function' ? (candidate as AnyFn) : null;
}

function getOwnString(obj: Record<string, unknown> | null, key: string): string | undefined {
  if (!obj) return undefined;
  const value = obj[key];
  return typeof value === 'string' ? value : undefined;
}

function normalizeIdentifier(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'null' || lower === 'undefined') return null;
  return trimmed;
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(item => (item instanceof RegExp ? String(item) : String(item ?? '')))
    .filter(item => item.length > 0);
}

function toFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function toOptionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function defaultGetWindow(): Record<string, unknown> | null {
  if (typeof globalThis === 'undefined') return null;
  const g = globalThis as Record<string, unknown>;
  if (isRecord(g['window'])) {
    return g['window'];
  }
  return null;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function isWorldbookNotFoundError(error: unknown): boolean {
  const msg = errorMessage(error).toLowerCase();
  return (
    msg.includes('not found') ||
    msg.includes('does not exist') ||
    msg.includes('no such') ||
    msg.includes('不存在') ||
    msg.includes('未找到') ||
    msg.includes('找不到')
  );
}

/**
 * Normalizes a worldbook name strictly for matching/comparison.
 *
 * Applies NFKC normalization, strips zero-width/bidi/BOM/variation selector
 * characters, collapses whitespace, and trims. Never pass the normalized name
 * to host write/read APIs where the raw host name is required.
 */
export function normalizeWorldbookName(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(WORLDBOOK_NAME_IGNORABLE_CHARS, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractBookRawName(item: unknown): string {
  if (isRecord(item)) {
    return typeof item['name'] === 'string' ? item['name'] : '';
  }
  return typeof item === 'string' ? item : String(item ?? '');
}

/**
 * Resolves a requested worldbook name to the exact raw name stored by the host.
 *
 * Prefers exact byte-level match, then unique trimmed match, then unique
 * NFKC/ignorable-stripped match. Returns `null` on missing or ambiguous match.
 */
export function resolveWorldbookNameFromList(
  requestedName: unknown,
  bookList: readonly unknown[],
): string | null {
  const requestedRaw = String(requestedName ?? '');
  const requestedTrimmed = requestedRaw.trim();
  if (!requestedTrimmed || !Array.isArray(bookList)) return null;

  const rawNames = bookList
    .map(extractBookRawName)
    .filter(name => name.trim().length > 0);

  if (rawNames.includes(requestedRaw)) {
    return requestedRaw;
  }

  const trimmedMatches = rawNames.filter(name => name.trim() === requestedTrimmed);
  if (trimmedMatches.length === 1 && trimmedMatches[0] !== undefined) {
    return trimmedMatches[0];
  }
  if (trimmedMatches.length > 1) {
    return null;
  }

  const matchKey = normalizeWorldbookName(requestedRaw);
  if (!matchKey) return null;

  const normalizedMatches = rawNames.filter(name => normalizeWorldbookName(name) === matchKey);
  if (normalizedMatches.length === 1 && normalizedMatches[0] !== undefined) {
    return normalizedMatches[0];
  }
  return null;
}

/**
 * Host worldbook names must never be trimmed: a real book whose name carries
 * leading/trailing spaces would silently miss on `loadWorldInfo` after trim.
 * Only pure-whitespace / non-string values are dropped; raw names are kept.
 */
function dedupeRawWorldbookNames(values: readonly unknown[], exclude?: string | null): string[] {
  const seen = new Set<string>();
  if (exclude !== null && exclude !== undefined) seen.add(exclude);
  const out: string[] = [];
  for (const item of values) {
    if (typeof item !== 'string') continue;
    if (item.trim().length === 0 || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function normalizeCharacterWorldbookBinding(raw: unknown): CharacterWorldbookBinding {
  if (!isRecord(raw)) {
    return { primary: null, additional: [] };
  }
  const primaryRaw = typeof raw['primary'] === 'string' ? raw['primary'] : '';
  const primary = primaryRaw.trim().length > 0 ? primaryRaw : null;
  const additionalRaw = Array.isArray(raw['additional']) ? raw['additional'] : [];
  return { primary, additional: dedupeRawWorldbookNames(additionalRaw, primary) };
}

function normalizeWorldbookEntry(rawEntry: unknown, fallbackUid: number | string): WorldbookEntryRecord {
  const raw = isRecord(rawEntry) ? rawEntry : {};

  // Detect nested TavernHelper WorldbookEntry format (`strategy` / `recursion` / `position` objects)
  const strategyObj = isRecord(raw['strategy']) ? raw['strategy'] : null;
  const positionObj = isRecord(raw['position']) ? raw['position'] : null;
  const recursionObj = isRecord(raw['recursion']) ? raw['recursion'] : null;

  const uidValue = raw['uid'];
  const uid: number | string =
    typeof uidValue === 'number' || typeof uidValue === 'string' ? uidValue : fallbackUid;

  // Non-string comment/name values are coerced to empty string (never `String(value)`).
  const comment =
    typeof raw['comment'] === 'string'
      ? raw['comment']
      : typeof raw['name'] === 'string'
        ? raw['name']
        : '';

  const content = typeof raw['content'] === 'string' ? raw['content'] : '';

  let keys: string[];
  if (strategyObj) {
    keys = toStringArray(strategyObj['keys']);
  } else if (Array.isArray(raw['keys'])) {
    keys = toStringArray(raw['keys']);
  } else {
    keys = toStringArray(raw['key']);
  }

  let secondaryKeys: string[];
  if (strategyObj && isRecord(strategyObj['keys_secondary'])) {
    secondaryKeys = toStringArray(strategyObj['keys_secondary']['keys']);
  } else if (Array.isArray(raw['secondaryKeys'])) {
    secondaryKeys = toStringArray(raw['secondaryKeys']);
  } else if (Array.isArray(raw['filters'])) {
    secondaryKeys = toStringArray(raw['filters']);
  } else {
    secondaryKeys = toStringArray(raw['keysecondary']);
  }

  let constant = false;
  let selective = true;
  if (strategyObj && typeof strategyObj['type'] === 'string') {
    constant = strategyObj['type'] === 'constant';
    selective = strategyObj['type'] === 'selective';
  } else if (typeof raw['type'] === 'string') {
    constant = raw['type'] === 'constant';
    selective = raw['type'] === 'selective';
  } else {
    constant = raw['constant'] === true;
    selective = typeof raw['selective'] === 'boolean' ? raw['selective'] : !constant;
  }

  const enabled =
    typeof raw['enabled'] === 'boolean'
      ? raw['enabled']
      : raw['disable'] !== true;

  let order: number;
  let position: string | number;
  let depth: number | undefined;
  let role: string | number | undefined;

  if (positionObj) {
    order = toFiniteNumber(positionObj['order'], 100);
    const posType = typeof positionObj['type'] === 'string' ? positionObj['type'] : 'before_character_definition';
    if (posType === 'at_depth') {
      const roleStr = typeof positionObj['role'] === 'string' ? positionObj['role'] : 'system';
      position = `at_depth_as_${roleStr}`;
      role = roleStr;
      depth = toOptionalFiniteNumber(positionObj['depth']);
    } else {
      position = posType;
      depth = toOptionalFiniteNumber(positionObj['depth']);
      if (typeof positionObj['role'] === 'string' || typeof positionObj['role'] === 'number') {
        role = positionObj['role'];
      }
    }
  } else if (typeof raw['position'] === 'number') {
    order = toFiniteNumber(raw['order'], 100);
    if (raw['position'] === 4) {
      const nativeRoleNum = typeof raw['role'] === 'number' ? raw['role'] : 0;
      const roleName = NATIVE_ROLE_TO_NAME[nativeRoleNum] ?? 'system';
      position = `at_depth_as_${roleName}`;
      role = roleName;
      depth = toOptionalFiniteNumber(raw['depth']);
    } else {
      position = NATIVE_POSITION_TO_STRING[raw['position']] ?? raw['position'];
      depth = toOptionalFiniteNumber(raw['depth']);
      if (typeof raw['role'] === 'number') {
        role = NATIVE_ROLE_TO_NAME[raw['role']] ?? raw['role'];
      }
    }
  } else {
    order = toFiniteNumber(raw['order'], 100);
    position = typeof raw['position'] === 'string' ? raw['position'] : 'before_character_definition';
    depth = toOptionalFiniteNumber(raw['depth']);
    if (typeof raw['role'] === 'string' || typeof raw['role'] === 'number') {
      role = raw['role'];
    }
  }

  const preventRecursion = recursionObj
    ? recursionObj['prevent_outgoing'] === true
    : typeof raw['preventRecursion'] === 'boolean'
      ? raw['preventRecursion']
      : typeof raw['prevent_recursion'] === 'boolean'
        ? raw['prevent_recursion']
        : undefined;

  const excludeRecursion = recursionObj
    ? recursionObj['prevent_incoming'] === true
    : typeof raw['excludeRecursion'] === 'boolean'
      ? raw['excludeRecursion']
      : typeof raw['exclude_recursion'] === 'boolean'
        ? raw['exclude_recursion']
        : undefined;

  const entry: WorldbookEntryRecord = {
    uid,
    comment,
    content,
    keys,
    secondaryKeys,
    constant,
    enabled,
    selective,
    order,
    position,
    ...(depth !== undefined ? { depth } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(preventRecursion !== undefined ? { preventRecursion } : {}),
    ...(excludeRecursion !== undefined ? { excludeRecursion } : {}),
    raw,
  };
  return entry;
}

function toFlatLorebookEntry(entry: Partial<WorldbookEntryRecord>): Record<string, unknown> {
  const base = isRecord(entry.raw) ? { ...entry.raw } : {};
  if (entry.uid !== undefined) base['uid'] = entry.uid;
  if (entry.comment !== undefined) base['comment'] = entry.comment;
  if (entry.content !== undefined) base['content'] = entry.content;
  if (entry.keys !== undefined) base['keys'] = [...entry.keys];
  if (entry.secondaryKeys !== undefined) base['filters'] = [...entry.secondaryKeys];
  if (entry.enabled !== undefined) base['enabled'] = entry.enabled;
  if (entry.constant !== undefined || entry.selective !== undefined) {
    base['type'] = entry.constant === true ? 'constant' : 'selective';
  }
  if (entry.order !== undefined) base['order'] = entry.order;
  if (entry.position !== undefined) base['position'] = entry.position;
  if (entry.depth !== undefined) base['depth'] = entry.depth;
  if (entry.preventRecursion !== undefined) base['prevent_recursion'] = entry.preventRecursion;
  if (entry.excludeRecursion !== undefined) base['exclude_recursion'] = entry.excludeRecursion;
  return base;
}

/**
 * Converts a `WorldbookEntryRecord` patch to TavernHelper's new nested
 * `WorldbookEntry` shape (`strategy`/`position`/`recursion` objects).
 * Equivalent to the baseline `oldPatchToNewPatch` mapping, adapted to the
 * record fields: only fields actually present on the patch are emitted.
 */
function toNewWorldbookEntry(entry: Partial<WorldbookEntryRecord>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (entry.uid !== undefined) out['uid'] = entry.uid;
  if (entry.comment !== undefined) out['name'] = entry.comment;
  if (entry.enabled !== undefined) out['enabled'] = entry.enabled;
  if (entry.content !== undefined) out['content'] = entry.content;

  const strategy: Record<string, unknown> = {};
  if (entry.constant !== undefined || entry.selective !== undefined) {
    strategy['type'] = entry.constant === true ? 'constant' : 'selective';
  }
  if (entry.keys !== undefined) strategy['keys'] = [...entry.keys];
  if (entry.secondaryKeys !== undefined) {
    strategy['keys_secondary'] = { keys: [...entry.secondaryKeys] };
  }
  if (Object.keys(strategy).length > 0) out['strategy'] = strategy;

  const position: Record<string, unknown> = {};
  if (typeof entry.position === 'string') {
    if (entry.position.startsWith('at_depth_as_')) {
      position['type'] = 'at_depth';
      position['role'] = entry.position.slice('at_depth_as_'.length);
    } else {
      position['type'] = entry.position;
    }
  } else if (typeof entry.position === 'number') {
    if (entry.position === 4) {
      position['type'] = 'at_depth';
      const roleName =
        typeof entry.role === 'string'
          ? entry.role
          : typeof entry.role === 'number'
            ? (NATIVE_ROLE_TO_NAME[entry.role] ?? 'system')
            : 'system';
      position['role'] = roleName;
    } else {
      const mapped = NATIVE_POSITION_TO_STRING[entry.position];
      if (mapped !== undefined) position['type'] = mapped;
    }
  }
  if (entry.depth !== undefined) position['depth'] = entry.depth;
  if (entry.order !== undefined) position['order'] = entry.order;
  if (Object.keys(position).length > 0) out['position'] = position;

  const recursion: Record<string, unknown> = {};
  if (entry.excludeRecursion !== undefined) recursion['prevent_incoming'] = entry.excludeRecursion;
  if (entry.preventRecursion !== undefined) recursion['prevent_outgoing'] = entry.preventRecursion;
  if (Object.keys(recursion).length > 0) out['recursion'] = recursion;

  return out;
}

function buildNativeEntryDefaults(): Record<string, unknown> {
  return {
    key: [],
    keysecondary: [],
    comment: '',
    content: '',
    constant: false,
    vectorized: false,
    selective: true,
    selectiveLogic: 0,
    addMemo: true,
    order: 100,
    position: 0,
    disable: false,
    excludeRecursion: false,
    preventRecursion: false,
    delayUntilRecursion: 0,
    probability: 100,
    useProbability: true,
    depth: 4,
    group: '',
    groupOverride: false,
    groupWeight: 100,
    scanDepth: null,
    caseSensitive: null,
    matchWholeWords: null,
    useGroupScoring: null,
    automationId: '',
    role: 0,
    sticky: null,
    cooldown: null,
    delay: null,
  };
}

function toNativeEntryPatch(entry: Partial<WorldbookEntryRecord>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (entry.comment !== undefined) out['comment'] = entry.comment;
  if (entry.content !== undefined) out['content'] = entry.content;
  if (entry.keys !== undefined) out['key'] = [...entry.keys];
  if (entry.secondaryKeys !== undefined) out['keysecondary'] = [...entry.secondaryKeys];
  if (entry.enabled !== undefined) out['disable'] = !entry.enabled;
  if (entry.constant !== undefined) out['constant'] = entry.constant;
  if (entry.selective !== undefined) out['selective'] = entry.selective;
  if (entry.order !== undefined) out['order'] = entry.order;
  if (entry.depth !== undefined) out['depth'] = entry.depth;
  if (entry.preventRecursion !== undefined) out['preventRecursion'] = entry.preventRecursion;
  if (entry.excludeRecursion !== undefined) out['excludeRecursion'] = entry.excludeRecursion;

  if (typeof entry.position === 'number') {
    out['position'] = entry.position;
  } else if (typeof entry.position === 'string') {
    const mapped = STRING_POSITION_TO_NATIVE[entry.position];
    if (mapped !== undefined) {
      out['position'] = mapped;
    }
    if (entry.position.startsWith('at_depth_as_')) {
      const roleName = entry.position.slice('at_depth_as_'.length);
      const roleNum = ROLE_NAME_TO_NATIVE[roleName];
      if (roleNum !== undefined) out['role'] = roleNum;
    }
  }

  if (typeof entry.role === 'number') {
    out['role'] = entry.role;
  } else if (typeof entry.role === 'string') {
    const roleNum = ROLE_NAME_TO_NATIVE[entry.role];
    if (roleNum !== undefined) out['role'] = roleNum;
  }

  return out;
}

/**
 * Injectable TauriTavern / SillyTavern implementation of `IHostGateway`.
 */
export class TauriTavernHostGateway implements IHostGateway {
  private readonly getWindowFn: () => Record<string, unknown> | null;
  private readonly logger: Logger;
  private readonly clock: Clock;
  private readonly coalesceDeferMaxMs: number;
  private readonly importWorldInfoModuleFn: HostWorldInfoModuleImporter | undefined;
  private verifiedWorldInfoModule: HostWorldInfoModule | null = null;
  private worldInfoModulePromise: Promise<HostWorldInfoModule | null> | null = null;

  private coalesceDepth = 0;
  private dirtySeq = 0;
  private coveredSeq = 0;
  private dirtyChatKey: string | null = null;
  private inFlightSave: Promise<boolean> | null = null;
  private lastRealSaveAt = 0;
  private disposed = false;

  // P0-14: 120s watchdog + page-lifecycle flush for coalesced saves.
  private saveWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private saveRetryCount = 0;
  private lifecycleHooksInstalled = false;
  private lifecycleWindow: Record<string, unknown> | null = null;
  private lifecycleDocument: Record<string, unknown> | null = null;
  private lifecycleVisibilityTarget: Record<string, unknown> | null = null;

  private readonly onPageHideBound = (): void => {
    void this.flushOnPageHidden('pagehide');
  };

  private readonly onVisibilityChangeBound = (): void => {
    const doc = this.lifecycleDocument;
    if (doc && doc['visibilityState'] === 'hidden') {
      void this.flushOnPageHidden('visibilitychange');
    }
  };

  private readonly onBeforeUnloadBound = (event: unknown): void => {
    if (this.disposed || !this.hasDirtySave()) return;
    if (!this.keepDirtyIfSameChat('page close')) return;
    void this.flushCoalescedSave();
    if (isRecord(event)) {
      const preventDefault = getFn(event, 'preventDefault');
      if (preventDefault) {
        try {
          preventDefault.call(event);
        } catch {
          // Ignore: the flush is already in flight.
        }
      }
      try {
        event['returnValue'] = true;
      } catch {
        // Ignore: read-only event objects in some hosts.
      }
    }
  };

  private readonly postChatSaveListeners = new Set<(persisted: boolean) => void>();
  private readonly hostEventCleanups = new Set<() => void>();

  constructor(options: HostGatewayOptions = {}) {
    this.getWindowFn = options.getWindow ?? defaultGetWindow;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.coalesceDeferMaxMs = options.coalesceDeferMaxMs ?? CHAT_SAVE_COALESCE_DEFER_MAX_MS;
    this.importWorldInfoModuleFn = options.importWorldInfoModule;
  }

  // ── Internal host resolution ───────────────────────────────────────────────

  private resolveWindow(): Record<string, unknown> | null {
    try {
      const win = this.getWindowFn();
      return isRecord(win) ? win : null;
    } catch (error) {
      this.logger.warn('[HostGateway] Failed to resolve host window:', errorMessage(error));
      return null;
    }
  }

  private resolveContext(): Record<string, unknown> | null {
    const win = this.resolveWindow();
    if (!win) return null;
    const st = isRecord(win['SillyTavern']) ? win['SillyTavern'] : null;
    const getContext = getFn(st, 'getContext');
    if (!getContext) return null;
    try {
      const ctx = getContext.call(st);
      return isRecord(ctx) ? ctx : null;
    } catch (error) {
      this.logger.warn('[HostGateway] SillyTavern.getContext() threw:', errorMessage(error));
      return null;
    }
  }

  private resolveTavernHelper(): Record<string, unknown> | null {
    const win = this.resolveWindow();
    if (!win) return null;
    return isRecord(win['TavernHelper']) ? win['TavernHelper'] : null;
  }

  private getOpenCharacterAvatar(ctx: Record<string, unknown>): string | null {
    if (normalizeIdentifier(ctx['groupId']) !== null) return null;
    const id = normalizeIdentifier(ctx['characterId'] ?? ctx['this_chid']);
    if (id === null) return null;
    const index = Number(id);
    if (!Number.isInteger(index) || index < 0) return null;
    const characters = ctx['characters'];
    if (!Array.isArray(characters)) return null;
    const entry = characters[index];
    if (!isRecord(entry)) return null;
    return normalizeIdentifier(entry['avatar']);
  }

  private currentChatSaveKey(): string | null {
    const ctx = this.resolveContext();
    if (!ctx) return null;
    const chatId = this.getChatIdFromContext(ctx);
    if (chatId === null) return null;
    const groupId = normalizeIdentifier(ctx['groupId']);
    const owner = this.getOpenCharacterAvatar(ctx) ?? normalizeIdentifier(ctx['characterId'] ?? ctx['this_chid']);
    return JSON.stringify([groupId, owner, chatId]);
  }

  private getChatIdFromContext(ctx: Record<string, unknown>): string | null {
    const getter = getFn(ctx, 'getCurrentChatId');
    if (getter) {
      try {
        const fromGetter = normalizeIdentifier(getter.call(ctx));
        if (fromGetter !== null) return fromGetter;
      } catch {
        // Fall through to chatId property.
      }
    }
    return normalizeIdentifier(ctx['chatId']);
  }

  private resolveRawCharacterObject(): Record<string, unknown> | null {
    const helper = this.resolveTavernHelper();
    const getCharData = getFn(helper, 'getCharData');
    if (getCharData) {
      try {
        const data = getCharData.call(helper, 'current');
        if (isRecord(data)) return data;
      } catch (error) {
        this.logger.warn('[HostGateway] TavernHelper.getCharData threw:', errorMessage(error));
      }
    }

    const ctx = this.resolveContext();
    if (ctx && Array.isArray(ctx['characters'])) {
      const id = normalizeIdentifier(ctx['characterId'] ?? ctx['this_chid']);
      if (id !== null) {
        const index = Number(id);
        if (Number.isInteger(index) && index >= 0) {
          const entry = ctx['characters'][index];
          if (isRecord(entry)) return entry;
        }
      }
    }

    const win = this.resolveWindow();
    if (win && Array.isArray(win['characters'])) {
      const id = normalizeIdentifier(win['this_chid']);
      if (id !== null) {
        const index = Number(id);
        if (Number.isInteger(index) && index >= 0) {
          const entry = win['characters'][index];
          if (isRecord(entry)) return entry;
        }
      }
    }

    return null;
  }

  // ── Core state accessors ───────────────────────────────────────────────────

  isHostReady(): boolean {
    return this.resolveContext() !== null;
  }

  getChat(): ChatMessageRecord[] {
    const ctx = this.resolveContext();
    if (!ctx) return [];
    const chat = ctx['chat'];
    return Array.isArray(chat) ? (chat as ChatMessageRecord[]) : [];
  }

  getChatLength(): number {
    return this.getChat().length;
  }

  getChatId(): string | null {
    const ctx = this.resolveContext();
    if (!ctx) return null;
    return this.getChatIdFromContext(ctx);
  }

  getCharacterId(): string | null {
    const ctx = this.resolveContext();
    if (ctx) {
      const fromCtx = normalizeIdentifier(ctx['characterId']);
      if (fromCtx !== null) return fromCtx;
      const fromThisChid = normalizeIdentifier(ctx['this_chid']);
      if (fromThisChid !== null) return fromThisChid;
    }
    const win = this.resolveWindow();
    if (win) {
      return normalizeIdentifier(win['this_chid']);
    }
    return null;
  }

  getUserName(): string {
    const ctx = this.resolveContext();
    const raw = getOwnString(ctx, 'name1');
    if (raw && raw.trim().length > 0) return raw;
    return '用户';
  }

  getPersonaDescription(): string {
    const ctx = this.resolveContext();
    if (ctx && isRecord(ctx['powerUserSettings'])) {
      const desc = getOwnString(ctx['powerUserSettings'], 'persona_description');
      if (desc && desc.length > 0) return desc;
    }
    const win = this.resolveWindow();
    if (win && isRecord(win['power_user'])) {
      const desc = getOwnString(win['power_user'], 'persona_description');
      if (desc && desc.length > 0) return desc;
    }
    return '';
  }

  getCurrentCharacter(): CharacterRecord | null {
    const raw = this.resolveRawCharacterObject();
    if (!raw) return null;

    const nestedData = isRecord(raw['data']) ? raw['data'] : null;
    const charId = this.getCharacterId() ?? normalizeIdentifier(raw['avatar']) ?? '';
    const name = getOwnString(raw, 'name') ?? getOwnString(nestedData, 'name') ?? '';
    const description = getOwnString(raw, 'description') ?? getOwnString(nestedData, 'description');
    const personality = getOwnString(raw, 'personality') ?? getOwnString(nestedData, 'personality');
    const scenario = getOwnString(raw, 'scenario') ?? getOwnString(nestedData, 'scenario');
    const firstMessage = getOwnString(raw, 'first_mes') ?? getOwnString(nestedData, 'first_mes');

    return {
      id: charId,
      name,
      ...(description !== undefined ? { description } : {}),
      ...(personality !== undefined ? { personality } : {}),
      ...(scenario !== undefined ? { scenario } : {}),
      ...(firstMessage !== undefined ? { firstMessage } : {}),
      raw,
    };
  }

  getChatMetadata(): Record<string, unknown> | null {
    const ctx = this.resolveContext();
    if (!ctx) return null;
    const metadata = ctx['chatMetadata'];
    return isRecord(metadata) ? metadata : null;
  }

  getCharacterAvatar(): string | null {
    const ctx = this.resolveContext();
    if (ctx) {
      const fromOpen = this.getOpenCharacterAvatar(ctx);
      if (fromOpen !== null) return fromOpen;
    }
    const raw = this.resolveRawCharacterObject();
    if (!raw) return null;
    return normalizeIdentifier(raw['avatar']);
  }

  async getTokenCountAsync(text: string): Promise<number> {
    const content = typeof text === 'string' ? text : String(text ?? '');
    if (!content) return 0;

    const ctx = this.resolveContext();
    const counter = getFn(ctx, 'getTokenCountAsync');
    if (ctx && counter) {
      try {
        const counted = await counter.call(ctx, content);
        if (typeof counted === 'number' && Number.isFinite(counted) && counted >= 0) {
          return Math.ceil(counted);
        }
      } catch (error) {
        this.logger.warn('[HostGateway] getTokenCountAsync failed, falling back to estimate:', errorMessage(error));
      }
    }

    // Fallback aligned with legacy token-counter.ts (1.5 chars/token).
    return Math.ceil(content.length / 1.5);
  }

  emitMessageUpdated(messageIndex: number): void {
    this.emitHostEvent('MESSAGE_UPDATED', messageIndex);
  }

  private resolveQuerySelector(selector: string): Record<string, unknown> | null {
    const win = this.resolveWindow();
    const jq = getFn(win, 'jQuery') ?? getFn(win, '$');
    if (win && jq) {
      try {
        const result = jq.call(win, selector);
        if (isRecord(result) && typeof result['length'] === 'number' && result['length'] > 0) {
          return result;
        }
      } catch {
        // Fall through to native document querySelector.
      }
    }

    const doc = win && isRecord(win['document']) ? win['document'] : null;
    const querySelector = getFn(doc, 'querySelector');
    if (doc && querySelector) {
      try {
        const el = querySelector.call(doc, selector);
        if (isRecord(el)) {
          return el;
        }
      } catch {
        return null;
      }
    }

    return null;
  }

  getSendTextareaValue(): string {
    try {
      const target = this.resolveQuerySelector('#send_textarea');
      if (!target) return '';
      const valFn = getFn(target, 'val');
      if (valFn) {
        return String(valFn.call(target) ?? '');
      }
      return typeof target['value'] === 'string' ? target['value'] : '';
    } catch {
      return '';
    }
  }

  setSendTextareaValue(value: string): boolean {
    try {
      const target = this.resolveQuerySelector('#send_textarea');
      if (!target) return false;
      const valFn = getFn(target, 'val');
      if (valFn) {
        valFn.call(target, value);
        const firstEl = isRecord(target[0]) ? target[0] : null;
        const dispatchFn = getFn(firstEl, 'dispatchEvent');
        const win = this.resolveWindow();
        const eventCtor =
          (firstEl && isRecord(firstEl['ownerDocument']) && isRecord(firstEl['ownerDocument']['defaultView'])
            ? firstEl['ownerDocument']['defaultView']['Event']
            : undefined) ??
          (win ? win['Event'] : undefined) ??
          (typeof Event === 'function' ? Event : undefined);
        if (firstEl && dispatchFn && typeof eventCtor === 'function') {
          const ev = new (eventCtor as new (type: string, init?: { bubbles?: boolean }) => unknown)('input', {
            bubbles: true,
          });
          dispatchFn.call(firstEl, ev);
          return true;
        }
        const triggerFn = getFn(target, 'trigger');
        if (triggerFn) {
          triggerFn.call(target, 'input');
          return true;
        }
        return false;
      }

      if ('value' in target) {
        target['value'] = value;
        const dispatchFn = getFn(target, 'dispatchEvent');
        const eventCtor = typeof Event === 'function' ? Event : undefined;
        if (dispatchFn && eventCtor) {
          dispatchFn.call(target, new eventCtor('input', { bubbles: true }));
        }
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  triggerSend(): boolean {
    try {
      const button = this.resolveQuerySelector('#send_but');
      if (!button) return false;
      const clickFn = getFn(button, 'click');
      if (!clickFn) return false;
      clickFn.call(button);
      return true;
    } catch {
      return false;
    }
  }

  triggerRegenerate(): boolean {
    try {
      const button = this.resolveQuerySelector('#option_regenerate');
      if (button) {
        const triggerFn = getFn(button, 'trigger');
        if (triggerFn) {
          triggerFn.call(button, 'click');
          return true;
        }
        const clickFn = getFn(button, 'click');
        if (clickFn) {
          clickFn.call(button);
          return true;
        }
      }
    } catch {
      // Fall through to host generate('regenerate').
    }

    try {
      const ctx = this.resolveContext();
      const ctxGenerate = getFn(ctx, 'generate');
      if (ctx && ctxGenerate) {
        void ctxGenerate.call(ctx, 'regenerate');
        return true;
      }
      const win = this.resolveWindow();
      const winGenerate = getFn(win, 'Generate');
      if (win && winGenerate) {
        void winGenerate.call(win, 'regenerate');
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  getExtensionSettings(): Record<string, unknown> | null {
    const ctx = this.resolveContext();
    if (!ctx) return null;
    return isRecord(ctx['extensionSettings']) ? ctx['extensionSettings'] : null;
  }

  saveSettingsDebounced(): void {
    const ctx = this.resolveContext();
    const win = this.resolveWindow();
    const candidates: Array<{ target: Record<string, unknown> | null; method: string }> = [
      { target: ctx, method: 'saveSettingsDebounced' },
      { target: win, method: 'saveSettingsDebounced' },
      { target: ctx, method: 'saveSettings' },
      { target: win, method: 'saveSettings' },
    ];
    for (const candidate of candidates) {
      const fn = getFn(candidate.target, candidate.method);
      if (!fn) continue;
      try {
        fn.call(candidate.target);
        return;
      } catch (error) {
        this.logger.warn(`[HostGateway] ${candidate.method} failed:`, errorMessage(error));
        return;
      }
    }
    this.logger.warn('[HostGateway] saveSettingsDebounced is unavailable.');
  }

  // ── Coalesced chat saving ──────────────────────────────────────────────────

  private hasDirtySave(): boolean {
    return this.dirtySeq > this.coveredSeq;
  }

  private clearDirtySave(): void {
    this.coveredSeq = this.dirtySeq;
    this.dirtyChatKey = null;
  }

  private markDirtySave(): void {
    const key = this.currentChatSaveKey();
    if (this.hasDirtySave() && key !== this.dirtyChatKey) {
      this.logger.warn('[HostGateway] Chat switched during coalesced save window; discarding stale pending save.');
      this.clearDirtySave();
    }
    if (!this.hasDirtySave()) {
      this.dirtyChatKey = key;
    }
    this.dirtySeq += 1;
    this.ensureSaveLifecycleHooks();
  }

  private addLifecycleListener(
    target: Record<string, unknown> | null,
    eventName: string,
    handler: (event: unknown) => void,
  ): boolean {
    const add = getFn(target, 'addEventListener');
    if (!target || !add) return false;
    try {
      add.call(target, eventName, handler);
      return true;
    } catch (error) {
      this.logger.warn(
        `[HostGateway] Failed to register "${eventName}" save-flush listener:`,
        errorMessage(error),
      );
      return false;
    }
  }

  private removeLifecycleListener(
    target: Record<string, unknown> | null,
    eventName: string,
    handler: (event: unknown) => void,
  ): void {
    const remove = getFn(target, 'removeEventListener');
    if (!target || !remove) return;
    try {
      remove.call(target, eventName, handler);
    } catch (error) {
      this.logger.warn(
        `[HostGateway] Failed to unregister "${eventName}" save-flush listener:`,
        errorMessage(error),
      );
    }
  }

  private ensureSaveLifecycleHooks(): void {
    if (this.disposed || this.lifecycleHooksInstalled) return;
    const win = this.resolveWindow();
    if (!win) return;
    const docRaw = win['document'];
    const doc = isRecord(docRaw) ? docRaw : null;
    const visibilityTarget = doc && getFn(doc, 'addEventListener') ? doc : win;
    let installed = false;
    installed = this.addLifecycleListener(win, 'pagehide', this.onPageHideBound) || installed;
    installed = this.addLifecycleListener(win, 'beforeunload', this.onBeforeUnloadBound) || installed;
    installed =
      this.addLifecycleListener(visibilityTarget, 'visibilitychange', this.onVisibilityChangeBound) ||
      installed;
    if (installed) {
      this.lifecycleHooksInstalled = true;
      this.lifecycleWindow = win;
      this.lifecycleDocument = doc;
      this.lifecycleVisibilityTarget = visibilityTarget;
    }
  }

  private removeSaveLifecycleHooks(): void {
    if (!this.lifecycleHooksInstalled) return;
    this.lifecycleHooksInstalled = false;
    const win = this.lifecycleWindow;
    const visibilityTarget = this.lifecycleVisibilityTarget;
    this.lifecycleWindow = null;
    this.lifecycleDocument = null;
    this.lifecycleVisibilityTarget = null;
    this.removeLifecycleListener(win, 'pagehide', this.onPageHideBound);
    this.removeLifecycleListener(win, 'beforeunload', this.onBeforeUnloadBound);
    this.removeLifecycleListener(visibilityTarget, 'visibilitychange', this.onVisibilityChangeBound);
  }

  private clearSaveWatchdog(): void {
    if (this.saveWatchdogTimer !== null) {
      clearTimeout(this.saveWatchdogTimer);
      this.saveWatchdogTimer = null;
    }
  }

  private armSaveWatchdog(delayMs?: number): void {
    if (this.disposed || this.saveWatchdogTimer !== null) return;
    const computed =
      delayMs ?? Math.max(0, this.lastRealSaveAt + this.coalesceDeferMaxMs - this.clock.now());
    this.saveWatchdogTimer = setTimeout(() => {
      this.saveWatchdogTimer = null;
      void this.flushCoalescedSave();
    }, Math.max(0, computed));
  }

  private armSaveRetryWatchdog(): void {
    if (this.disposed || !this.hasDirtySave()) return;
    this.saveRetryCount = Math.min(3, this.saveRetryCount + 1);
    const retryDelay = Math.min(this.coalesceDeferMaxMs, 5000 * this.saveRetryCount);
    this.clearSaveWatchdog();
    this.armSaveWatchdog(retryDelay);
  }

  private async flushOnPageHidden(reason: 'pagehide' | 'visibilitychange'): Promise<void> {
    if (this.disposed || (!this.hasDirtySave() && !this.inFlightSave)) return;
    this.logger.info(`[HostGateway] Page ${reason} detected; flushing pending coalesced chat save.`);
    await this.flushCoalescedSave();
  }

  private keepDirtyIfSameChat(scene: string): boolean {
    const key = this.currentChatSaveKey();
    if (key === this.dirtyChatKey) return true;
    this.logger.warn(`[HostGateway] Chat switched before ${scene}; discarding stale pending save.`);
    this.clearDirtySave();
    return false;
  }

  private notifyPostChatSave(persisted: boolean): void {
    const listeners = [...this.postChatSaveListeners];
    for (const listener of listeners) {
      try {
        listener(persisted);
      } catch (error) {
        this.logger.warn('[HostGateway] Post-chat-save listener threw:', errorMessage(error));
      }
    }
  }

  private async runSingleHostSave(coveredSeq: number, sameChat: boolean): Promise<boolean> {
    const ctx = this.resolveContext();
    const saveFn = getFn(ctx, 'saveChat');
    if (!saveFn) {
      this.logger.warn('[HostGateway] Host saveChat is unavailable.');
      return false;
    }
    try {
      const result = await saveFn.call(ctx);
      if (result === false) {
        this.logger.warn('[HostGateway] Host saveChat returned false.');
        return false;
      }
      this.lastRealSaveAt = this.clock.now();
      if (sameChat && coveredSeq > this.coveredSeq) {
        this.coveredSeq = coveredSeq;
        if (!this.hasDirtySave()) {
          this.dirtyChatKey = null;
        }
      }
      this.notifyPostChatSave(true);
      return true;
    } catch (error) {
      this.logger.warn('[HostGateway] Host saveChat threw:', errorMessage(error));
      return false;
    }
  }

  private runCoalescedSaveLoop(): Promise<boolean> {
    if (this.inFlightSave) return this.inFlightSave;
    const task = (async (): Promise<boolean> => {
      let lastOk = true;
      while (this.hasDirtySave()) {
        if (!this.keepDirtyIfSameChat('coalesced save flush')) {
          lastOk = false;
          break;
        }
        const targetSeq = this.dirtySeq;
        const ok = await this.runSingleHostSave(targetSeq, true);
        if (!ok) {
          lastOk = false;
          break;
        }
      }
      if (lastOk && !this.hasDirtySave()) {
        this.saveRetryCount = 0;
        this.clearSaveWatchdog();
      } else if (this.hasDirtySave()) {
        // P0-14: a failed flush keeps the dirty state and retries on the
        // watchdog instead of silently reporting success.
        this.armSaveRetryWatchdog();
      }
      return lastOk;
    })();
    this.inFlightSave = task;
    void task.finally(() => {
      if (this.inFlightSave === task) {
        this.inFlightSave = null;
      }
    });
    return task;
  }

  private async flushCoalescedSave(): Promise<boolean> {
    if (this.inFlightSave) {
      await this.inFlightSave;
    }
    if (!this.hasDirtySave()) return true;
    if (!this.keepDirtyIfSameChat('coalesced window close')) return false;
    return this.runCoalescedSaveLoop();
  }

  /** Whether coalesced changes are still waiting for a successful host save. */
  hasPendingCoalescedChatSave(): boolean {
    return this.hasDirtySave();
  }

  /** Flushes any pending coalesced save now; resolves false (dirty kept) on host failure. */
  async flushCoalescedChatSave(): Promise<boolean> {
    return this.flushCoalescedSave();
  }

  beginCoalescedSaveWindow(): () => Promise<void> {
    if (this.coalesceDepth === 0) {
      this.lastRealSaveAt = Math.max(this.lastRealSaveAt, this.clock.now());
      this.ensureSaveLifecycleHooks();
    }
    this.coalesceDepth += 1;
    let closed = false;
    return async (): Promise<void> => {
      if (closed) return;
      closed = true;
      if (this.coalesceDepth > 0) {
        this.coalesceDepth -= 1;
      }
      if (this.coalesceDepth === 0) {
        await this.flushCoalescedSave();
      }
    };
  }

  onPostChatSave(listener: (persisted: boolean) => void): () => void {
    if (this.disposed) return () => {};
    this.postChatSaveListeners.add(listener);
    return () => {
      this.postChatSaveListeners.delete(listener);
    };
  }

  async saveChat(options?: SaveChatOptions): Promise<boolean> {
    const ctx = this.resolveContext();
    // Mark dirty first: even when the host save is unavailable right now the
    // pending change stays dirty so lifecycle/watchdog flushes can retry,
    // and this call reports failure instead of false success (P0-14).
    this.markDirtySave();
    if (!getFn(ctx, 'saveChat')) {
      this.logger.warn('[HostGateway] saveChat is unavailable, skipping.');
      return false;
    }

    const immediate = options?.immediate === true;
    const withinWindow = this.coalesceDepth > 0;
    const withinDeferBudget = this.clock.now() - this.lastRealSaveAt < this.coalesceDeferMaxMs;

    if (!immediate && withinWindow && withinDeferBudget) {
      // Deferred: accepted into the window, but the 120s watchdog (and
      // pagehide/visibilitychange/beforeunload hooks) guarantee the flush;
      // the window closer reports the real outcome via dirty state.
      this.armSaveWatchdog();
      this.notifyPostChatSave(false);
      return true;
    }

    return this.runCoalescedSaveLoop();
  }

  // ── Chat mutations & request headers ───────────────────────────────────────

  async setChatMessages(
    messages: readonly ChatMessageRecord[],
    options?: Record<string, unknown>,
  ): Promise<boolean> {
    const ctx = this.resolveContext();
    const ctxFn = getFn(ctx, 'setChatMessages');
    if (ctxFn) {
      try {
        await ctxFn.call(ctx, messages, options);
        return true;
      } catch (error) {
        this.logger.warn('[HostGateway] setChatMessages failed:', errorMessage(error));
        return false;
      }
    }

    const helper = this.resolveTavernHelper();
    const helperFn = getFn(helper, 'setChatMessages');
    if (helperFn) {
      try {
        await helperFn.call(helper, messages, options);
        return true;
      } catch (error) {
        this.logger.warn('[HostGateway] TavernHelper.setChatMessages failed:', errorMessage(error));
        return false;
      }
    }

    this.logger.warn('[HostGateway] setChatMessages is unavailable.');
    return false;
  }

  async deleteLastMessage(): Promise<boolean> {
    const ctx = this.resolveContext();
    const fn = getFn(ctx, 'deleteLastMessage');
    if (!fn) {
      this.logger.warn('[HostGateway] deleteLastMessage is unavailable.');
      return false;
    }
    try {
      await fn.call(ctx);
      return true;
    } catch (error) {
      this.logger.warn('[HostGateway] deleteLastMessage failed:', errorMessage(error));
      return false;
    }
  }

  stopGeneration(): void {
    const ctx = this.resolveContext();
    const fn = getFn(ctx, 'stopGeneration');
    if (!fn) {
      this.logger.warn('[HostGateway] stopGeneration is unavailable.');
      return;
    }
    try {
      fn.call(ctx);
    } catch (error) {
      this.logger.warn('[HostGateway] stopGeneration failed:', errorMessage(error));
    }
  }

  getRequestHeaders(): Record<string, string> {
    const ctx = this.resolveContext();
    const fn = getFn(ctx, 'getRequestHeaders');
    if (!fn) return {};
    try {
      const raw = fn.call(ctx);
      if (!isRecord(raw)) return {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'string') {
          out[k] = v;
        }
      }
      return out;
    } catch (error) {
      this.logger.warn('[HostGateway] getRequestHeaders failed:', errorMessage(error));
      return {};
    }
  }

  // ── Host events & lifecycle ────────────────────────────────────────────────

  private resolveEventName(ctx: Record<string, unknown>, eventName: string): string {
    const eventTypes = isRecord(ctx['eventTypes']) ? ctx['eventTypes'] : null;
    const mapped = eventTypes ? eventTypes[eventName] : undefined;
    return typeof mapped === 'string' && mapped.length > 0 ? mapped : eventName;
  }

  onHostEvent(
    eventName: string,
    listener: HostEventListener,
    options?: HostEventSubscribeOptions,
  ): () => void {
    if (this.disposed) return () => {};
    const ctx = this.resolveContext();
    const eventSource = ctx && isRecord(ctx['eventSource']) ? ctx['eventSource'] : null;
    const priority = options?.priority ?? 'normal';
    const registerFn =
      priority === 'last'
        ? (getFn(eventSource, 'makeLast') ?? getFn(eventSource, 'on'))
        : priority === 'first'
          ? (getFn(eventSource, 'makeFirst') ?? getFn(eventSource, 'on'))
          : getFn(eventSource, 'on');
    if (!ctx || !eventSource || !registerFn) {
      this.logger.warn(`[HostGateway] eventSource handler registration unavailable for "${eventName}".`);
      return () => {};
    }

    const resolvedName = this.resolveEventName(ctx, eventName);
    try {
      registerFn.call(eventSource, resolvedName, listener);
    } catch (error) {
      this.logger.warn(`[HostGateway] Failed to subscribe to "${resolvedName}":`, errorMessage(error));
      return () => {};
    }

    let unsubscribed = false;
    const cleanup = (): void => {
      if (unsubscribed) return;
      unsubscribed = true;
      this.hostEventCleanups.delete(cleanup);
      const removeFn = getFn(eventSource, 'removeListener') ?? getFn(eventSource, 'off');
      if (!removeFn) return;
      try {
        removeFn.call(eventSource, resolvedName, listener);
      } catch (error) {
        this.logger.warn(`[HostGateway] Failed to unsubscribe from "${resolvedName}":`, errorMessage(error));
      }
    };

    this.hostEventCleanups.add(cleanup);
    return cleanup;
  }

  emitHostEvent(eventName: string, ...args: unknown[]): void {
    const ctx = this.resolveContext();
    const eventSource = ctx && isRecord(ctx['eventSource']) ? ctx['eventSource'] : null;
    const emitFn = getFn(eventSource, 'emit');
    if (!ctx || !eventSource || !emitFn) {
      this.logger.warn(`[HostGateway] eventSource.emit unavailable for "${eventName}".`);
      return;
    }
    const resolvedName = this.resolveEventName(ctx, eventName);
    try {
      emitFn.call(eventSource, resolvedName, ...args);
    } catch (error) {
      this.logger.warn(`[HostGateway] Failed to emit "${resolvedName}":`, errorMessage(error));
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const cleanups = [...this.hostEventCleanups];
    this.hostEventCleanups.clear();
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch (error) {
        this.logger.warn('[HostGateway] Event cleanup threw during dispose:', errorMessage(error));
      }
    }
    this.postChatSaveListeners.clear();
    this.coalesceDepth = 0;
    this.clearSaveWatchdog();
    this.removeSaveLifecycleHooks();
    this.saveRetryCount = 0;
    this.clearDirtySave();
  }

  // ── Worldbook bridge ───────────────────────────────────────────────────────

  /**
   * Native whole-book write: `saveWorldInfo(name, data, true)` followed by a
   * host list refresh. Without `updateWorldInfoList()` a newly created book
   * stays invisible in the host list (and in `listWorldbooks()` snapshots)
   * until reload. A refresh failure is logged but does not fail the save.
   */
  private async saveNativeWorldInfo(
    ctx: Record<string, unknown>,
    name: string,
    data: Record<string, unknown>,
  ): Promise<boolean> {
    const saveFn = getFn(ctx, 'saveWorldInfo');
    if (!saveFn) return false;
    try {
      await saveFn.call(ctx, name, data, true);
    } catch (error) {
      this.logger.warn(`[HostGateway] native saveWorldInfo("${name}") failed:`, errorMessage(error));
      return false;
    }
    const updateFn = getFn(ctx, 'updateWorldInfoList');
    if (updateFn) {
      try {
        await updateFn.call(ctx);
      } catch (error) {
        this.logger.warn('[HostGateway] updateWorldInfoList failed after save:', errorMessage(error));
      }
    }
    return true;
  }

  /** Identity-verified host world-info module (cached per instance; failures retry). */
  private loadVerifiedWorldInfoModule(): Promise<HostWorldInfoModule | null> {
    if (this.verifiedWorldInfoModule) return Promise.resolve(this.verifiedWorldInfoModule);
    if (this.worldInfoModulePromise) return this.worldInfoModulePromise;
    const task = (async (): Promise<HostWorldInfoModule | null> => {
      const win = this.resolveWindow();
      const ctx = this.resolveContext();
      const loaded = await loadVerifiedHostWorldInfoModule(win, ctx ? ctx['loadWorldInfo'] : undefined, {
        ...(this.importWorldInfoModuleFn ? { importer: this.importWorldInfoModuleFn } : {}),
      });
      if (loaded) {
        this.verifiedWorldInfoModule = loaded;
      } else {
        this.worldInfoModulePromise = null;
      }
      return loaded;
    })();
    this.worldInfoModulePromise = task;
    return task;
  }

  /** Reads `world_info.charLore[].extraBooks` for an avatar base name; `null` when no entry exists. */
  private readCharLoreExtraBooks(mod: HostWorldInfoModule, avatarBase: string): string[] | null {
    const charLore = mod.world_info.charLore;
    if (!Array.isArray(charLore)) return null;
    for (const item of charLore) {
      if (item && item.name === avatarBase) {
        return Array.isArray(item.extraBooks) ? [...item.extraBooks] : [];
      }
    }
    return null;
  }

  /**
   * Current single-character identity (avatar + name), or `null` in group
   * chat / when no character is open. Used as the anti-switch guard around
   * `rebindCharWorldbooks('current', …)` whose target is resolved at call time.
   */
  private getCurrentSingleCharacterIdentity(): { avatar: string; name: string } | null {
    const ctx = this.resolveContext();
    if (!ctx) return null;
    if (normalizeIdentifier(ctx['groupId']) !== null) return null;
    const raw = this.resolveRawCharacterObject();
    if (!raw) return null;
    const avatar = typeof raw['avatar'] === 'string' ? raw['avatar'] : '';
    const nested = isRecord(raw['data']) ? raw['data'] : null;
    const nameRaw = getOwnString(raw, 'name') ?? getOwnString(nested, 'name') ?? '';
    if (!avatar.trim() || !nameRaw.trim()) return null;
    return { avatar, name: nameRaw.trim() };
  }

  private isSameCharacterIdentity(expected: { avatar: string; name: string }): boolean {
    const current = this.getCurrentSingleCharacterIdentity();
    if (current === null) return false;
    // Compare only the identity fields the caller actually supplied.
    if (expected.avatar.trim() && current.avatar !== expected.avatar) return false;
    if (expected.name.trim() && current.name !== expected.name.trim()) return false;
    return expected.avatar.trim().length > 0 || expected.name.trim().length > 0;
  }

  private normalizeExpectedIdentity(
    expected: ExpectedCharacterIdentity | string | null | undefined,
  ): { avatar: string; name: string } | null {
    if (expected === null || expected === undefined) return null;
    if (typeof expected === 'string') {
      return expected.trim() ? { avatar: expected.trim(), name: '' } : null;
    }
    const avatar = typeof expected.avatar === 'string' ? expected.avatar : '';
    const name = typeof expected.name === 'string' ? expected.name.trim() : '';
    if (!avatar.trim() && !name) return null;
    return { avatar, name };
  }

  isWorldbookAvailable(): boolean {
    const helper = this.resolveTavernHelper();
    if (getFn(helper, 'getLorebookEntries') || getFn(helper, 'getWorldbook')) {
      return true;
    }
    const ctx = this.resolveContext();
    return Boolean(getFn(ctx, 'loadWorldInfo'));
  }

  async listWorldbooks(): Promise<string[]> {
    const helper = this.resolveTavernHelper();
    const helperGetLorebooks = getFn(helper, 'getLorebooks') ?? getFn(helper, 'getWorldbookNames');
    if (helperGetLorebooks) {
      try {
        const result = await helperGetLorebooks.call(helper);
        if (Array.isArray(result)) {
          return result.map(extractBookRawName).filter(name => name.trim().length > 0);
        }
      } catch (error) {
        this.logger.warn('[HostGateway] TavernHelper listWorldbooks failed:', errorMessage(error));
      }
    }

    const ctx = this.resolveContext();
    const ctxGetWorldBooks = getFn(ctx, 'getWorldBooks') ?? getFn(ctx, 'getWorldInfoNames');
    if (ctxGetWorldBooks) {
      try {
        const result = await ctxGetWorldBooks.call(ctx);
        if (Array.isArray(result)) {
          return result.map(extractBookRawName).filter(name => name.trim().length > 0);
        }
      } catch (error) {
        this.logger.warn('[HostGateway] Native listWorldbooks failed:', errorMessage(error));
      }
    }

    const win = this.resolveWindow();
    const ctxWorldNames = ctx ? ctx['world_names'] : undefined;
    if (Array.isArray(ctxWorldNames) && ctxWorldNames.length > 0) {
      return ctxWorldNames.map(extractBookRawName).filter(name => name.trim().length > 0);
    }
    const winWorldNames = win ? win['world_names'] : undefined;
    if (Array.isArray(winWorldNames) && winWorldNames.length > 0) {
      return winWorldNames.map(extractBookRawName).filter(name => name.trim().length > 0);
    }

    if (ctx && getFn(ctx, 'getRequestHeaders') && typeof globalThis.fetch === 'function') {
      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          ...this.getRequestHeaders(),
        };
        const response = await globalThis.fetch('/api/settings/get', {
          method: 'POST',
          headers,
          body: JSON.stringify({}),
        });
        if (response.ok) {
          const payload: unknown = await response.json();
          if (isRecord(payload)) {
            const topNames = payload['world_names'];
            if (Array.isArray(topNames)) {
              return topNames.map(extractBookRawName).filter(name => name.trim().length > 0);
            }
            const worldInfo = isRecord(payload['worldInfo']) ? payload['worldInfo'] : null;
            if (worldInfo && Array.isArray(worldInfo['world_names'])) {
              return worldInfo['world_names'].map(extractBookRawName).filter(name => name.trim().length > 0);
            }
          }
        }
      } catch (error) {
        this.logger.warn('[HostGateway] /api/settings/get listWorldbooks fallback failed:', errorMessage(error));
      }
    }

    return [];
  }

  async resolveRawWorldbookName(targetName: string): Promise<string | null> {
    const list = await this.listWorldbooks();
    return resolveWorldbookNameFromList(targetName, list);
  }

  async getCharacterWorldbookBinding(): Promise<CharacterWorldbookBinding> {
    const helper = this.resolveTavernHelper();
    const getNames = getFn(helper, 'getCharWorldbookNames');
    if (getNames) {
      try {
        const raw = await getNames.call(helper, 'current');
        return normalizeCharacterWorldbookBinding(raw);
      } catch (error) {
        this.logger.warn('[HostGateway] getCharWorldbookNames failed:', errorMessage(error));
      }
    }

    const getCharLorebooks = getFn(helper, 'getCharLorebooks');
    if (getCharLorebooks) {
      try {
        const raw = await getCharLorebooks.call(helper, { type: 'all' });
        return normalizeCharacterWorldbookBinding(raw);
      } catch (error) {
        this.logger.warn('[HostGateway] getCharLorebooks failed:', errorMessage(error));
      }
    }

    const character = this.resolveRawCharacterObject();
    if (character) {
      const dataObj = isRecord(character['data']) ? character['data'] : null;
      const extObj = dataObj && isRecord(dataObj['extensions'])
        ? dataObj['extensions']
        : isRecord(character['extensions'])
          ? character['extensions']
          : null;
      // Primary book: raw name preserved (never trimmed).
      const worldRaw = getOwnString(extObj, 'world');
      const primary = worldRaw && worldRaw.trim().length > 0 ? worldRaw : null;

      // Additional books (authoritative): the host module's
      // `world_info.charLore[].extraBooks` for the current avatar. This is
      // the only slot the ST/TT injection engine reads; books the user
      // attached manually in the host UI live here, not on the character card.
      const avatarRaw = typeof character['avatar'] === 'string' ? character['avatar'] : '';
      const avatarBase = avatarRaw.replace(/\.[^.]+$/, '');
      const mod = avatarBase ? await this.loadVerifiedWorldInfoModule() : null;
      if (mod) {
        const extraBooks = this.readCharLoreExtraBooks(mod, avatarBase);
        if (extraBooks !== null) {
          return { primary, additional: dedupeRawWorldbookNames(extraBooks, primary) };
        }
        // Module verified but no charLore entry yet: no auxiliary books.
        return { primary, additional: [] };
      }

      // Module unavailable: fall back to legacy card fields (read-only compat
      // for books recorded by older builds; never written by this gateway).
      const additionalCandidates: unknown[] = [];
      for (const source of [extObj, dataObj, character]) {
        if (!source) continue;
        for (const key of ['extra_books', 'additional_books', 'worldbook_additional', 'extraBooks']) {
          const val = source[key];
          if (Array.isArray(val)) {
            additionalCandidates.push(...val);
          }
        }
      }
      const additional = dedupeRawWorldbookNames(additionalCandidates, primary);
      if (primary !== null || additional.length > 0) {
        return { primary, additional };
      }
    }

    return { primary: null, additional: [] };
  }

  private async readWorldbookViaHelper(
    helper: Record<string, unknown>,
    method: 'getLorebookEntries' | 'getWorldbook',
    bookName: string,
  ): Promise<WorldbookEntryRecord[]> {
    const fn = getFn(helper, method);
    if (!fn) return [];
    const invoke = async (name: string): Promise<WorldbookEntryRecord[]> => {
      const raw = await fn.call(helper, name);
      if (!Array.isArray(raw)) return [];
      return raw.map((item, index) => normalizeWorldbookEntry(item, index));
    };
    try {
      return await invoke(bookName);
    } catch (error) {
      if (!isWorldbookNotFoundError(error)) {
        this.logger.warn(`[HostGateway] ${method} failed for "${bookName}":`, errorMessage(error));
        return [];
      }
      const resolved = await this.resolveRawWorldbookName(bookName);
      if (!resolved || resolved === bookName) {
        this.logger.warn(`[HostGateway] Worldbook not found: "${bookName}".`);
        return [];
      }
      try {
        return await invoke(resolved);
      } catch (retryError) {
        this.logger.warn(
          `[HostGateway] ${method} retry failed for "${resolved}":`,
          errorMessage(retryError),
        );
        return [];
      }
    }
  }

  private async loadNativeWorldInfo(
    ctx: Record<string, unknown>,
    bookName: string,
  ): Promise<{ name: string; data: Record<string, unknown>; entries: Record<string, unknown> } | null> {
    const loadFn = getFn(ctx, 'loadWorldInfo');
    if (!loadFn) return null;

    const tryLoad = async (name: string): Promise<Record<string, unknown> | null> => {
      const res = await loadFn.call(ctx, name);
      return isRecord(res) ? res : null;
    };

    let targetName = bookName;
    let data: Record<string, unknown> | null = null;
    try {
      data = await tryLoad(bookName);
    } catch (error) {
      if (!isWorldbookNotFoundError(error)) {
        this.logger.warn(`[HostGateway] loadWorldInfo failed for "${bookName}":`, errorMessage(error));
        return null;
      }
    }

    if (!data) {
      const resolved = await this.resolveRawWorldbookName(bookName);
      if (resolved && resolved !== bookName) {
        targetName = resolved;
        try {
          data = await tryLoad(resolved);
        } catch (retryError) {
          this.logger.warn(
            `[HostGateway] loadWorldInfo retry failed for "${resolved}":`,
            errorMessage(retryError),
          );
          return null;
        }
      }
    }

    if (!data) return null;
    const entries = isRecord(data['entries']) ? data['entries'] : {};
    return { name: targetName, data, entries };
  }

  async getWorldbookEntries(bookName: string): Promise<WorldbookEntryRecord[]> {
    const helper = this.resolveTavernHelper();
    if (getFn(helper, 'getLorebookEntries') && helper) {
      return this.readWorldbookViaHelper(helper, 'getLorebookEntries', bookName);
    }
    if (getFn(helper, 'getWorldbook') && helper) {
      return this.readWorldbookViaHelper(helper, 'getWorldbook', bookName);
    }

    const ctx = this.resolveContext();
    if (ctx && getFn(ctx, 'loadWorldInfo')) {
      const loaded = await this.loadNativeWorldInfo(ctx, bookName);
      if (!loaded) return [];
      return Object.entries(loaded.entries).map(([key, value]) =>
        normalizeWorldbookEntry(
          isRecord(value) ? { uid: value['uid'] ?? key, ...value } : { uid: key },
          key,
        ),
      );
    }

    return [];
  }

  async setWorldbookEntries(
    bookName: string,
    entries: readonly WorldbookEntryRecord[],
  ): Promise<boolean> {
    const helper = this.resolveTavernHelper();
    const setFn = getFn(helper, 'setLorebookEntries');
    if (setFn) {
      try {
        const resolved = (await this.resolveRawWorldbookName(bookName)) ?? bookName;
        await setFn.call(helper, resolved, entries.map(toFlatLorebookEntry));
        return true;
      } catch (error) {
        this.logger.warn('[HostGateway] setLorebookEntries failed:', errorMessage(error));
        return false;
      }
    }

    const ctx = this.resolveContext();
    const saveFn = getFn(ctx, 'saveWorldInfo');
    if (ctx && saveFn && getFn(ctx, 'loadWorldInfo')) {
      const loaded = await this.loadNativeWorldInfo(ctx, bookName);
      if (!loaded) return false;
      const nextEntries: Record<string, unknown> = { ...loaded.entries };
      for (const entry of entries) {
        const key = String(entry.uid);
        const existing = isRecord(nextEntries[key]) ? nextEntries[key] : buildNativeEntryDefaults();
        nextEntries[key] = { ...existing, ...toNativeEntryPatch(entry), uid: entry.uid };
      }
      const nextData = { ...loaded.data, entries: nextEntries };
      return this.saveNativeWorldInfo(ctx, loaded.name, nextData);
    }

    this.logger.warn('[HostGateway] setWorldbookEntries is unavailable.');
    return false;
  }

  async createWorldbookEntries(
    bookName: string,
    entries: readonly Partial<WorldbookEntryRecord>[],
  ): Promise<boolean> {
    const helper = this.resolveTavernHelper();
    const createFn = getFn(helper, 'createLorebookEntries');
    if (createFn) {
      try {
        const resolved = (await this.resolveRawWorldbookName(bookName)) ?? bookName;
        const result = await createFn.call(helper, resolved, entries.map(toFlatLorebookEntry));
        if (isRecord(result) && Array.isArray(result['new_uids'])) {
          return result['new_uids'].length === entries.length;
        }
        return true;
      } catch (error) {
        this.logger.warn('[HostGateway] createLorebookEntries failed:', errorMessage(error));
        return false;
      }
    }

    const ctx = this.resolveContext();
    const saveFn = getFn(ctx, 'saveWorldInfo');
    if (ctx && saveFn && getFn(ctx, 'loadWorldInfo')) {
      const loaded = await this.loadNativeWorldInfo(ctx, bookName);
      if (!loaded) return false;
      const nextEntries: Record<string, unknown> = { ...loaded.entries };
      let nextUid = Object.keys(nextEntries).reduce((max, k) => {
        const n = Number(k);
        return Number.isInteger(n) && n >= max ? n + 1 : max;
      }, 0);
      for (const entry of entries) {
        const uid = entry.uid !== undefined ? entry.uid : nextUid++;
        const key = String(uid);
        if (typeof uid === 'number' && Number.isInteger(uid) && uid >= nextUid) {
          nextUid = uid + 1;
        }
        nextEntries[key] = { ...buildNativeEntryDefaults(), ...toNativeEntryPatch(entry), uid };
      }
      const nextData = { ...loaded.data, entries: nextEntries };
      return this.saveNativeWorldInfo(ctx, loaded.name, nextData);
    }

    this.logger.warn('[HostGateway] createWorldbookEntries is unavailable.');
    return false;
  }

  async deleteWorldbookEntries(
    bookName: string,
    uids: readonly (number | string)[],
  ): Promise<boolean> {
    const helper = this.resolveTavernHelper();
    const deleteFn = getFn(helper, 'deleteLorebookEntries');
    if (deleteFn) {
      try {
        const resolved = (await this.resolveRawWorldbookName(bookName)) ?? bookName;
        await deleteFn.call(helper, resolved, [...uids]);
        return true;
      } catch (error) {
        this.logger.warn('[HostGateway] deleteLorebookEntries failed:', errorMessage(error));
        return false;
      }
    }

    const ctx = this.resolveContext();
    const saveFn = getFn(ctx, 'saveWorldInfo');
    if (ctx && saveFn && getFn(ctx, 'loadWorldInfo')) {
      const loaded = await this.loadNativeWorldInfo(ctx, bookName);
      if (!loaded) return false;
      const nextEntries: Record<string, unknown> = { ...loaded.entries };
      for (const uid of uids) {
        delete nextEntries[String(uid)];
      }
      const nextData = { ...loaded.data, entries: nextEntries };
      return this.saveNativeWorldInfo(ctx, loaded.name, nextData);
    }

    this.logger.warn('[HostGateway] deleteWorldbookEntries is unavailable.');
    return false;
  }

  setExtensionPrompt(key: string, value: string, position = 1, depth = 4): void {
    const trimmedKey = key.trim();
    if (!trimmedKey) return;
    const ctx = this.resolveContext();
    const ctxFn = getFn(ctx, 'setExtensionPrompt');
    if (ctx && ctxFn) {
      try {
        ctxFn.call(ctx, trimmedKey, value, position, depth);
        return;
      } catch (error) {
        this.logger.warn(`[HostGateway] setExtensionPrompt("${trimmedKey}") failed:`, errorMessage(error));
        return;
      }
    }
    const win = this.resolveWindow();
    const winFn = getFn(win, 'setExtensionPrompt');
    if (win && winFn) {
      try {
        winFn.call(win, trimmedKey, value, position, depth);
      } catch (error) {
        this.logger.warn(`[HostGateway] window.setExtensionPrompt("${trimmedKey}") failed:`, errorMessage(error));
      }
    }
  }

  async createWorldbook(
    bookName: string,
    entries: readonly Partial<WorldbookEntryRecord>[] = [],
  ): Promise<boolean> {
    // Raw name semantics: only emptiness is judged on the trimmed value;
    // the book is created under the exact name the caller passed.
    if (!bookName.trim()) return false;
    const rawName = bookName;

    const helper = this.resolveTavernHelper();
    const createLorebookFn = getFn(helper, 'createLorebook');
    if (helper && createLorebookFn) {
      try {
        await createLorebookFn.call(helper, rawName);
        if (entries.length > 0) {
          return await this.createWorldbookEntries(rawName, entries);
        }
        return true;
      } catch (error) {
        this.logger.warn(`[HostGateway] createLorebook("${rawName}") failed:`, errorMessage(error));
        return false;
      }
    }

    const createWorldbookFn = getFn(helper, 'createWorldbook');
    if (helper && createWorldbookFn) {
      try {
        // New nested API requires strategy/position/recursion objects; the
        // legacy flat shape would be stored as null fields. A `false` return
        // means "existing book replaced", which is still success here.
        await createWorldbookFn.call(helper, rawName, entries.map(toNewWorldbookEntry));
        return true;
      } catch (error) {
        this.logger.warn(`[HostGateway] createWorldbook("${rawName}") failed:`, errorMessage(error));
        return false;
      }
    }

    const ctx = this.resolveContext();
    const saveFn = getFn(ctx, 'saveWorldInfo');
    if (ctx && saveFn) {
      const nativeEntries: Record<string, unknown> = {};
      let nextUid = 0;
      for (const entry of entries) {
        const uid = entry.uid !== undefined ? entry.uid : nextUid++;
        if (typeof uid === 'number' && Number.isInteger(uid) && uid >= nextUid) {
          nextUid = uid + 1;
        }
        nativeEntries[String(uid)] = {
          ...buildNativeEntryDefaults(),
          ...toNativeEntryPatch(entry),
          uid,
        };
      }
      return this.saveNativeWorldInfo(ctx, rawName, { entries: nativeEntries });
    }

    this.logger.warn('[HostGateway] createWorldbook is unavailable.');
    return false;
  }

  async bindWorldbookToCharacter(
    bookName: string,
    expectedCharacter?: ExpectedCharacterIdentity | string | null,
  ): Promise<boolean> {
    if (!bookName.trim()) return false;
    // Resolve to the host's exact raw name (spaces preserved); fall back to
    // the caller's raw name when the book is not in the host list yet.
    const resolvedName = (await this.resolveRawWorldbookName(bookName)) ?? bookName;

    // Anti-switch guard: TavernHelper's 'current' and the host module both
    // target the character open at execution time. Snapshot the identity on
    // entry (or trust the caller's expectation) and re-verify before every
    // write; a switch mid-flight aborts instead of binding to the wrong card.
    const expected = this.normalizeExpectedIdentity(expectedCharacter) ??
      this.getCurrentSingleCharacterIdentity();
    if (expectedCharacter != null && expected && !this.isSameCharacterIdentity(expected)) {
      this.logger.warn('[HostGateway] bindWorldbookToCharacter aborted: character switched before binding.');
      return false;
    }

    const current = await this.getCharacterWorldbookBinding();
    if (current.primary === resolvedName || current.additional.includes(resolvedName)) {
      return true;
    }
    if (expected && !this.isSameCharacterIdentity(expected)) {
      this.logger.warn('[HostGateway] bindWorldbookToCharacter aborted: character switched during binding lookup.');
      return false;
    }

    const helper = this.resolveTavernHelper();
    const rebindFn = getFn(helper, 'rebindCharWorldbooks');
    const getNamesFn = getFn(helper, 'getCharWorldbookNames');
    if (helper && rebindFn && getNamesFn) {
      try {
        const freshRaw: unknown = await getNamesFn.call(helper, 'current');
        const fresh = normalizeCharacterWorldbookBinding(freshRaw);
        if (fresh.primary === resolvedName || fresh.additional.includes(resolvedName)) {
          return true;
        }
        if (expected && !this.isSameCharacterIdentity(expected)) {
          this.logger.warn('[HostGateway] bindWorldbookToCharacter aborted: character switched before rebind.');
          return false;
        }
        await rebindFn.call(helper, 'current', {
          primary: fresh.primary,
          additional: dedupeRawWorldbookNames([...fresh.additional, resolvedName], fresh.primary),
        });
        // Verify the write landed instead of reporting fake success.
        const verifyRaw: unknown = await getNamesFn.call(helper, 'current');
        const verify = normalizeCharacterWorldbookBinding(verifyRaw);
        if (verify.primary === resolvedName || verify.additional.includes(resolvedName)) {
          return true;
        }
        this.logger.warn(`[HostGateway] rebindCharWorldbooks("${resolvedName}") did not persist the binding.`);
        return false;
      } catch (error) {
        this.logger.warn(`[HostGateway] rebindCharWorldbooks("${resolvedName}") failed:`, errorMessage(error));
        return false;
      }
    }

    // Bare TT / ST (no TavernHelper): write through the host's own
    // world-info module (`world_info.charLore`), the only slot the host
    // injection engine reads. Never fake success via card extension fields.
    const mod = await this.loadVerifiedWorldInfoModule();
    if (!mod) {
      this.logger.warn(
        '[HostGateway] bindWorldbookToCharacter unavailable: verified host world-info module not loaded; book must be attached manually in the host UI.',
      );
      return false;
    }
    const identity = expected ?? this.getCurrentSingleCharacterIdentity();
    const rawCharacter = this.resolveRawCharacterObject();
    const avatar =
      (identity && identity.avatar.trim() ? identity.avatar : '') ||
      (rawCharacter && typeof rawCharacter['avatar'] === 'string' ? rawCharacter['avatar'] : '');
    if (!avatar.trim()) {
      this.logger.warn('[HostGateway] bindWorldbookToCharacter aborted: current character avatar unresolved.');
      return false;
    }
    const avatarBase = avatar.replace(/\.[^.]+$/, '');
    const before = this.readCharLoreExtraBooks(mod, avatarBase) ?? [];
    if (before.includes(resolvedName)) return true;
    if (expected && !this.isSameCharacterIdentity(expected)) {
      this.logger.warn('[HostGateway] bindWorldbookToCharacter aborted: character switched before auxiliary bind.');
      return false;
    }
    try {
      await mod.charUpdateAddAuxWorld(avatar, resolvedName);
    } catch (error) {
      this.logger.warn(`[HostGateway] charUpdateAddAuxWorld("${resolvedName}") failed:`, errorMessage(error));
      return false;
    }
    const persisted = this.readCharLoreExtraBooks(mod, avatarBase) ?? [];
    if (persisted.includes(resolvedName)) return true;
    this.logger.warn(`[HostGateway] charUpdateAddAuxWorld("${resolvedName}") did not persist into charLore.extraBooks.`);
    return false;
  }
}
