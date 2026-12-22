/**
 * Worldbook CRUD gateway over SillyTavern / TauriTavern host APIs.
 *
 * Native access goes through `SillyTavern.getContext()` (`loadWorldInfo`,
 * `saveWorldInfo`, `getWorldInfoNames`, `world_names`, character bindings,
 * active global lorebooks and the host `world-info.js` module). TavernHelper
 * is consulted only as a fallback when the native context cannot serve a call.
 *
 * Read contract: every read failure rejects with `LorebookReadError`, and an
 * empty array is returned only when the host explicitly reports zero entries.
 * Every mutation reads through the same contract before writing, so a
 * transient or malformed read can never wipe a worldbook with an empty set.
 */

import type {
  HostCharacter,
  HostContext,
  HostWorldbookData,
  NativeWorldbookEntry,
  WorldbookEntry,
  WorldbookEntryType,
  WorldbookLogic,
  WorldbookPosition,
} from '../../core/types/host';
import { logWarn } from '../../core/utils/logger';

// ─── Errors ─────────────────────────────────────────────────────────────────

export type LorebookReadErrorCode =
  | 'api_unavailable'
  | 'invalid_book_name'
  | 'not_found'
  | 'invalid_response'
  | 'aborted'
  | 'read_failed';

export type LorebookWriteErrorCode = 'api_unavailable' | 'invalid_entry' | 'write_failed';

const READ_ERROR_MESSAGES: Record<LorebookReadErrorCode, (bookName: string) => string> = {
  api_unavailable: () => '世界书读取接口不可用。',
  invalid_book_name: () => '世界书名称必须是非空字符串。',
  not_found: (bookName) => `世界书 "${bookName}" 不存在。`,
  invalid_response: (bookName) => `世界书 "${bookName}" 的宿主返回格式无效。`,
  aborted: (bookName) => `读取世界书 "${bookName}" 已取消。`,
  read_failed: (bookName) => `读取世界书 "${bookName}" 失败。`,
};

/** Raised for every failed worldbook read; never mixed with a valid empty book. */
export class LorebookReadError extends Error {
  readonly code: LorebookReadErrorCode;
  readonly bookName: string;
  readonly cause?: unknown;

  constructor(code: LorebookReadErrorCode, bookName: string, message?: string, cause?: unknown) {
    super(message ?? READ_ERROR_MESSAGES[code](bookName));
    this.name = 'LorebookReadError';
    this.code = code;
    this.bookName = bookName;
    this.cause = cause;
  }
}

/** Raised when a worldbook write is rejected or cannot be performed. */
export class LorebookWriteError extends Error {
  readonly code: LorebookWriteErrorCode;
  readonly bookName: string;
  readonly cause?: unknown;

  constructor(code: LorebookWriteErrorCode, bookName: string, message?: string, cause?: unknown) {
    super(message ?? `写入世界书 "${bookName}" 失败。`);
    this.name = 'LorebookWriteError';
    this.code = code;
    this.bookName = bookName;
    this.cause = cause;
  }
}

function getErrorMessage(error: unknown): string {
  if (isRecord(error) && typeof error.message === 'string') return error.message;
  return String(error ?? '');
}

function isAbortLikeError(error: unknown): boolean {
  if (isRecord(error) && error.name === 'AbortError') return true;
  return getErrorMessage(error) === 'TaskAbortedByUser';
}

