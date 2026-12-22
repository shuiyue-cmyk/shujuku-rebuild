/**
 * Flight mode (飞行模式) state repository, pure chronicle-hidden projection and
 * heavy-side-effect bypass controller.
 *
 * Persisted state lives under `chat_metadata.TavernDB_ACU_ScopedConfig
 * .flightModeByIsolationKey[isolationKey]`; chat-history helpers handle the
 * authoritative metadata slot and legacy first-floor mirror.
 */

import { createDefaultFlightModeConfig, normalizeFlightModeConfig } from '../../core/defaults/decision';
import type { TableDatabase, TableRow, TableSheet } from '../../core/types/table';
import { isTableSheet } from '../../core/types/table';
import {
  FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY,
  FLIGHT_MODE_CHRONICLE_SHEET_NAME,
  FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS,
} from '../../core/types/plot';
import type {
  FlightModeArchive,
  FlightModeConfig,
  FlightModeEnableCheck,
  FlightModeState,
  FlightModeTransitionResult,
} from '../../core/types/plot';
import {
  getChatArray,
  getChatScopedConfigContainer,
  normalizeChatScopedConfigContainer,
  setChatScopedConfigContainer,
} from '../../data/storage/chat-history';

export const FLIGHT_MODE_SCOPED_CONFIG_FIELD = 'flightModeByIsolationKey';

export type FlightModeBypassKind = 'plot' | 'recall' | 'vector' | 'ai' | 'background' | 'all';

export interface FlightModeBypassSnapshot {
  active: boolean;
  bypassPlot: boolean;
  bypassRecall: boolean;
  bypassVector: boolean;
  bypassAi: boolean;
  bypassBackground: boolean;
}

export interface FlightModeChangeEvent {
  isolationKey: string;
  state: FlightModeState | null;
  active: boolean;
}

type ChatLike = readonly unknown[];

