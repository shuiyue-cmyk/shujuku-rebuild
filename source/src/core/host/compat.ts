/**
 * Host compatibility adapters: optional TavernHelper detection and lossless conversion
 * between SillyTavern native worldbook entries, TavernHelper formats, and the canonical
 * flat `WorldbookEntry` contract.
 */

import type {
  NativeWorldbookEntry,
  TavernHelperCompat,
  WorldbookEntry,
  WorldbookEntryType,
  WorldbookLogic,
  WorldbookPosition,
} from '../types/host';
import { getHostWindow } from './bridge';

const WORLDBOOK_TYPES: readonly WorldbookEntryType[] = ['constant', 'selective', 'vectorized'];
const WORLDBOOK_LOGICS: readonly WorldbookLogic[] = ['and_any', 'and_all', 'not_all', 'not_any'];
const WORLDBOOK_POSITIONS: readonly WorldbookPosition[] = [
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

const NATIVE_POSITION_TO_HOST: Record<number, WorldbookPosition> = {
  0: 'before_character_definition',
  1: 'after_character_definition',
  2: 'before_author_note',
  3: 'after_author_note',
  5: 'before_example_messages',
  6: 'after_example_messages',
};

const HOST_POSITION_TO_NATIVE: Record<WorldbookPosition, number> = {
  before_character_definition: 0,
  after_character_definition: 1,
  before_author_note: 2,
  after_author_note: 3,
  before_example_messages: 5,
  after_example_messages: 6,
  at_depth_as_system: 4,
  at_depth_as_assistant: 4,
  at_depth_as_user: 4,
};

const NATIVE_ROLE_TO_POSITION: Record<number, WorldbookPosition> = {
  0: 'at_depth_as_system',
  1: 'at_depth_as_user',
  2: 'at_depth_as_assistant',
};

const POSITION_TO_NATIVE_ROLE: Partial<Record<WorldbookPosition, number>> = {
  at_depth_as_system: 0,
  at_depth_as_user: 1,
  at_depth_as_assistant: 2,
};

const NATIVE_LOGIC_TO_HOST: Record<number, WorldbookLogic> = {
  0: 'and_any',
  1: 'not_all',
  2: 'not_any',
  3: 'and_all',
};

const HOST_LOGIC_TO_NATIVE: Record<WorldbookLogic, number> = {
  and_any: 0,
  not_all: 1,
  not_any: 2,
  and_all: 3,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseUid(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/** RegExp entries from the nested TavernHelper API serialize as `/pattern/flags`. */
function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => (item instanceof RegExp ? String(item) : String(item ?? '')));
}

function validType(value: unknown): WorldbookEntryType | null {
  return typeof value === 'string' && (WORLDBOOK_TYPES as readonly string[]).includes(value)
    ? (value as WorldbookEntryType)
    : null;
}

function validLogic(value: unknown): WorldbookLogic | null {
  return typeof value === 'string' && (WORLDBOOK_LOGICS as readonly string[]).includes(value)
    ? (value as WorldbookLogic)
    : null;
}

function validPosition(value: unknown): WorldbookPosition | null {
  return typeof value === 'string' && (WORLDBOOK_POSITIONS as readonly string[]).includes(value)
    ? (value as WorldbookPosition)
    : null;
}

function optionalFlag(value: unknown): 'same_as_global' | boolean {
  return typeof value === 'boolean' ? value : 'same_as_global';
}

function optionalScanDepth(value: unknown): 'same_as_global' | number {
  const numeric = finiteNumber(value);
  return numeric === null ? 'same_as_global' : numeric;
}

function optionalNumberOrNull(value: unknown): number | null {
  return finiteNumber(value);
}

function isNestedEntry(raw: Record<string, unknown>): boolean {
  return isRecord(raw.strategy)
    || isRecord(raw.recursion)
    || isRecord(raw.effect)
    || (isRecord(raw.position) && typeof raw.position.type === 'string');
}

function isFlatCanonicalEntry(raw: Record<string, unknown>): boolean {
  return Array.isArray(raw.keys)
    || typeof raw.enabled === 'boolean'
    || validPosition(raw.position) !== null
    || validLogic(raw.logic) !== null
    || finiteNumber(raw.display_index) !== null;
}

function isNativeEntry(raw: Record<string, unknown>): boolean {
  return Array.isArray(raw.key)
    || typeof raw.position === 'number'
    || typeof raw.selectiveLogic === 'number'
    || typeof raw.disable === 'boolean'
    || typeof raw.constant === 'boolean'
    || typeof raw.vectorized === 'boolean';
}

function resolveDisplayIndex(
  raw: Record<string, unknown>,
  fallback: number | undefined,
  defaultFallback: number,
): number {
  return finiteNumber(raw.display_index)
    ?? finiteNumber(raw.displayIndex)
    ?? (fallback !== undefined && Number.isFinite(fallback) ? fallback : defaultFallback);
}

function readExtra(raw: Record<string, unknown>): { extra?: Record<string, unknown> } {
  return isRecord(raw.extra) ? { extra: { ...raw.extra } } : {};
}

// ── Optional TavernHelper detection ─────────────────────────────────────────

/**
 * Returns the host's optional TavernHelper surface. The rewrite never requires it;
 * absent, non-object, or nullish values resolve to `undefined`.
 */
export function getTavernHelper(): TavernHelperCompat | undefined {
  try {
    const host = getHostWindow() as unknown as { TavernHelper?: unknown };
    const helper = host.TavernHelper ?? (globalThis as unknown as { TavernHelper?: unknown }).TavernHelper;
    if (helper && (typeof helper === 'object' || typeof helper === 'function')) {
      return helper as TavernHelperCompat;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function hasTavernHelper(): boolean {
  return getTavernHelper() !== undefined;
}

// ── Worldbook entry normalization ───────────────────────────────────────────

function normalizeNestedEntry(raw: Record<string, unknown>, index: number | undefined): WorldbookEntry {
  const strategy = isRecord(raw.strategy) ? raw.strategy : {};
  const position = isRecord(raw.position) ? raw.position : {};
  const recursion = isRecord(raw.recursion) ? raw.recursion : {};
  const effect = isRecord(raw.effect) ? raw.effect : {};
  const keysSecondary = isRecord(strategy.keys_secondary) ? strategy.keys_secondary : {};
  const uid = parseUid(raw.uid);

  let hostPosition: WorldbookPosition = 'before_character_definition';
  let depth: number | null = null;
  if (position.type === 'at_depth') {
    const role = position.role === 'user' || position.role === 'assistant' || position.role === 'system'
      ? position.role
      : 'system';
    hostPosition = `at_depth_as_${role}` as WorldbookPosition;
    depth = finiteNumber(position.depth);
  } else {
    hostPosition = validPosition(position.type) ?? 'before_character_definition';
  }

  return {
    uid,
    display_index: resolveDisplayIndex(raw, index, 0),
    comment: typeof raw.name === 'string' ? raw.name : '',
    enabled: raw.enabled !== false,
    type: validType(strategy.type) ?? 'selective',
    position: hostPosition,
    depth,
    order: finiteNumber(position.order) ?? finiteNumber(raw.order) ?? 100,
    probability: finiteNumber(raw.probability) ?? 100,
    keys: stringList(strategy.keys),
    logic: validLogic(keysSecondary.logic) ?? 'and_any',
    filters: stringList(keysSecondary.keys),
    scan_depth: optionalScanDepth(strategy.scan_depth),
    case_sensitive: 'same_as_global',
    match_whole_words: 'same_as_global',
    use_group_scoring: 'same_as_global',
    automation_id: null,
    exclude_recursion: recursion.prevent_incoming === true,
    prevent_recursion: recursion.prevent_outgoing === true,
    delay_until_recursion: finiteNumber(recursion.delay_until) ?? false,
    content: typeof raw.content === 'string' ? raw.content : '',
    group: '',
    group_prioritized: false,
    group_weight: 100,
    sticky: optionalNumberOrNull(effect.sticky),
    cooldown: optionalNumberOrNull(effect.cooldown),
    delay: optionalNumberOrNull(effect.delay),
    ...readExtra(raw),
  };
}

function normalizeNativeEntry(raw: Record<string, unknown>, index: number | undefined): WorldbookEntry {
  const uid = parseUid(raw.uid);
  const nativePosition = finiteNumber(raw.position) ?? 0;
  let hostPosition: WorldbookPosition;
  let depth: number | null = null;
  if (nativePosition === 4) {
    hostPosition = NATIVE_ROLE_TO_POSITION[Number(raw.role ?? 0)] ?? 'at_depth_as_system';
    depth = finiteNumber(raw.depth);
  } else {
    hostPosition = NATIVE_POSITION_TO_HOST[nativePosition] ?? 'before_character_definition';
  }
  const logicCode = finiteNumber(raw.selectiveLogic) ?? 0;
  const delayUntil = finiteNumber(raw.delayUntilRecursion) ?? 0;

  return {
    uid,
    display_index: resolveDisplayIndex(raw, index, uid),
    comment: typeof raw.comment === 'string' ? raw.comment : '',
    enabled: raw.disable !== true,
    type: raw.constant === true ? 'constant' : raw.vectorized === true ? 'vectorized' : 'selective',
    position: hostPosition,
    depth,
    order: finiteNumber(raw.order) ?? 100,
    probability: finiteNumber(raw.probability) ?? 100,
    keys: stringList(raw.key),
    logic: NATIVE_LOGIC_TO_HOST[logicCode] ?? 'and_any',
    filters: stringList(raw.keysecondary),
    scan_depth: optionalScanDepth(raw.scanDepth),
    case_sensitive: optionalFlag(raw.caseSensitive),
    match_whole_words: optionalFlag(raw.matchWholeWords),
    use_group_scoring: optionalFlag(raw.useGroupScoring),
    automation_id: raw.automationId ? String(raw.automationId) : null,
    exclude_recursion: raw.excludeRecursion === true,
    prevent_recursion: raw.preventRecursion === true,
    delay_until_recursion: delayUntil > 0 ? delayUntil : false,
    content: typeof raw.content === 'string' ? raw.content : '',
    group: typeof raw.group === 'string' ? raw.group : '',
    group_prioritized: raw.groupOverride === true,
    group_weight: finiteNumber(raw.groupWeight) ?? 100,
    sticky: optionalNumberOrNull(raw.sticky),
    cooldown: optionalNumberOrNull(raw.cooldown),
    delay: optionalNumberOrNull(raw.delay),
    ...readExtra(raw),
  };
}

function normalizeFlatEntry(raw: Record<string, unknown>, index: number | undefined): WorldbookEntry {
  const uid = parseUid(raw.uid);
  const position: WorldbookPosition = validPosition(raw.position)
    ?? (typeof raw.position === 'number'
      ? (finiteNumber(raw.position) === 4
        ? NATIVE_ROLE_TO_POSITION[Number(raw.role ?? 0)] ?? 'at_depth_as_system'
        : NATIVE_POSITION_TO_HOST[finiteNumber(raw.position) as number] ?? 'before_character_definition')
      : 'before_character_definition');
  const logic: WorldbookLogic = validLogic(raw.logic)
    ?? NATIVE_LOGIC_TO_HOST[finiteNumber(raw.logic) ?? -1]
    ?? 'and_any';
  const delayUntil = raw.delay_until_recursion;
  const delayUntilRecursion: boolean | number = typeof delayUntil === 'boolean'
    ? delayUntil
    : finiteNumber(delayUntil) ?? false;

  return {
    uid,
    display_index: resolveDisplayIndex(raw, index, 0),
    comment: typeof raw.comment === 'string'
      ? raw.comment
      : typeof raw.name === 'string'
        ? raw.name
        : '',
    enabled: typeof raw.enabled === 'boolean'
      ? raw.enabled
      : raw.disable === true
        ? false
        : true,
    type: validType(raw.type) ?? 'selective',
    position,
    depth: finiteNumber(raw.depth),
    order: finiteNumber(raw.order) ?? 100,
    probability: finiteNumber(raw.probability) ?? 100,
    keys: stringList(raw.keys ?? raw.key),
    logic,
    filters: stringList(raw.filters ?? raw.keysecondary),
    scan_depth: optionalScanDepth(raw.scan_depth ?? raw.scanDepth),
    case_sensitive: optionalFlag(raw.case_sensitive ?? raw.caseSensitive),
    match_whole_words: optionalFlag(raw.match_whole_words ?? raw.matchWholeWords),
    use_group_scoring: optionalFlag(raw.use_group_scoring ?? raw.useGroupScoring),
    automation_id: raw.automation_id ? String(raw.automation_id) : null,
    exclude_recursion: (raw.exclude_recursion ?? raw.excludeRecursion) === true,
    prevent_recursion: (raw.prevent_recursion ?? raw.preventRecursion) === true,
    delay_until_recursion: delayUntilRecursion,
    content: typeof raw.content === 'string' ? raw.content : '',
    group: typeof raw.group === 'string' ? raw.group : '',
    group_prioritized: (raw.group_prioritized ?? raw.groupOverride) === true,
    group_weight: finiteNumber(raw.group_weight ?? raw.groupWeight) ?? 100,
    sticky: optionalNumberOrNull(raw.sticky),
    cooldown: optionalNumberOrNull(raw.cooldown),
    delay: optionalNumberOrNull(raw.delay),
    ...readExtra(raw),
  };
}

/**
 * Normalizes any supported worldbook entry shape (flat canonical, ST native, or nested
 * TavernHelper) into the complete flat `WorldbookEntry` used by core consumers.
 */
export function normalizeHostWorldbookEntry(raw: unknown, index?: number): WorldbookEntry {
  if (!isRecord(raw)) {
    return normalizeFlatEntry({}, index);
  }
  if (isNestedEntry(raw)) return normalizeNestedEntry(raw, index);
  if (isFlatCanonicalEntry(raw)) return normalizeFlatEntry(raw, index);
  if (isNativeEntry(raw)) return normalizeNativeEntry(raw, index);
  return normalizeFlatEntry(raw, index);
}

/**
 * Converts a canonical flat entry into a complete SillyTavern native worldbook entry
 * suitable for `saveWorldInfo` / native host writes.
 */
export function toHostWorldbookEntry(entry: WorldbookEntry | Partial<WorldbookEntry>): NativeWorldbookEntry {
  const normalized = normalizeHostWorldbookEntry(entry);
  const position = normalized.position;
  const atDepth = position.startsWith('at_depth_as_');
  const delayUntil = normalized.delay_until_recursion;

  return {
    uid: normalized.uid,
    displayIndex: normalized.display_index ?? normalized.uid,
    key: stringList(normalized.keys),
    keysecondary: stringList(normalized.filters),
    comment: normalized.comment,
    content: normalized.content,
    constant: normalized.type === 'constant',
    vectorized: normalized.type === 'vectorized',
    selective: normalized.type === 'selective',
    selectiveLogic: HOST_LOGIC_TO_NATIVE[normalized.logic ?? 'and_any'] ?? 0,
    addMemo: true,
    order: normalized.order,
    position: HOST_POSITION_TO_NATIVE[position] ?? 0,
    disable: normalized.enabled === false,
    excludeRecursion: normalized.exclude_recursion === true,
    preventRecursion: normalized.prevent_recursion === true,
    matchPersonaDescription: false,
    matchCharacterDescription: false,
    matchCharacterPersonality: false,
    matchCharacterDepthPrompt: false,
    matchScenario: false,
    matchCreatorNotes: false,
    delayUntilRecursion: delayUntil === false ? 0 : delayUntil === true ? 1 : delayUntil ?? 0,
    probability: normalized.probability ?? 100,
    useProbability: true,
    depth: normalized.depth ?? 4,
    group: normalized.group ?? '',
    groupOverride: normalized.group_prioritized === true,
    groupWeight: normalized.group_weight ?? 100,
    scanDepth: normalized.scan_depth === 'same_as_global' || normalized.scan_depth === undefined
      ? null
      : normalized.scan_depth,
    caseSensitive: typeof normalized.case_sensitive === 'boolean' ? normalized.case_sensitive : null,
    matchWholeWords: typeof normalized.match_whole_words === 'boolean' ? normalized.match_whole_words : null,
    useGroupScoring: typeof normalized.use_group_scoring === 'boolean' ? normalized.use_group_scoring : null,
    automationId: normalized.automation_id ?? '',
    role: atDepth ? (POSITION_TO_NATIVE_ROLE[position] ?? 0) : 0,
    sticky: normalized.sticky ?? null,
    cooldown: normalized.cooldown ?? null,
    delay: normalized.delay ?? null,
  };
}