const MISSING_BOOK_PATTERNS: readonly RegExp[] = [
  /\b(?:worldbook|lorebook)\b(?:\s+['"`][^'"`\r\n]+['"`])?\s+(?:not found|does not exist|(?:is\s+)?missing)\b/i,
  /\b(?:could not find|cannot find|can't find)\s+(?:the\s+)?(?:worldbook|lorebook)\b/i,
  /世界书(?!\s*条目)\s*(?:[“"'`][^”"'`\r\n]+[”"'`])?\s*(?:未能找到|无法找到|找不到|不存在)/,
  /(?:未能找到|无法找到|找不到)\s*世界书(?!\s*条目)/,
];

export function classifyLorebookReadError(error: unknown): LorebookReadErrorCode {
  if (error instanceof LorebookReadError) return error.code;
  if (isRecord(error) && error.name === 'WorldbookHostApiUnavailableError_ACU') return 'api_unavailable';
  if (isAbortLikeError(error)) return 'aborted';
  const message = getErrorMessage(error);
  if (MISSING_BOOK_PATTERNS.some((pattern) => pattern.test(message))) return 'not_found';
  return 'read_failed';
}

export function isLorebookNotFoundError(error: unknown): boolean {
  return classifyLorebookReadError(error) === 'not_found';
}

function toLorebookReadError(error: unknown, bookName: string): LorebookReadError {
  if (error instanceof LorebookReadError) return error;
  const code = classifyLorebookReadError(error);
  return new LorebookReadError(code, bookName, undefined, error);
}

// ─── Host access ────────────────────────────────────────────────────────────

type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getFunction(target: unknown, name: string): AnyFunction | null {
  if (!isRecord(target)) return null;
  const fn = target[name];
  return typeof fn === 'function' ? (fn as AnyFunction) : null;
}

function getNested(value: unknown, ...path: string[]): unknown {
  let current: unknown = value;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

function getGlobalObject(): Record<string, unknown> {
  return globalThis as unknown as Record<string, unknown>;
}

function getHostContext(): HostContext | null {
  try {
    const host = getGlobalObject().SillyTavern;
    if (!isRecord(host)) return null;
    const getContext = host.getContext;
    if (typeof getContext !== 'function') return null;
    const context = (getContext as AnyFunction).call(host);
    return isRecord(context) ? (context as unknown as HostContext) : null;
  } catch {
    return null;
  }
}

function getTavernHelper(): Record<string, unknown> | null {
  try {
    const helper = getGlobalObject().TavernHelper;
    return isRecord(helper) ? helper : null;
  } catch {
    return null;
  }
}

// ─── Entry format normalization ─────────────────────────────────────────────

const WORLD_BOOK_POSITIONS: readonly WorldbookPosition[] = [
  'before_character_definition',
  'after_character_definition',
  'before_example_messages',
  'after_example_messages',
  'before_author_note',
  'after_author_note',
  'at_depth_as_system',
  'at_depth_as_assistant',
  'at_depth_as_user',
];
const POSITION_SET = new Set<string>(WORLD_BOOK_POSITIONS);

const ENTRY_TYPE_VALUES: readonly WorldbookEntryType[] = ['constant', 'selective', 'vectorized'];
const ENTRY_TYPE_SET = new Set<string>(ENTRY_TYPE_VALUES);

const LOGIC_VALUES: readonly WorldbookLogic[] = ['and_any', 'and_all', 'not_all', 'not_any'];
const LOGIC_SET = new Set<string>(LOGIC_VALUES);

function isWorldbookPosition(value: unknown): value is WorldbookPosition {
  return typeof value === 'string' && POSITION_SET.has(value);
}

function isWorldbookEntryType(value: unknown): value is WorldbookEntryType {
  return typeof value === 'string' && ENTRY_TYPE_SET.has(value);
}

function isWorldbookLogic(value: unknown): value is WorldbookLogic {
  return typeof value === 'string' && LOGIC_SET.has(value);
}

const NATIVE_POSITION_TO_FLAT: Record<number, WorldbookPosition> = {
  0: 'before_character_definition',
  1: 'after_character_definition',
  2: 'before_author_note',
  3: 'after_author_note',
  5: 'before_example_messages',
  6: 'after_example_messages',
};

const NATIVE_ROLE_TO_POSITION: Record<number, WorldbookPosition> = {
  0: 'at_depth_as_system',
  1: 'at_depth_as_user',
  2: 'at_depth_as_assistant',
};

const FLAT_POSITION_TO_NATIVE: Record<WorldbookPosition, { position: number; role: number }> = {
  before_character_definition: { position: 0, role: 0 },
  after_character_definition: { position: 1, role: 0 },
  before_author_note: { position: 2, role: 0 },
  after_author_note: { position: 3, role: 0 },
  at_depth_as_system: { position: 4, role: 0 },
  at_depth_as_user: { position: 4, role: 1 },
  at_depth_as_assistant: { position: 4, role: 2 },
  before_example_messages: { position: 5, role: 0 },
  after_example_messages: { position: 6, role: 0 },
};

const NATIVE_LOGIC_TO_FLAT: Record<number, WorldbookLogic> = {
  0: 'and_any',
  1: 'not_all',
  2: 'not_any',
  3: 'and_all',
};

const FLAT_LOGIC_TO_NATIVE: Record<WorldbookLogic, number> = {
  and_any: 0,
  not_all: 1,
  not_any: 2,
  and_all: 3,
};

const WORLDBOOK_ENTRY_FIELDS = [
  'uid',
  'display_index',
  'comment',
  'name',
  'enabled',
  'type',
  'position',
  'depth',
  'order',
  'probability',
  'keys',
  'logic',
  'filters',
  'scan_depth',
  'case_sensitive',
  'match_whole_words',
  'use_group_scoring',
  'automation_id',
  'exclude_recursion',
  'prevent_recursion',
  'delay_until_recursion',
  'content',
  'group',
  'group_prioritized',
  'group_weight',
  'sticky',
  'cooldown',
  'delay',
] as const;

/** Native fields modeled by the flat entry format; everything else is host-only state. */
const NATIVE_MODELED_FIELDS = new Set<string>([
  'uid',
  'key',
  'keysecondary',
  'comment',
  'content',
  'constant',
  'vectorized',
  'selective',
  'selectiveLogic',
  'order',
  'position',
  'role',
  'depth',
  'disable',
  'excludeRecursion',
  'preventRecursion',
  'delayUntilRecursion',
  'probability',
  'group',
  'groupOverride',
  'groupWeight',
  'scanDepth',
  'caseSensitive',
  'matchWholeWords',
  'useGroupScoring',
  'automationId',
  'sticky',
  'cooldown',
  'delay',
  'displayIndex',
]);

function toFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toUid(value: unknown): number | null {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 ? value : null;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function coerceUid(value: unknown, fallback: number): number {
  return toUid(value) ?? fallback;
}

function stringifyKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => (item instanceof RegExp ? String(item) : String(item ?? '')));
}

function toNativeDelayUntil(value: unknown): number {
  if (value === true) return 1;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  return 0;
}

function toFlatDelayUntil(value: unknown): boolean | number {
  if (value === true) return true;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  return false;
}

function normalizeFlatEntry(raw: Record<string, unknown>, fallbackUid: number, displayFallback: number): WorldbookEntry {
  const uid = coerceUid(raw.uid, fallbackUid);
  const entry: WorldbookEntry = {
    uid,
    display_index: toFiniteNumber(raw.display_index) ?? displayFallback,
    comment: typeof raw.comment === 'string' ? raw.comment : '',
    enabled: raw.enabled !== false,
    type: isWorldbookEntryType(raw.type) ? raw.type : 'selective',
    position: isWorldbookPosition(raw.position) ? raw.position : 'before_character_definition',
    depth: toFiniteNumber(raw.depth),
    order: toFiniteNumber(raw.order) ?? 100,
    probability: toFiniteNumber(raw.probability) ?? 100,
    keys: stringifyKeys(raw.keys ?? raw.key),
    logic: isWorldbookLogic(raw.logic) ? raw.logic : 'and_any',
    filters: stringifyKeys(raw.filters ?? raw.keysecondary),
    scan_depth: toFiniteNumber(raw.scan_depth) ?? 'same_as_global',
    case_sensitive: typeof raw.case_sensitive === 'boolean' ? raw.case_sensitive : 'same_as_global',
    match_whole_words: typeof raw.match_whole_words === 'boolean' ? raw.match_whole_words : 'same_as_global',
    use_group_scoring: typeof raw.use_group_scoring === 'boolean' ? raw.use_group_scoring : 'same_as_global',
    automation_id: typeof raw.automation_id === 'string' && raw.automation_id ? raw.automation_id : null,
    exclude_recursion: raw.exclude_recursion === true,
    prevent_recursion: raw.prevent_recursion === true,
    delay_until_recursion: toFlatDelayUntil(raw.delay_until_recursion),
    content: typeof raw.content === 'string' ? raw.content : '',
    group: typeof raw.group === 'string' ? raw.group : '',
    group_prioritized: raw.group_prioritized === true,
    group_weight: toFiniteNumber(raw.group_weight) ?? 100,
    sticky: toFiniteNumber(raw.sticky),
    cooldown: toFiniteNumber(raw.cooldown),
    delay: toFiniteNumber(raw.delay),
  };
  if ('name' in raw) entry.name = typeof raw.name === 'string' ? raw.name : '';
  return entry;
}

/** Converts a host-native ST world info entry to the flat ACU entry format. */
export function nativeEntryToWorldbookEntry(
  raw: Partial<NativeWorldbookEntry> & Record<string, unknown>,
  fallbackUid = 0,
): WorldbookEntry {
  const uid = coerceUid(raw.uid, fallbackUid);
  const positionCode = toFiniteNumber(raw.position) ?? 0;
  let position: WorldbookPosition;
  let depth: number | null;
  if (positionCode === 4) {
    const role = toFiniteNumber(raw.role) ?? 0;
    position = NATIVE_ROLE_TO_POSITION[role] ?? 'at_depth_as_system';
    depth = toFiniteNumber(raw.depth);
  } else {
    position = NATIVE_POSITION_TO_FLAT[positionCode] ?? 'before_character_definition';
    depth = null;
  }
  const entry: WorldbookEntry = {
    uid,
    display_index: toFiniteNumber(raw.displayIndex) ?? uid,
    comment: typeof raw.comment === 'string' ? raw.comment : '',
    enabled: raw.disable !== true,
    type: raw.constant === true ? 'constant' : raw.vectorized === true ? 'vectorized' : 'selective',
    position,
    depth,
    order: toFiniteNumber(raw.order) ?? 100,
    probability: toFiniteNumber(raw.probability) ?? 100,
    keys: stringifyKeys(raw.key),
    logic: NATIVE_LOGIC_TO_FLAT[toFiniteNumber(raw.selectiveLogic) ?? 0] ?? 'and_any',
    filters: stringifyKeys(raw.keysecondary),
    scan_depth: toFiniteNumber(raw.scanDepth) ?? 'same_as_global',
    case_sensitive: typeof raw.caseSensitive === 'boolean' ? raw.caseSensitive : 'same_as_global',
    match_whole_words: typeof raw.matchWholeWords === 'boolean' ? raw.matchWholeWords : 'same_as_global',
    use_group_scoring: typeof raw.useGroupScoring === 'boolean' ? raw.useGroupScoring : 'same_as_global',
    automation_id: typeof raw.automationId === 'string' && raw.automationId ? raw.automationId : null,
    exclude_recursion: raw.excludeRecursion === true,
    prevent_recursion: raw.preventRecursion === true,
    delay_until_recursion: toFlatDelayUntil(raw.delayUntilRecursion),
    content: typeof raw.content === 'string' ? raw.content : '',
    group: typeof raw.group === 'string' ? raw.group : '',
    group_prioritized: raw.groupOverride === true,
    group_weight: toFiniteNumber(raw.groupWeight) ?? 100,
    sticky: toFiniteNumber(raw.sticky),
    cooldown: toFiniteNumber(raw.cooldown),
    delay: toFiniteNumber(raw.delay),
  };
  if ('name' in raw) entry.name = typeof raw.name === 'string' ? raw.name : '';
  return entry;
}

/** Defaults matching SillyTavern world-info.js `newWorldInfoEntryTemplate`. */
function createNativeEntryDefaults(): Record<string, unknown> {
  return {
    uid: 0,
    displayIndex: 0,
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
    matchPersonaDescription: false,
    matchCharacterDescription: false,
    matchCharacterPersonality: false,
    matchCharacterDepthPrompt: false,
    matchScenario: false,
    matchCreatorNotes: false,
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

/** Complete native fields for a desired flat entry (replace semantics). */
function buildNativeModeledFields(entry: Partial<WorldbookEntry>, uid: number): Record<string, unknown> {
  const type: WorldbookEntryType = isWorldbookEntryType(entry.type) ? entry.type : 'selective';
  const position: WorldbookPosition = isWorldbookPosition(entry.position) ? entry.position : 'before_character_definition';
  const logic: WorldbookLogic = isWorldbookLogic(entry.logic) ? entry.logic : 'and_any';
  const depth = toFiniteNumber(entry.depth);
  const positionMapping = FLAT_POSITION_TO_NATIVE[position];
  return {
    key: stringifyKeys(entry.keys),
    keysecondary: stringifyKeys(entry.filters),
    comment: typeof entry.comment === 'string' ? entry.comment : '',
    content: typeof entry.content === 'string' ? entry.content : '',
    constant: type === 'constant',
    vectorized: type === 'vectorized',
    selective: type === 'selective',
    selectiveLogic: FLAT_LOGIC_TO_NATIVE[logic],
    order: toFiniteNumber(entry.order) ?? 100,
    position: positionMapping.position,
    role: positionMapping.role,
    disable: entry.enabled === false,
    excludeRecursion: entry.exclude_recursion === true,
    preventRecursion: entry.prevent_recursion === true,
    delayUntilRecursion: toNativeDelayUntil(entry.delay_until_recursion),
    probability: toFiniteNumber(entry.probability) ?? 100,
    depth: depth ?? 4,
    group: typeof entry.group === 'string' ? entry.group : '',
    groupOverride: entry.group_prioritized === true,
    groupWeight: toFiniteNumber(entry.group_weight) ?? 100,
    scanDepth: toFiniteNumber(entry.scan_depth),
    caseSensitive: typeof entry.case_sensitive === 'boolean' ? entry.case_sensitive : null,
    matchWholeWords: typeof entry.match_whole_words === 'boolean' ? entry.match_whole_words : null,
    useGroupScoring: typeof entry.use_group_scoring === 'boolean' ? entry.use_group_scoring : null,
    automationId: typeof entry.automation_id === 'string' ? entry.automation_id : '',
    sticky: toFiniteNumber(entry.sticky),
    cooldown: toFiniteNumber(entry.cooldown),
    delay: toFiniteNumber(entry.delay),
    displayIndex: toFiniteNumber(entry.display_index) ?? uid,
  };
}

/** Maps only fields that are present on the patch (upsert semantics). */
function buildNativePatchFromFlat(entry: Partial<WorldbookEntry>): Record<string, unknown> {
  const patch = entry as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if ('comment' in patch) out.comment = typeof patch.comment === 'string' ? patch.comment : '';
  if ('enabled' in patch) out.disable = patch.enabled === false;
  if ('content' in patch) out.content = typeof patch.content === 'string' ? patch.content : '';
  if ('probability' in patch) out.probability = toFiniteNumber(patch.probability) ?? 100;
  if ('keys' in patch) out.key = stringifyKeys(patch.keys);
  if ('filters' in patch) out.keysecondary = stringifyKeys(patch.filters);
  if ('order' in patch) out.order = toFiniteNumber(patch.order) ?? 100;
  if ('group' in patch) out.group = typeof patch.group === 'string' ? patch.group : '';
  if ('group_prioritized' in patch) out.groupOverride = patch.group_prioritized === true;
  if ('group_weight' in patch) out.groupWeight = toFiniteNumber(patch.group_weight) ?? 100;
  if ('automation_id' in patch) out.automationId = typeof patch.automation_id === 'string' ? patch.automation_id : '';
  if ('exclude_recursion' in patch) out.excludeRecursion = patch.exclude_recursion === true;
  if ('prevent_recursion' in patch) out.preventRecursion = patch.prevent_recursion === true;
  if ('delay_until_recursion' in patch) out.delayUntilRecursion = toNativeDelayUntil(patch.delay_until_recursion);
  if ('scan_depth' in patch) out.scanDepth = toFiniteNumber(patch.scan_depth);
  if ('case_sensitive' in patch) out.caseSensitive = typeof patch.case_sensitive === 'boolean' ? patch.case_sensitive : null;
  if ('match_whole_words' in patch) out.matchWholeWords = typeof patch.match_whole_words === 'boolean' ? patch.match_whole_words : null;
  if ('use_group_scoring' in patch) out.useGroupScoring = typeof patch.use_group_scoring === 'boolean' ? patch.use_group_scoring : null;
  if ('sticky' in patch) out.sticky = toFiniteNumber(patch.sticky);
  if ('cooldown' in patch) out.cooldown = toFiniteNumber(patch.cooldown);
  if ('delay' in patch) out.delay = toFiniteNumber(patch.delay);
  if ('logic' in patch && isWorldbookLogic(patch.logic)) out.selectiveLogic = FLAT_LOGIC_TO_NATIVE[patch.logic];
  if ('type' in patch && isWorldbookEntryType(patch.type)) {
    out.constant = patch.type === 'constant';
    out.vectorized = patch.type === 'vectorized';
    out.selective = patch.type === 'selective';
  }
  if ('position' in patch && isWorldbookPosition(patch.position)) {
    const mapping = FLAT_POSITION_TO_NATIVE[patch.position];
    out.position = mapping.position;
    out.role = mapping.role;
  }
  if ('depth' in patch) {
    const depth = toFiniteNumber(patch.depth);
    if (depth !== null) out.depth = depth;
  }
  if ('display_index' in patch) {
    const displayIndex = toFiniteNumber(patch.display_index);
    if (displayIndex !== null) out.displayIndex = displayIndex;
  }
  return out;
}

function buildNativeEntryFromFlat(
  entry: Partial<WorldbookEntry>,
  uid: number,
  existingNative?: Record<string, unknown> | null,
): NativeWorldbookEntry {
  const result: Record<string, unknown> = createNativeEntryDefaults();
  if (existingNative) {
    // Preserve host-only fields (match flags, addMemo, useProbability, ...) of an updated entry.
    for (const [key, value] of Object.entries(existingNative)) {
      if (!NATIVE_MODELED_FIELDS.has(key)) result[key] = value;
    }
  }
  Object.assign(result, buildNativeModeledFields(entry, uid), { uid });
  return result as unknown as NativeWorldbookEntry;
}

/** Converts a flat ACU entry to a host-native ST entry (preserving unmodeled fields when `existing` is given). */
export function worldbookEntryToNativeEntry(
  entry: Partial<WorldbookEntry>,
  uid?: number,
  existing?: Partial<NativeWorldbookEntry> | null,
): NativeWorldbookEntry {
  const resolvedUid = uid ?? toUid(entry.uid) ?? 0;
  return buildNativeEntryFromFlat(entry, resolvedUid, isRecord(existing) ? existing : null);
}

function isFlatEntryShape(raw: Record<string, unknown>): boolean {
  return (
    Array.isArray(raw.keys) ||
    typeof raw.enabled === 'boolean' ||
    typeof raw.position === 'string' ||
    (typeof raw.type === 'string' && !('constant' in raw))
  );
}

function normalizeHostEntry(raw: Record<string, unknown>, fallbackUid: number, displayFallback: number): WorldbookEntry {
  return isFlatEntryShape(raw)
    ? normalizeFlatEntry(raw, fallbackUid, displayFallback)
    : nativeEntryToWorldbookEntry(raw as Partial<NativeWorldbookEntry> & Record<string, unknown>, fallbackUid);
}

function compareEntriesByUid(left: WorldbookEntry, right: WorldbookEntry): number {
  return left.uid - right.uid;
}

interface NativeEntryRecord {
  key: string;
  entry: WorldbookEntry;
}

function readNativeRecords(data: HostWorldbookData, bookName: string): NativeEntryRecord[] {
  const dict = data.entries as Record<string, unknown>;
  const records: Array<NativeEntryRecord & { position: number }> = [];
  let position = 0;
  for (const key of Object.keys(dict)) {
    const raw = dict[key];
    if (!isRecord(raw)) {
      throw new LorebookReadError('invalid_response', bookName, `世界书 "${bookName}" 的条目字典包含非对象条目。`);
    }
    const entry = normalizeHostEntry(raw, toUid(key) ?? position, position);
    records.push({ key, entry, position });
    position += 1;
  }
  records.sort((left, right) => left.entry.uid - right.entry.uid || left.position - right.position);
  return records.map(({ key, entry }) => ({ key, entry }));
}

// ─── Name matching ──────────────────────────────────────────────────────────

// Invisible format characters: zero-width, direction control, joiners, BOM and variation selectors.
const INVISIBLE_NAME_CHARS = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\uFE00-\uFE0F]|\uDB40[\uDD00-\uDDEF]/g;

/** Normalized key used only for worldbook name comparison, never for host lookups. */
export function normalizeWorldbookNameForMatch(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(INVISIBLE_NAME_CHARS, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeNameList(list: unknown): string[] {
  const names: string[] = [];
  if (!Array.isArray(list)) return names;
  for (const item of list) {
    const name = typeof item === 'string' ? item : isRecord(item) && typeof item.name === 'string' ? item.name : '';
    if (name.trim() === '') continue;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/**
 * Resolves a requested name to the exact host name from a live list. Raw
 * byte-identical matches win; trimmed/normalized matches must be unique.
 * Returned names are always the host's raw names (never trimmed).
 */
export function resolveWorldbookNameFromList(requestedName: unknown, bookNames: readonly unknown[]): string | null {
  const requestedRaw = String(requestedName ?? '');
  const requested = requestedRaw.trim();
  if (!requested || !Array.isArray(bookNames)) return null;
  const available = normalizeNameList(bookNames);
  if (available.includes(requestedRaw)) return requestedRaw;
  const trimmedMatches = available.filter((name) => name.trim() === requested);
  if (trimmedMatches.length === 1) return trimmedMatches[0];
  if (trimmedMatches.length > 1) return null;
  const matchKey = normalizeWorldbookNameForMatch(requested);
  if (!matchKey) return null;
  const normalizedMatches = available.filter((name) => normalizeWorldbookNameForMatch(name) === matchKey);
  return normalizedMatches.length === 1 ? normalizedMatches[0] : null;
}

// ─── Reading ────────────────────────────────────────────────────────────────

function assertValidBookName(bookName: unknown): asserts bookName is string {
  if (typeof bookName !== 'string' || bookName.trim() === '') {
    throw new LorebookReadError('invalid_book_name', typeof bookName === 'string' ? bookName : '');
  }
}

function interpretHostWorldbookData(raw: unknown, bookName: string): HostWorldbookData | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw) || !isRecord(raw.entries)) {
    throw new LorebookReadError('invalid_response', bookName);
  }
  return raw as unknown as HostWorldbookData;
}

interface NativeBookRead {
  bookName: string;
  data: HostWorldbookData;
}

async function readNativeBook(ctx: HostContext, requestedName: string): Promise<NativeBookRead> {
  const loadWorldInfo = getFunction(ctx, 'loadWorldInfo');
  if (!loadWorldInfo) throw new LorebookReadError('api_unavailable', requestedName);

  let missingError: LorebookReadError | null = null;
  try {
    const raw = await loadWorldInfo.call(ctx, requestedName);
    const data = interpretHostWorldbookData(raw, requestedName);
    if (data) return { bookName: requestedName, data };
  } catch (error) {
    const readError = error instanceof LorebookReadError ? error : toLorebookReadError(error, requestedName);
    if (readError.code !== 'not_found') throw readError;
    missingError = readError;
  }

  // Missing under the requested spelling: retry once with the unique live-list match.
  const resolvedName = resolveWorldbookNameFromList(requestedName, await listWorldbookNames());
  if (resolvedName && resolvedName !== requestedName) {
    try {
      const raw = await loadWorldInfo.call(ctx, resolvedName);
      const data = interpretHostWorldbookData(raw, resolvedName);
      if (data) {
        logWarn('[WorldbookGateway] 世界书名称存在差异，已使用宿主真实名称重试读取。', { requestedName, resolvedName });
        return { bookName: resolvedName, data };
      }
    } catch (retryError) {
      // Keep the original not-found classification and cause; retry details stay diagnostic.
      logWarn('[WorldbookGateway] 使用宿主真实名称重试读取世界书失败。', {
        requestedName,
        resolvedName,
        errorCategory: retryError instanceof LorebookReadError ? retryError.code : classifyLorebookReadError(retryError),
      });
    }
  }
  throw missingError ?? new LorebookReadError('not_found', requestedName);
}

async function readHelperEntries(helper: Record<string, unknown>, bookName: string): Promise<WorldbookEntry[]> {
  const getEntries = getFunction(helper, 'getLorebookEntries');
  if (!getEntries) throw new LorebookReadError('api_unavailable', bookName);
  let raw: unknown;
  try {
    raw = await getEntries.call(helper, bookName);
  } catch (error) {
    throw toLorebookReadError(error, bookName);
  }
  if (!Array.isArray(raw)) throw new LorebookReadError('invalid_response', bookName);
  const entries: WorldbookEntry[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    if (!isRecord(item)) {
      throw new LorebookReadError('invalid_response', bookName, `世界书 "${bookName}" 的条目列表包含非对象条目。`);
    }
    entries.push(normalizeFlatEntry(item, toUid(item.uid) ?? index, index));
  }
  return entries.sort(compareEntriesByUid);
}

interface WorldbookSnapshot {
  requestedName: string;
  bookName: string;
  entries: WorldbookEntry[];
  backend: 'native' | 'helper';
  native?: { context: HostContext; data: HostWorldbookData };
  helper?: Record<string, unknown>;
}

function buildNativeSnapshot(requestedName: string, context: HostContext, read: NativeBookRead): WorldbookSnapshot {
  const records = readNativeRecords(read.data, read.bookName);
  return {
    requestedName,
    bookName: read.bookName,
    entries: records.map((record) => record.entry),
    backend: 'native',
    native: { context, data: read.data },
  };
}

async function readWorldbookSnapshot(requestedName: string, forWrite: boolean): Promise<WorldbookSnapshot> {
  assertValidBookName(requestedName);
  const ctx = getHostContext();
  const helper = getTavernHelper();
  const hasNativeRead = !!ctx && !!getFunction(ctx, 'loadWorldInfo');
  const hasNativeWrite = hasNativeRead && !!getFunction(ctx, 'saveWorldInfo');
  const hasHelperRead = !!helper && !!getFunction(helper, 'getLorebookEntries');

  if (forWrite) {
    if (ctx && hasNativeWrite) {
      const read = await readNativeBook(ctx, requestedName);
      return buildNativeSnapshot(requestedName, ctx, read);
    }
    if (helper && hasHelperRead) {
      const entries = await readHelperEntries(helper, requestedName);
      return { requestedName, bookName: requestedName, entries, backend: 'helper', helper };
    }
    throw new LorebookWriteError('api_unavailable', requestedName, '世界书读写接口不可用。');
  }
  if (ctx && hasNativeRead) {
    const read = await readNativeBook(ctx, requestedName);
    return buildNativeSnapshot(requestedName, ctx, read);
  }
  if (helper && hasHelperRead) {
    const entries = await readHelperEntries(helper, requestedName);
    return { requestedName, bookName: requestedName, entries, backend: 'helper', helper };
  }
  throw new LorebookReadError('api_unavailable', requestedName);
}

// ─── Worldbook list ─────────────────────────────────────────────────────────

/**
 * Lists host worldbook names from the live host sources. Returns `[]` only
 * when no source is available; raw host names (including surrounding spaces)
 * are preserved.
 */
export async function listWorldbookNames(): Promise<string[]> {
  const ctx = getHostContext();
  if (ctx) {
    const getWorldInfoNames = getFunction(ctx, 'getWorldInfoNames');
    if (getWorldInfoNames) {
      try {
        const result = await getWorldInfoNames.call(ctx);
        if (Array.isArray(result)) return normalizeNameList(result);
      } catch {
        logWarn('[WorldbookGateway] getWorldInfoNames 调用失败，尝试其他世界书列表来源。');
      }
    }
    const contextNames = getNested(ctx, 'world_names');
    if (Array.isArray(contextNames)) return normalizeNameList(contextNames);
  }
  const globalNames = getNested(getGlobalObject(), 'world_names');
  if (Array.isArray(globalNames)) return normalizeNameList(globalNames);

  const helper = getTavernHelper();
  if (helper) {
    for (const methodName of ['getLorebooks', 'getWorldbookNames']) {
      const readNames = getFunction(helper, methodName);
      if (!readNames) continue;
      try {
        const result = await readNames.call(helper);
        if (Array.isArray(result)) return normalizeNameList(result);
      } catch {
        logWarn(`[WorldbookGateway] TavernHelper.${methodName} 调用失败。`);
      }
    }
  }
  logWarn('[WorldbookGateway] 世界书列表接口不可用，返回空列表。');
  return [];
}

// ─── Primary / active worldbooks ────────────────────────────────────────────

interface CharacterWorldbookBinding {
  primary: string | null;
  additional: string[];
}

function getCurrentCharacterRecord(ctx: HostContext | null): HostCharacter | null {
  if (!ctx) return null;
  const characters = ctx.characters;
  if (!Array.isArray(characters)) return null;
  const raw = ctx as unknown as Record<string, unknown>;
  const characterId = ctx.characterId ?? ctx.this_chid ?? raw.characterId;
  if (characterId === undefined || characterId === null || characterId === '') return null;
  const index = Number(characterId);
  if (!Number.isFinite(index)) return null;
  const character = characters[index];
  return isRecord(character) ? character : null;
}

function readCharacterPrimaryWorldbook(character: HostCharacter | null): string | null {
  if (!character || !isRecord(character)) return null;
  for (const extensions of [getNested(character, 'data', 'extensions'), character.extensions]) {
    if (!isRecord(extensions)) continue;
    const world = extensions.world;
    if (typeof world === 'string' && world.trim() !== '') return world;
  }
  return null;
}

function getAvatarBasename(character: HostCharacter | null): string {
  if (!character || typeof character.avatar !== 'string') return '';
  return character.avatar.replace(/\.[^./\\]+$/, '');
}

function parseHelperBinding(result: unknown): CharacterWorldbookBinding | null {
  if (!isRecord(result)) return null;
  const primary = typeof result.primary === 'string' && result.primary.trim() !== '' ? result.primary : null;
  const additional = Array.isArray(result.additional)
    ? normalizeNameList(result.additional)
    : [];
  return { primary, additional };
}

async function readHelperCharacterBinding(helper: Record<string, unknown>): Promise<CharacterWorldbookBinding | null> {
  let primary: string | null = null;
  let additional: string[] = [];
  let found = false;

  const readPrimary = getFunction(helper, 'getCurrentCharPrimaryLorebook');
  if (readPrimary) {
    try {
      const value = await readPrimary.call(helper);
      if (typeof value === 'string' && value.trim() !== '') {
        primary = value;
        found = true;
      }
    } catch {
      logWarn('[WorldbookGateway] TavernHelper.getCurrentCharPrimaryLorebook 调用失败。');
    }
  }

  const readLorebooks = getFunction(helper, 'getCharLorebooks');
  const readCharWorldbookNames = readLorebooks ? null : getFunction(helper, 'getCharWorldbookNames');
  const readBinding = readLorebooks ?? readCharWorldbookNames;
  if (readBinding) {
    try {
      const result = readLorebooks
        ? await readLorebooks.call(helper, { type: 'all' })
        : await readCharWorldbookNames!.call(helper, 'current');
      const parsed = parseHelperBinding(result);
      if (parsed) {
        if (parsed.primary) primary = parsed.primary;
        if (parsed.additional.length > 0) additional = parsed.additional;
        found = true;
      }
    } catch {
      logWarn('[WorldbookGateway] TavernHelper 角色世界书绑定读取失败。');
    }
  }
  if (!found) return null;
  return { primary, additional };
}

/** Returns the current character's primary worldbook name, or null when none is bound. */
export async function getPrimaryWorldbookName(): Promise<string | null> {
  const ctx = getHostContext();
  const nativePrimary = readCharacterPrimaryWorldbook(getCurrentCharacterRecord(ctx));
  if (nativePrimary) return nativePrimary;
  const helper = getTavernHelper();
  if (helper) {
    const binding = await readHelperCharacterBinding(helper);
    if (binding?.primary) return binding.primary;
  }
  return null;
}

interface DomSelectLike {
  selectedOptions?: ArrayLike<{ textContent?: string | null; label?: string; value?: string }>;
}

function collectNativeGlobalActiveNames(target: string[], ctx: HostContext | null): void {
  const sources: Array<Record<string, unknown> | null> = [
    ctx ? (ctx as unknown as Record<string, unknown>) : null,
    getGlobalObject(),
  ];
  for (const source of sources) {
    if (!source) continue;
    collectNameList(target, source.selected_world_info);
    collectNameList(target, getNested(source, 'world_info', 'globalSelect'));
    collectNameList(target, getNested(source, 'world_info_settings', 'world_info', 'globalSelect'));
    collectNameList(target, getNested(source, 'power_user', 'world_info', 'globalSelect'));
    collectNameList(target, getNested(source, 'powerUserSettings', 'world_info', 'globalSelect'));
  }
  const documentLike = getNested(getGlobalObject(), 'document') as { querySelector?: (selector: string) => unknown } | undefined;
  if (documentLike && typeof documentLike.querySelector === 'function') {
    try {
      const select = documentLike.querySelector('#world_info') as DomSelectLike | null;
      if (select?.selectedOptions) {
        for (const option of Array.from(select.selectedOptions)) {
          const value = String(option.textContent || option.label || option.value || '').trim();
          if (value) collectNameList(target, [value]);
        }
      }
    } catch {
      // DOM probe is best-effort.
    }
  }
}

async function collectHelperActiveGlobalNames(target: string[], helper: Record<string, unknown> | null): Promise<void> {
  const globals = getGlobalObject();
  for (const methodName of ['getGlobalWorldbookNames', 'getLorebookSettings']) {
    const helperOwnsMethod = !!helper && typeof helper[methodName] === 'function';
    const owner = helperOwnsMethod ? helper : globals;
    const read = getFunction(owner, methodName);
    if (!read) continue;
    try {
      const result = await read.call(owner);
      if (Array.isArray(result)) {
        collectNameList(target, result);
      } else if (isRecord(result)) {
        collectNameList(target, result.selected_global_lorebooks);
        collectNameList(target, result.selected_world_info);
        collectNameList(target, result.globalSelect);
      }
    } catch {
      logWarn(`[WorldbookGateway] ${methodName} 调用失败。`);
    }
  }
}

// The host world-info module is an ES module in TT dev builds; variable specifier keeps it out of bundling.
let hostWorldInfoModulePromise: Promise<Record<string, unknown> | null> | null = null;

async function loadHostWorldInfoModule(): Promise<Record<string, unknown> | null> {
  if (!hostWorldInfoModulePromise) {
    hostWorldInfoModulePromise = (async () => {
      try {
        const moduleUrl = ['/scripts', 'world-info.js'].join('/');
        const mod = await import(/* @vite-ignore */ moduleUrl);
        return isRecord(mod) ? mod : null;
      } catch {
        return null;
      }
    })();
  }
  const result = await hostWorldInfoModulePromise;
  if (!result) hostWorldInfoModulePromise = null;
  return result;
}

/** Reads active names exposed by the host `world-info.js` module namespace. */
export function collectActiveWorldbookNamesFromHostModule(hostModule: unknown): string[] {
  const names: string[] = [];
  if (!isRecord(hostModule)) return names;
  collectNameList(names, hostModule.selected_world_info);
  const getWorldInfoSettings = getFunction(hostModule, 'getWorldInfoSettings');
  if (getWorldInfoSettings) {
    try {
      collectNameList(names, getNested(getWorldInfoSettings.call(hostModule), 'world_info', 'globalSelect'));
    } catch {
      // Host settings probe is best-effort.
    }
  }
  return names;
}

function readCharLoreList(source: unknown): unknown[] | null {
  if (Array.isArray(source)) return source;
  if (!isRecord(source)) return null;
  if (Array.isArray(source.charLore)) return source.charLore;
  const nested = getNested(source, 'world_info', 'charLore');
  if (Array.isArray(nested)) return nested;
  const deep = getNested(source, 'world_info_settings', 'world_info', 'charLore');
  if (Array.isArray(deep)) return deep;
  return null;
}

function findCharLoreList(candidates: unknown[]): unknown[] | null {
  for (const candidate of candidates) {
    const list = readCharLoreList(candidate);
    if (list) return list;
  }
  return null;
}

function collectNameList(target: string[], list: unknown): void {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    const name = typeof item === 'string' ? item : isRecord(item) && typeof item.name === 'string' ? item.name : '';
    if (name.trim() === '') continue;
    if (!target.includes(name)) target.push(name);
  }
}

/**
 * Returns the active lorebook names for generation: active global books
 * (context/globals/DOM/host module/TavernHelper settings) plus the current
 * character's primary and additional bound books.
 */
export async function getActiveWorldbookNames(): Promise<string[]> {
  const names: string[] = [];
  const ctx = getHostContext();
  const ctxRecord = ctx ? (ctx as unknown as Record<string, unknown>) : null;
  const helper = getTavernHelper();

  collectNativeGlobalActiveNames(names, ctx);
  const hostModule = await loadHostWorldInfoModule();
  collectNameList(names, collectActiveWorldbookNamesFromHostModule(hostModule));
  await collectHelperActiveGlobalNames(names, helper);

  const character = getCurrentCharacterRecord(ctx);
  const nativePrimary = readCharacterPrimaryWorldbook(character);
  if (nativePrimary) collectNameList(names, [nativePrimary]);

  const charLoreSources: unknown[] = [hostModule];
  if (hostModule) {
    const getWorldInfoSettings = getFunction(hostModule, 'getWorldInfoSettings');
    if (getWorldInfoSettings) {
      try {
        charLoreSources.push(getWorldInfoSettings.call(hostModule));
      } catch {
        // Ignore host settings probe failure.
      }
    }
  }
  charLoreSources.push(ctxRecord, getGlobalObject());
  const avatarBase = getAvatarBasename(character);
  const charLore = findCharLoreList(charLoreSources);
  if (avatarBase && charLore) {
    const loreEntry = charLore.find((item) => isRecord(item) && item.name === avatarBase);
    if (isRecord(loreEntry)) collectNameList(names, loreEntry.extraBooks);
  }

  if (helper) {
    const binding = await readHelperCharacterBinding(helper);
    if (binding) {
      if (binding.primary) collectNameList(names, [binding.primary]);
      collectNameList(names, binding.additional);
    }
  }
  return names;
}

// ─── Write helpers ──────────────────────────────────────────────────────────

const pendingBookWrites = new Map<string, Promise<void>>();

/** Serializes read-modify-write mutations per book; a failed write never blocks the next one. */
function withBookWriteLock<T>(bookName: string, task: () => Promise<T>): Promise<T> {
  const previous = pendingBookWrites.get(bookName) ?? Promise.resolve();
  const run = previous.then(task, task);
  const settled: Promise<void> = run.then(
    (): void => undefined,
    (): void => undefined,
  );
  pendingBookWrites.set(bookName, settled);
  void settled.then(() => {
    if (pendingBookWrites.get(bookName) === settled) pendingBookWrites.delete(bookName);
  });
  return run;
}

function computeNextUid(existingUids: readonly number[], requestedUids: ReadonlyArray<number | null>): number {
  let max = -1;
  for (const uid of existingUids) if (uid > max) max = uid;
  for (const uid of requestedUids) if (uid !== null && uid > max) max = uid;
  return max + 1;
}

function notifyHostWorldbookListChanged(context: HostContext): void {
  const updateWorldInfoList = getFunction(context, 'updateWorldInfoList');
  if (!updateWorldInfoList) return;
  try {
    // Best-effort list refresh; a failure must not turn a committed save into an error.
    void Promise.resolve(updateWorldInfoList.call(context)).catch((): void => undefined);
  } catch {
    // Ignore refresh failures.
  }
}

async function writeNativeBook(
  context: HostContext,
  bookName: string,
  data: HostWorldbookData,
  entries: Record<string, NativeWorldbookEntry>,
): Promise<void> {
  const saveWorldInfo = getFunction(context, 'saveWorldInfo');
  if (!saveWorldInfo) throw new LorebookWriteError('api_unavailable', bookName, '世界书写入接口不可用。');
  const nextData: HostWorldbookData = { ...data, entries };
  try {
    await saveWorldInfo.call(context, bookName, nextData, true);
  } catch (error) {
    throw new LorebookWriteError('write_failed', bookName, `保存世界书 "${bookName}" 失败。`, error);
  }
  notifyHostWorldbookListChanged(context);
}

function assertEntryList(entries: unknown, bookName: string): asserts entries is readonly WorldbookEntry[] {
  if (!Array.isArray(entries)) {
    throw new LorebookWriteError('invalid_entry', bookName, '世界书条目列表必须是数组。');
  }
  entries.forEach((entry, index) => {
    if (!isRecord(entry)) {
      throw new LorebookWriteError('invalid_entry', bookName, `第 ${index + 1} 个世界书条目不是对象。`);
    }
  });
}

function assertUpsertEntries(entries: unknown, bookName: string): asserts entries is readonly WorldbookEntry[] {
  assertEntryList(entries, bookName);
  entries.forEach((entry, index) => {
    const hasUid = toUid(entry.uid) !== null;
    const hasComment = typeof entry.comment === 'string' && entry.comment.trim() !== '';
    if (!hasUid && !hasComment) {
      throw new LorebookWriteError('invalid_entry', bookName, `第 ${index + 1} 个世界书条目缺少 uid 或 comment，无法去重。`);
    }
  });
}

// ─── Native mutations ───────────────────────────────────────────────────────

async function saveNativeEntries(snapshot: WorldbookSnapshot, entries: readonly WorldbookEntry[]): Promise<WorldbookEntry[]> {
  const native = snapshot.native!;
  const originalDict = native.data.entries as Record<string, unknown>;
  const nextEntries: Record<string, NativeWorldbookEntry> = {};
  const usedUids = new Set<number>();
  const nextUid = computeNextUid(
    snapshot.entries.map((entry) => entry.uid),
    entries.map((entry) => toUid(entry.uid)),
  );
  let allocatedUid = nextUid;
  const written: WorldbookEntry[] = [];

  for (const input of entries) {
    const explicitUid = toUid(input.uid);
    const uid = explicitUid !== null && !usedUids.has(explicitUid) ? explicitUid : allocatedUid++;
    usedUids.add(uid);
    const existingNative = isRecord(originalDict[String(uid)]) ? (originalDict[String(uid)] as Record<string, unknown>) : null;
    const nativeEntry = buildNativeEntryFromFlat(input, uid, existingNative);
    nextEntries[String(uid)] = nativeEntry;
    written.push(nativeEntryToWorldbookEntry(nativeEntry, uid));
  }

  await writeNativeBook(native.context, snapshot.bookName, native.data, nextEntries);
  return written.sort(compareEntriesByUid);
}

function upsertNativeEntry(
  snapshot: WorldbookSnapshot,
  entries: readonly WorldbookEntry[],
): Promise<WorldbookEntry[]> {
  const native = snapshot.native!;
  const originalDict = native.data.entries as Record<string, Record<string, unknown>>;
  const nextDict: Record<string, Record<string, unknown>> = {};
  for (const key of Object.keys(originalDict)) nextDict[key] = { ...originalDict[key] };

  const keyByUid = new Map<number, string>();
  const keyByComment = new Map<string, string>();
  const commentByKey = new Map<string, string>();
  const uidByKey = new Map<string, number>();
  const records = readNativeRecords(native.data, snapshot.bookName);
  for (const { key, entry } of records) {
    keyByUid.set(entry.uid, key);
    uidByKey.set(key, entry.uid);
    commentByKey.set(key, entry.comment);
    if (entry.comment && !keyByComment.has(entry.comment)) keyByComment.set(entry.comment, key);
  }

  let allocatedUid = computeNextUid(
    snapshot.entries.map((entry) => entry.uid),
    entries.map((entry) => toUid(entry.uid)),
  );
  let changed = false;
  for (const input of entries) {
    const inputUid = toUid(input.uid);
    const inputComment = typeof input.comment === 'string' ? input.comment : '';
    let targetKey: string | null = null;
    if (inputUid !== null) {
      targetKey = keyByUid.get(inputUid) ?? null;
    } else {
      targetKey = keyByComment.get(inputComment) ?? null;
    }
    if (targetKey !== null) {
      const base = nextDict[targetKey];
      const patch = buildNativePatchFromFlat(input);
      const patched: Record<string, unknown> = {
        ...base,
        ...patch,
        uid: uidByKey.get(targetKey) ?? 0,
      };
      const oldComment = commentByKey.get(targetKey) ?? '';
      const newComment = typeof patched.comment === 'string' ? patched.comment : '';
      if (oldComment !== newComment) {
        if (keyByComment.get(oldComment) === targetKey) keyByComment.delete(oldComment);
        if (newComment && !keyByComment.has(newComment)) keyByComment.set(newComment, targetKey);
        commentByKey.set(targetKey, newComment);
      }
      nextDict[targetKey] = patched;
      changed = true;
      continue;
    }

    const uid = inputUid !== null && !Object.prototype.hasOwnProperty.call(nextDict, String(inputUid))
      ? inputUid
      : allocatedUid++;
    const patch = buildNativePatchFromFlat(input);
    const created: Record<string, unknown> = {
      ...createNativeEntryDefaults(),
      ...patch,
      uid,
      displayIndex: toFiniteNumber(patch.displayIndex) ?? uid,
    };
    const newKey = String(uid);
    nextDict[newKey] = created;
    uidByKey.set(newKey, uid);
    keyByUid.set(uid, newKey);
    const newComment = typeof created.comment === 'string' ? created.comment : '';
    commentByKey.set(newKey, newComment);
    if (newComment && !keyByComment.has(newComment)) keyByComment.set(newComment, newKey);
    changed = true;
  }

  if (!changed) return Promise.resolve(snapshot.entries);
  const written = nextDict as unknown as Record<string, NativeWorldbookEntry>;
  return writeNativeBook(native.context, snapshot.bookName, native.data, written).then(() => {
    const data: HostWorldbookData = { ...native.data, entries: written };
    return readNativeRecords(data, snapshot.bookName).map((record) => record.entry);
  });
}

async function deleteNativeEntries(
  snapshot: WorldbookSnapshot,
  predicate: (entry: WorldbookEntry, index: number) => boolean,
): Promise<WorldbookEntry[]> {
  const native = snapshot.native!;
  const originalDict = native.data.entries as Record<string, unknown>;
  const records = readNativeRecords(native.data, snapshot.bookName);
  const removedKeys = new Set<string>();
  const remaining: WorldbookEntry[] = [];
  records.forEach((record, index) => {
    if (predicate(record.entry, index)) removedKeys.add(record.key);
    else remaining.push(record.entry);
  });
  if (removedKeys.size === 0) return snapshot.entries;
  const nextDict: Record<string, NativeWorldbookEntry> = {};
  for (const key of Object.keys(originalDict)) {
    if (!removedKeys.has(key)) nextDict[key] = originalDict[key] as NativeWorldbookEntry;
  }
  await writeNativeBook(native.context, snapshot.bookName, native.data, nextDict);
  return remaining;
}

// ─── TavernHelper fallback mutations ────────────────────────────────────────

async function callHelperWrite(
  helper: Record<string, unknown>,
  bookName: string,
  methodName: string,
  args: unknown[],
  unavailableMessage: string,
): Promise<unknown> {
  const fn = getFunction(helper, methodName);
  if (!fn) throw new LorebookWriteError('api_unavailable', bookName, unavailableMessage);
  try {
    return await fn.call(helper, ...args);
  } catch (error) {
    throw new LorebookWriteError('write_failed', bookName, `调用 TavernHelper.${methodName} 写入世界书失败。`, error);
  }
}

function stripUidForCreate(entry: WorldbookEntry): Record<string, unknown> {
  const { uid: _uid, display_index: _displayIndex, ...rest } = entry;
  return rest;
}

async function createHelperEntries(
  helper: Record<string, unknown>,
  bookName: string,
  entries: readonly WorldbookEntry[],
): Promise<WorldbookEntry[]> {
  if (entries.length === 0) return [];
  const result = await callHelperWrite(
    helper,
    bookName,
    'createLorebookEntries',
    [bookName, entries.map(stripUidForCreate)],
    '当前世界书接口不支持创建条目。',
  );
  const newUids = isRecord(result) && Array.isArray(result.new_uids) ? result.new_uids : null;
  if (!newUids || newUids.length !== entries.length) {
    throw new LorebookWriteError('write_failed', bookName, '世界书宿主未返回全部新建条目的 UID。');
  }
  return entries
    .map((entry, index) => {
      const uid = coerceUid(newUids[index], entry.uid);
      return { ...entry, uid, display_index: uid };
    })
    .sort(compareEntriesByUid);
}

async function setHelperEntries(
  helper: Record<string, unknown>,
  bookName: string,
  entries: readonly WorldbookEntry[],
): Promise<void> {
  if (entries.length === 0) return;
  await callHelperWrite(
    helper,
    bookName,
    'setLorebookEntries',
    [bookName, entries.map((entry) => ({ ...entry }))],
    '当前世界书接口不支持更新条目。',
  );
}

async function deleteHelperEntries(
  helper: Record<string, unknown>,
  bookName: string,
  uids: readonly number[],
): Promise<void> {
  if (uids.length === 0) return;
  await callHelperWrite(
    helper,
    bookName,
    'deleteLorebookEntries',
    [bookName, [...uids]],
    '当前世界书接口不支持删除条目。',
  );
}

function pickPresentFlatFields(input: Record<string, unknown>): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const field of WORLDBOOK_ENTRY_FIELDS) {
    if (field === 'uid') continue;
    if (Object.prototype.hasOwnProperty.call(input, field)) picked[field] = input[field];
  }
  return picked;
}

function patchFlatEntry(target: WorldbookEntry, input: Partial<WorldbookEntry>): WorldbookEntry {
  const merged = { ...target, ...pickPresentFlatFields(input as Record<string, unknown>), uid: target.uid };
  return normalizeFlatEntry(merged, target.uid, target.display_index ?? target.uid);
}

async function saveViaHelper(snapshot: WorldbookSnapshot, entries: readonly WorldbookEntry[]): Promise<WorldbookEntry[]> {
  const helper = snapshot.helper!;
  const existingUids = new Set(snapshot.entries.map((entry) => entry.uid));
  const usedUids = new Set<number>();
  let allocatedUid = computeNextUid(
    snapshot.entries.map((entry) => entry.uid),
    entries.map((entry) => toUid(entry.uid)),
  );
  const desired: WorldbookEntry[] = entries.map((input) => {
    const explicitUid = toUid(input.uid);
    const uid = explicitUid !== null && !usedUids.has(explicitUid) ? explicitUid : allocatedUid++;
    usedUids.add(uid);
    return normalizeFlatEntry({ ...input, uid }, uid, uid);
  });
  const updates = desired.filter((entry) => existingUids.has(entry.uid));
  const creates = desired.filter((entry) => !existingUids.has(entry.uid));
  const staleUids = snapshot.entries.filter((entry) => !usedUids.has(entry.uid)).map((entry) => entry.uid);

  const created = await createHelperEntries(helper, snapshot.bookName, creates);
  await setHelperEntries(helper, snapshot.bookName, updates);
  await deleteHelperEntries(helper, snapshot.bookName, staleUids);
  return [...updates, ...created].sort(compareEntriesByUid);
}

async function upsertViaHelper(snapshot: WorldbookSnapshot, entries: readonly WorldbookEntry[]): Promise<WorldbookEntry[]> {
  if (entries.length === 0) return snapshot.entries;
  const helper = snapshot.helper!;
  const originalUids = new Set(snapshot.entries.map((entry) => entry.uid));
  const virtual: WorldbookEntry[] = snapshot.entries.map((entry) => ({ ...entry }));
  const updatedUids = new Set<number>();
  let allocatedUid = computeNextUid(
    snapshot.entries.map((entry) => entry.uid),
    entries.map((entry) => toUid(entry.uid)),
  );

  for (const input of entries) {
    const inputUid = toUid(input.uid);
    let targetIndex = -1;
    if (inputUid !== null) {
      targetIndex = virtual.findIndex((entry) => entry.uid === inputUid);
    } else {
      const comment = typeof input.comment === 'string' ? input.comment : '';
      targetIndex = virtual.findIndex((entry) => entry.comment === comment);
    }
    if (targetIndex >= 0) {
      const target = virtual[targetIndex];
      const patched = patchFlatEntry(target, input);
      virtual[targetIndex] = patched;
      if (originalUids.has(patched.uid)) updatedUids.add(patched.uid);
      continue;
    }
    const uid = inputUid !== null && !virtual.some((entry) => entry.uid === inputUid) ? inputUid : allocatedUid++;
    virtual.push(normalizeFlatEntry({ ...input, uid }, uid, uid));
  }

  const updates = virtual.filter((entry) => originalUids.has(entry.uid) && updatedUids.has(entry.uid));
  const creates = virtual.filter((entry) => !originalUids.has(entry.uid));
  const created = await createHelperEntries(helper, snapshot.bookName, creates);
  await setHelperEntries(helper, snapshot.bookName, updates);

  let createdCursor = 0;
  const result: WorldbookEntry[] = virtual.map((entry) => {
    if (originalUids.has(entry.uid)) return entry;
    const replacement = created[createdCursor];
    createdCursor += 1;
    return replacement ?? entry;
  });
  return result.sort(compareEntriesByUid);
}

async function deleteViaHelper(
  snapshot: WorldbookSnapshot,
  predicate: (entry: WorldbookEntry, index: number) => boolean,
): Promise<WorldbookEntry[]> {
  const helper = snapshot.helper!;
  const removedUids: number[] = [];
  const remaining: WorldbookEntry[] = [];
  snapshot.entries.forEach((entry, index) => {
    if (predicate(entry, index)) removedUids.push(entry.uid);
    else remaining.push(entry);
  });
  if (removedUids.length === 0) return snapshot.entries;
  await deleteHelperEntries(helper, snapshot.bookName, removedUids);
  return remaining;
}

// ─── Public CRUD ────────────────────────────────────────────────────────────

/**
 * Reads a worldbook's entries.
 * @throws {LorebookReadError} on missing API, missing book, malformed host payload or transport failure.
 * Returns `[]` only when the host successfully reports an empty `entries` dictionary.
 */
export async function getWorldbookEntries(bookName: string): Promise<WorldbookEntry[]> {
  const snapshot = await readWorldbookSnapshot(bookName, false);
  return snapshot.entries;
}

/**
 * Replaces the complete entry set of a worldbook (desired-state save).
 * Reads first so a failed read never clears the book. Entries whose `uid` is
 * omitted or duplicated receive fresh UIDs; unmodeled host fields of entries
 * keeping their UID are preserved.
 * @returns the saved entries (sorted by uid).
 */
export async function saveWorldbookEntries(bookName: string, entries: readonly WorldbookEntry[]): Promise<WorldbookEntry[]> {
  assertValidBookName(bookName);
  assertEntryList(entries, bookName);
  return withBookWriteLock(bookName, async () => {
    const snapshot = await readWorldbookSnapshot(bookName, true);
    return snapshot.backend === 'native' ? saveNativeEntries(snapshot, entries) : saveViaHelper(snapshot, entries);
  });
}

/**
 * Merges entries into a worldbook. Each incoming entry is matched by `uid`
 * when provided, otherwise by exact non-empty `comment`; matched entries are
 * patched with only the provided fields and unmatched entries are created.
 * Duplicates within the same batch resolve to the same entry.
 * @returns the book's entries after the upsert (sorted by uid).
 */
export async function upsertWorldbookEntries(bookName: string, entries: readonly WorldbookEntry[]): Promise<WorldbookEntry[]> {
  assertValidBookName(bookName);
  assertUpsertEntries(entries, bookName);
  return withBookWriteLock(bookName, async () => {
    const snapshot = await readWorldbookSnapshot(bookName, true);
    return snapshot.backend === 'native' ? upsertNativeEntry(snapshot, entries) : upsertViaHelper(snapshot, entries);
  });
}

export type WorldbookEntryPredicate = (entry: WorldbookEntry, index: number) => boolean;

/**
 * Deletes entries matching `predicate`. Reads first; a failed read aborts the
 * deletion. No write is issued when nothing matches.
 * @returns the remaining entries of the book (sorted by uid).
 */
export async function deleteWorldbookEntries(bookName: string, predicate: WorldbookEntryPredicate): Promise<WorldbookEntry[]> {
  assertValidBookName(bookName);
  if (typeof predicate !== 'function') {
    throw new LorebookWriteError('invalid_entry', bookName, '删除世界书条目需要提供判定函数。');
  }
  return withBookWriteLock(bookName, async () => {
    const snapshot = await readWorldbookSnapshot(bookName, true);
    return snapshot.backend === 'native' ? deleteNativeEntries(snapshot, predicate) : deleteViaHelper(snapshot, predicate);
  });
}