function normalizeName(value: unknown): string {
  return String(value ?? '').normalize('NFKC').trim().toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Normalizes a persisted flight-state entry; returns null for missing or malformed data. */
export function normalizeFlightModeState(raw: unknown): FlightModeState | null {
  if (!isRecord(raw)) return null;
  const rawArchive = isRecord(raw.archive) ? raw.archive : undefined;
  const archive: FlightModeArchive | undefined = rawArchive
    ? {
        ...(rawArchive.chronicleExportConfig !== undefined
          ? { chronicleExportConfig: rawArchive.chronicleExportConfig }
          : {}),
        ...(rawArchive.templateScope !== undefined ? { templateScope: rawArchive.templateScope } : {}),
        ...(rawArchive.templateScopeWasAbsent !== undefined
          ? { templateScopeWasAbsent: rawArchive.templateScopeWasAbsent === true }
          : {}),
        ...(typeof rawArchive.enabledTemplateStr === 'string'
          ? { enabledTemplateStr: rawArchive.enabledTemplateStr }
          : {}),
      }
    : undefined;
  return {
    enabled: raw.enabled === true,
    enabledAt: typeof raw.enabledAt === 'number' && Number.isFinite(raw.enabledAt) ? raw.enabledAt : 0,
    hiddenRowIds: Array.isArray(raw.hiddenRowIds)
      ? raw.hiddenRowIds.map((id) => String(id ?? '')).filter(Boolean)
      : [],
    bigSummarySheetKey: typeof raw.bigSummarySheetKey === 'string' ? raw.bigSummarySheetKey.trim() : '',
    ...(archive ? { archive } : {}),
  };
}

/** Reads the flight-mode state for one isolation key from chat scoped config. */
export function readFlightModeState(chat: ChatLike | null | undefined, isolationKey: string): FlightModeState | null {
  if (!Array.isArray(chat) || !isolationKey) return null;
  const map = getChatScopedConfigContainer(chat as unknown[])?.[FLIGHT_MODE_SCOPED_CONFIG_FIELD];
  if (!isRecord(map)) return null;
  return normalizeFlightModeState(map[isolationKey]);
}

/** Persists (or removes when null) the flight-mode state for one isolation key. */
export function writeFlightModeState(
  chat: ChatLike | null | undefined,
  isolationKey: string,
  state: FlightModeState | null,
): boolean {
  if (!Array.isArray(chat) || !isolationKey) return false;
  const current = getChatScopedConfigContainer(chat as unknown[]) ?? {};
  const container = normalizeChatScopedConfigContainer(current);
  const previousMap = isRecord(container[FLIGHT_MODE_SCOPED_CONFIG_FIELD])
    ? { ...(container[FLIGHT_MODE_SCOPED_CONFIG_FIELD] as Record<string, unknown>) }
    : {};
  if (state === null) delete previousMap[isolationKey];
  else previousMap[isolationKey] = state;
  if (Object.keys(previousMap).length > 0) container[FLIGHT_MODE_SCOPED_CONFIG_FIELD] = previousMap;
  else delete container[FLIGHT_MODE_SCOPED_CONFIG_FIELD];
  setChatScopedConfigContainer(chat as unknown[], container);
  return true;
}

function asDataRecord(data: unknown): Record<string, unknown> | null {
  return isRecord(data) ? data : null;
}

/** Finds the chronicle sheet by display name inside a table database. */
export function findChronicleSheet(
  data: unknown,
  sheetName: string = FLIGHT_MODE_CHRONICLE_SHEET_NAME,
): { sheetKey: string; sheet: TableSheet } | null {
  const record = asDataRecord(data);
  if (!record) return null;
  const wanted = normalizeName(sheetName);
  for (const [sheetKey, candidate] of Object.entries(record)) {
    if (!isTableSheet(candidate)) continue;
    if (normalizeName(candidate.name) === wanted) return { sheetKey, sheet: candidate };
  }
  return null;
}

/** Finds any sheet whose display name matches. Used to resolve the real big-summary key after rewrite. */
export function findSheetByDisplayName(
  data: unknown,
  sheetName: string,
): { sheetKey: string; sheet: TableSheet } | null {
  return findChronicleSheet(data, sheetName);
}

function rowIdOf(row: TableRow): string {
  const value = Array.isArray(row) ? row[0] : null;
  return value === null || value === undefined ? '' : String(value);
}

/** Chronicle data rows (`content[1..]`) excluding hidden ids. Header row is not counted. */
export function getVisibleChronicleRows(
  sheet: Pick<TableSheet, 'content'> | null | undefined,
  hiddenRowIds: readonly string[] = [],
): TableRow[] {
  const content = Array.isArray(sheet?.content) ? sheet!.content : [];
  if (content.length <= 1) return [];
  const hidden = new Set(hiddenRowIds.map((id) => String(id ?? '')).filter(Boolean));
  const rows: TableRow[] = [];
  for (let index = 1; index < content.length; index += 1) {
    const row = content[index];
    if (!Array.isArray(row)) continue;
    const id = rowIdOf(row);
    if (id && hidden.has(id)) continue;
    rows.push(row);
  }
  return rows;
}

/** Enable precondition: chronicle exists and its visible rows do not exceed the cap (default 15). */
export function evaluateFlightModeEnable(
  chronicleSheet: Pick<TableSheet, 'content'> | null | undefined,
  hiddenRowIds: readonly string[] = [],
  config: Partial<FlightModeConfig> = {},
): FlightModeEnableCheck {
  const maxVisible = config.maxVisibleChronicleRows
    ?? normalizeFlightModeConfig(config).maxVisibleChronicleRows;
  if (!chronicleSheet || !Array.isArray(chronicleSheet.content)) {
    return { canEnable: false, visibleChronicleRowCount: 0, reason: 'chronicle_not_found' };
  }
  const visible = getVisibleChronicleRows(chronicleSheet, hiddenRowIds).length;
  if (visible > maxVisible) {
    return {
      canEnable: false,
      visibleChronicleRowCount: visible,
      reason: 'too_many_visible_chronicle_rows',
    };
  }
  return { canEnable: true, visibleChronicleRowCount: visible };
}

/**
 * Computes the hidden set after a big-summary insert: existing hidden ids plus
 * chronicle rows that were visible before the write and still exist after it.
 * Chronicle rows written in the same batch are intentionally left visible.
 */
export function computeHiddenRowIdsAfterBigSummaryInsert(
  previousHiddenRowIds: readonly string[],
  visibleRowIdsBeforeWrite: readonly string[],
  existingRowIdsAfterWrite: readonly string[],
): string[] {
  const existing = new Set(existingRowIdsAfterWrite.map((id) => String(id ?? '')).filter(Boolean));
  const next = new Set(previousHiddenRowIds.map((id) => String(id ?? '')).filter(Boolean));
  for (const id of visibleRowIdsBeforeWrite) {
    const key = String(id ?? '');
    if (key && existing.has(key)) next.add(key);
  }
  return [...next].sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
}

/**
 * Read-only projection: hides chronicle rows by their first-column row id in a
 * cloned database. The original sheet/database is never mutated; failures fall
 * back to the original data so callers can always proceed safely.
 */
export function projectFlightModeHiddenChronicleRows<T = TableDatabase>(
  data: T,
  state: FlightModeState | null | undefined,
  config: Partial<FlightModeConfig> = {},
): T {
  try {
    if (!state?.enabled || !state.hiddenRowIds?.length) return data;
    const record = asDataRecord(data);
    if (!record) return data;
    const sheetName = config.chronicleSheetName ?? FLIGHT_MODE_CHRONICLE_SHEET_NAME;
    const found = findChronicleSheet(record, sheetName);
    if (!found) return data;
    const hidden = new Set(state.hiddenRowIds.map((id) => String(id ?? '')));
    const header = Array.isArray(found.sheet.content[0]) ? found.sheet.content[0] : [];
    const rows = found.sheet.content
      .slice(1)
      .filter((row) => Array.isArray(row) && !hidden.has(rowIdOf(row)));
    const projectedSheet: TableSheet = { ...found.sheet, content: [header, ...rows] };
    return { ...record, [found.sheetKey]: projectedSheet } as T;
  } catch {
    return data;
  }
}

export interface FlightModeControllerOptions {
  getChat?: () => readonly unknown[] | null | undefined;
  getIsolationKey?: () => string;
  config?: Partial<FlightModeConfig>;
  now?: () => number;
}

export interface FlightModeEnableInput {
  /** Optional table database used to validate the chronicle row cap. */
  data?: TableDatabase | Record<string, unknown> | null;
  /** Real sheet key resolved after the template commit; never the placeholder. */
  bigSummarySheetKey: string;
  archive?: FlightModeArchive;
  chat?: readonly unknown[];
}

export interface FlightModeDisableInput {
  confirmScopeChange?: boolean;
  /** Current effective template text; compared against `archive.enabledTemplateStr`. */
  currentTemplateStr?: string | null;
  chat?: readonly unknown[];
}

/**
 * Stateful facade over flight-mode persistence. It owns the bypass guard that
 * pauses heavy background AI/vector/plot/recall work while flight mode is on.
 */
export class FlightModeController {
  private readonly getChat: () => readonly unknown[] | null | undefined;
  private readonly getIsolationKeyFn?: () => string;
  private readonly config: FlightModeConfig;
  private readonly now: () => number;
  private readonly listeners = new Set<(event: FlightModeChangeEvent) => void>();

  constructor(options: FlightModeControllerOptions = {}) {
    this.getChat = options.getChat ?? (() => getChatArray());
    this.getIsolationKeyFn = options.getIsolationKey;
    this.config = normalizeFlightModeConfig({ ...createDefaultFlightModeConfig(), ...options.config });
    this.now = options.now ?? (() => Date.now());
  }

  private resolveChat(chat?: readonly unknown[]): readonly unknown[] {
    return chat ?? this.getChat() ?? [];
  }

  private resolveIsolationKey(isolationKey?: string): string {
    return String(isolationKey ?? this.getIsolationKeyFn?.() ?? '').trim();
  }

  getState(isolationKey?: string, chat?: readonly unknown[]): FlightModeState | null {
    return readFlightModeState(this.resolveChat(chat), this.resolveIsolationKey(isolationKey));
  }

  isActive(isolationKey?: string, chat?: readonly unknown[]): boolean {
    return this.getState(isolationKey, chat)?.enabled === true;
  }

  getBypassSnapshot(isolationKey?: string, chat?: readonly unknown[]): FlightModeBypassSnapshot {
    const active = this.isActive(isolationKey, chat);
    return {
      active,
      bypassPlot: active,
      bypassRecall: active,
      bypassVector: active,
      bypassAi: active,
      bypassBackground: active,
    };
  }

  shouldBypass(kind: FlightModeBypassKind = 'all', isolationKey?: string, chat?: readonly unknown[]): boolean {
    if (!this.isActive(isolationKey, chat)) return false;
    if (kind === 'all') return true;
    return this.getBypassSnapshot(isolationKey, chat)[`bypass${kind[0].toUpperCase()}${kind.slice(1)}` as keyof FlightModeBypassSnapshot] === true;
  }

  checkCanEnable(
    dataOrSheet: TableDatabase | Record<string, unknown> | Pick<TableSheet, 'content'> | null | undefined,
    options: { isolationKey?: string; chat?: readonly unknown[]; sheetName?: string } = {},
  ): FlightModeEnableCheck {
    let sheet: Pick<TableSheet, 'content'> | null = null;
    if (dataOrSheet && Array.isArray((dataOrSheet as TableSheet).content)) {
      sheet = dataOrSheet as Pick<TableSheet, 'content'>;
    } else {
      sheet = findChronicleSheet(dataOrSheet, options.sheetName ?? this.config.chronicleSheetName)?.sheet ?? null;
    }
    const state = this.getState(options.isolationKey, options.chat);
    return evaluateFlightModeEnable(sheet, state?.hiddenRowIds ?? [], this.config);
  }

  enable(
    isolationKey: string | undefined,
    input: FlightModeEnableInput,
  ): FlightModeTransitionResult {
    const key = this.resolveIsolationKey(isolationKey);
    const chat = this.resolveChat(input.chat);
    if (!key) return { ok: false, reason: 'commit_failed', error: '缺少隔离键。' };
    const existing = readFlightModeState(chat, key);
    if (existing?.enabled) return { ok: false, reason: 'already_enabled' };
    if (input.data !== undefined) {
      const check = this.checkCanEnable(input.data, { isolationKey: key, chat });
      if (!check.canEnable) {
        return {
          ok: false,
          reason: check.reason,
          visibleChronicleRowCount: check.visibleChronicleRowCount,
        };
      }
    }
    const bigSummarySheetKey = String(input.bigSummarySheetKey ?? '').trim();
    if (!bigSummarySheetKey || bigSummarySheetKey === FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY
      || bigSummarySheetKey === this.config.bigSummarySheetPlaceholderKey) {
      return { ok: false, reason: 'big_summary_sheet_key_unresolved' };
    }
    const nextState: FlightModeState = {
      enabled: true,
      enabledAt: this.now(),
      hiddenRowIds: [...(existing?.hiddenRowIds ?? [])],
      bigSummarySheetKey,
      ...(input.archive ? { archive: { ...input.archive } } : {}),
    };
    if (!writeFlightModeState(chat, key, nextState)) {
      return { ok: false, reason: 'state_persist_failed' };
    }
    this.notify({ isolationKey: key, state: nextState, active: true });
    return { ok: true };
  }

  disable(
    isolationKey: string | undefined,
    input: FlightModeDisableInput = {},
  ): FlightModeTransitionResult {
    const key = this.resolveIsolationKey(isolationKey);
    const chat = this.resolveChat(input.chat);
    if (!key) return { ok: false, reason: 'commit_failed', error: '缺少隔离键。' };
    const state = readFlightModeState(chat, key);
    if (!state?.enabled) return { ok: false, reason: 'already_disabled' };
    const recordedTemplate = state.archive?.enabledTemplateStr;
    if (typeof recordedTemplate === 'string'
      && typeof input.currentTemplateStr === 'string'
      && recordedTemplate !== input.currentTemplateStr
      && input.confirmScopeChange !== true) {
      return { ok: false, reason: 'template_scope_changed' };
    }
    const nextState: FlightModeState = {
      ...state,
      enabled: false,
      hiddenRowIds: [],
    };
    if (!writeFlightModeState(chat, key, nextState)) {
      return { ok: false, reason: 'state_persist_failed' };
    }
    this.notify({ isolationKey: key, state: nextState, active: false });
    return { ok: true };
  }

  /** Replaces the persisted hidden id set (used after a big-summary insert). */
  updateHiddenRowIds(
    isolationKey: string | undefined,
    hiddenRowIds: readonly string[],
    chat?: readonly unknown[],
  ): boolean {
    const key = this.resolveIsolationKey(isolationKey);
    const resolvedChat = this.resolveChat(chat);
    const state = readFlightModeState(resolvedChat, key);
    if (!state?.enabled) return false;
    const nextState: FlightModeState = {
      ...state,
      hiddenRowIds: [...new Set(hiddenRowIds.map((id) => String(id ?? '')).filter(Boolean))]
        .sort((left, right) => left.localeCompare(right, undefined, { numeric: true })),
    };
    const written = writeFlightModeState(resolvedChat, key, nextState);
    if (written) this.notify({ isolationKey: key, state: nextState, active: true });
    return written;
  }

  subscribe(listener: (event: FlightModeChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private notify(event: FlightModeChangeEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // A failing subscriber must not break state persistence.
      }
    }
  }
}

export function createFlightModeController(options: FlightModeControllerOptions = {}): FlightModeController {
  return new FlightModeController(options);
}

export { createDefaultFlightModeConfig, normalizeFlightModeConfig };
export {
  FLIGHT_MODE_BIG_SUMMARY_SHEET_KEY,
  FLIGHT_MODE_CHRONICLE_SHEET_NAME,
  FLIGHT_MODE_MAX_VISIBLE_CHRONICLE_ROWS,
};
