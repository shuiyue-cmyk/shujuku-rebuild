/**
 * domain/plot/plot-domain.ts — Plot Progression domain service implementing `IPlotDomain`.
 *
 * Coordinates unified preset CRUD (`plotPresets` + `plotSettings.promptPresets`),
 * ID-or-name lookup/deletion, plot history storage, in-flight deduplication on
 * concurrent re-entry, task-level worldbook collection, API preset resolution,
 * fail-fast multi-stage scheduling, and final system directive assembly.
 *
 * Zero global mutable state, zero `any`, zero legacy imports.
 */

import { EpochGuard } from '../../core/concurrency';
import {
  NOOP_LOGGER,
  SYSTEM_CLOCK,
  type Clock,
  type IHostGateway,
  type Logger,
} from '../../core/contracts';
import type { IAiGateway, ISettingsDomain, ITableDomain } from '../contracts';
import type {
  IPlotDomain,
  IRecallDomain,
  IWorldbookDomain,
  PlotPresetConfig,
  PlotRunRequest,
  PlotRunResult,
  WorldbookReadConfig,
} from '../m4-contracts';
import {
  BUILTIN_TIME_RECALL_PRESET_ID,
  DEFAULT_PLOT_CONTEXT_TURNS,
  DEFAULT_PLOT_RECALL_COUNT,
  cloneLosslessValue,
  createBuiltinPlotPresets,
  createBuiltinTimeRecallPreset,
  normalizePlotPreset,
  type PlotPresetConfigLike,
} from './plot-presets';
import { PlotRateGuard } from './plot-rate-guard';
import {
  applyExcludeRulesToText,
  buildPlotHistoryTextFromTaskResults,
  collectRecentAiMessages,
  collectRecentUserMessages,
  DEFAULT_PLOT_FINAL_DIRECTIVE,
  formatMergedPlotInjection,
  formatRecentAiMessagesForPlot,
  isPlotAiChatMessage,
  parseContextBoundaryRules,
  wrapWorldbookContextForPlot,
} from './plot-tag-utils';
import {
  DEFAULT_PLOT_CONCURRENCY,
  evaluatePlotTemplateText,
  executePlotStages,
  findSummaryIndexWorldbookContent,
  formatSummaryIndexFromCatalog,
  taskReferencesDatabaseExcludedWorldbook,
  type PlotApiPresetResolutionInputs,
} from './plot-task-scheduler';

export const PLOT_PRESETS_SETTINGS_SECTION = 'plotPresets';
export const PLOT_SETTINGS_SECTION = 'plotSettings';

interface StoredPlotPresetsSection {
  activePresetId?: string;
  presets?: PlotPresetConfig[];
}

/**
 * One persisted plot-history record (`$6` source). `text` always holds the
 * RAW task responses (legacy `buildPlotSaveContentFromTaskResults_ACU`
 * shape), never the final injected directive text. `presetName` isolates
 * history per preset; untagged legacy entries match any preset as fallback.
 */
export interface StoredPlotHistoryEntry {
  readonly text: string;
  readonly presetName?: string;
  readonly presetId?: string;
  readonly tasks?: Readonly<Record<string, string>>;
  readonly messageIndex?: number;
  readonly timestamp: number;
  /** Round identity stamped onto the committed user floor as `_qrf_plot_round_id`. */
  readonly roundId?: string;
  /** Chat length when this round started; the new floor must appear at/after it. */
  readonly boundaryLength?: number;
}

/**
 * Deferred plot-history payload staged when the round's user floor has not
 * materialized yet (Strategy 2, P0-19 master parity): committed onto the
 * newly created user floor by `flushPendingPlotHistory()` once it appears.
 */
export interface PendingPlotHistory {
  readonly roundId: string;
  readonly userInputHash: string;
  readonly finalMessageHash: string;
  readonly content: string;
  readonly presetName: string;
  readonly presetId?: string;
  readonly tasks: Readonly<Record<string, string>>;
  readonly chatId: string;
  readonly timestamp: number;
  readonly boundaryLength?: number;
  readonly userInputText?: string;
  readonly finalMessageText?: string;
}

/** Alias names for the deferred payload under master terminology. */
export type PendingPlotHistoryPayload = PendingPlotHistory;
export type DeferredPlotHistory = PendingPlotHistory;

/**
 * Content hash used to claim the newly created user floor for a deferred
 * plot-history write. Same normalization+mixing as master's
 * `hashUserInput_ACU` (trim, CRLF-normalize, FNV-style mix, base-36).
 */
export function hashPlotUserInput(text: string): string {
  if (!text) return '';
  const normalized = String(text).trim().replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalized) return '';
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  return hash.toString(36);
}

/** Alias under master's `hashUserInput` name. */
export const hashUserInputForPlot: typeof hashPlotUserInput = hashPlotUserInput;

interface PlotHistoryEntry extends StoredPlotHistoryEntry {
  readonly presetName: string;
}

/** Settings section holding per-chat persisted plot history fallback records. */
export const PLOT_HISTORY_SETTINGS_SECTION = 'plotHistoryByChat';
/** Top-level settings sections holding chat-scoped preset bindings. */
export const PLOT_PRESET_BINDINGS_SECTION = 'plotPresetBindingsByChat';
export const PLOT_PRESET_BINDINGS_LEGACY_SECTION = 'plotPresetBindings';

const MAX_HISTORY_ENTRIES_PER_CHAT = 50;

/** Candidate character-card keys for per-character plot worldbook config (PR-06). */
export interface PlotCharacterKeySource {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly raw?: unknown;
}

/**
 * Derives the candidate `plotWorldbookConfigByCharacter` keys for a character
 * (master `getCurrentCharacterCardKey_ACU` forms first): `group:<id>` when the
 * raw record carries a group id, `char:<avatar>`, `charname:<name>`, then the
 * plain avatar/id/name values for stores keyed by the bare value.
 */
export function resolvePlotCharacterKeys(
  character: PlotCharacterKeySource | null | undefined,
  characterId?: string | null,
): string[] {
  const keys: string[] = [];
  const push = (value: unknown): void => {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (trimmed && !keys.includes(trimmed)) keys.push(trimmed);
  };
  const pushString = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
  const rawRec = isPlainObject(character?.raw) ? character!.raw! : undefined;
  const dataRec = rawRec && isPlainObject(rawRec['data']) ? (rawRec['data'] as Record<string, unknown>) : undefined;

  const groupId = pushString(rawRec?.['groupId'] ?? rawRec?.['group_id']);
  if (groupId) push(`group:${groupId}`);

  const avatar = pushString(rawRec?.['avatar']);
  if (avatar) {
    push(`char:${avatar}`);
    push(avatar);
  }

  const name = pushString(character?.name) || pushString(rawRec?.['name']) || pushString(dataRec?.['name']);
  if (name) {
    push(`charname:${name}`);
    push(name);
  }

  const id = pushString(character?.id) || pushString(characterId) || pushString(rawRec?.['id']);
  if (id) {
    push(id);
    push(`char:${id}`);
  }
  return keys;
}

/** Alias for {@link resolvePlotCharacterKeys}. */
export const getPlotCharacterKeys: typeof resolvePlotCharacterKeys = resolvePlotCharacterKeys;

/**
 * Resolves the plot worldbook read config from profile sections.
 * Priority (PR-06, master `plotWorldbookConfigByCharacter`): the
 * per-character config `sections.plotWorldbookConfigByCharacter[charKey]`
 * when a character key is given and present, then
 * `plotSettings.plotWorldbookConfig` (what the plot page writes), then
 * top-level fallbacks (`plotWorldbookConfig`, `worldbookConfig`, ...).
 * Carries `enabledEntriesByBook` and `excludeOutlineAndSummaryIndex`.
 * Exported so the host generation router can share one resolver.
 */
export function resolvePlotWorldbookReadConfig(
  sections: Readonly<Record<string, unknown>> | undefined,
  characterKey?: string,
): WorldbookReadConfig {
  const plotSettings = isPlainObject(sections?.[PLOT_SETTINGS_SECTION])
    ? (sections![PLOT_SETTINGS_SECTION] as Record<string, unknown>)
    : undefined;
  const byCharacter = isPlainObject(sections?.['plotWorldbookConfigByCharacter'])
    ? (sections!['plotWorldbookConfigByCharacter'] as Record<string, unknown>)
    : undefined;
  const trimmedKey = typeof characterKey === 'string' ? characterKey.trim() : '';
  let characterRaw: unknown;
  if (trimmedKey && byCharacter) {
    characterRaw = byCharacter[trimmedKey]
      ?? byCharacter[`char:${trimmedKey}`]
      ?? byCharacter[`charname:${trimmedKey}`];
    if (characterRaw !== undefined && !isPlainObject(characterRaw)) {
      characterRaw = undefined;
    }
  }
  const raw = characterRaw
    ?? plotSettings?.['plotWorldbookConfig']
    ?? sections?.['plotWorldbookConfig']
    ?? sections?.['worldbookConfig']
    ?? sections?.['worldbook']
    ?? sections?.['worldbookSettings'];
  const rec = isPlainObject(raw) ? raw : {};
  const sourceRaw = typeof rec['source'] === 'string' ? rec['source'] : 'character';
  // 'active' (正文接收) has no dedicated read-scope mode; character binding is
  // the closest available target set in this architecture.
  const sourceMode: WorldbookReadConfig['sourceMode'] =
    sourceRaw === 'manual' ? 'manual' : (sourceRaw === 'chat' ? 'chat' : 'character');
  const manualBookNames: string[] = [];
  if (Array.isArray(rec['manualSelection'])) {
    for (const item of rec['manualSelection']) {
      if (typeof item === 'string' && item.trim()) {
        manualBookNames.push(item.trim());
      } else if (isPlainObject(item)) {
        const name = item['name'] ?? item['bookName'] ?? item['label'];
        if (typeof name === 'string' && name.trim()) {
          manualBookNames.push(name.trim());
        }
      }
    }
  }

  let enabledEntriesByBook: Record<string, readonly (number | string)[]> | undefined;
  if (isPlainObject(rec['enabledEntries'])) {
    const parsed: Record<string, readonly (number | string)[]> = {};
    for (const [bookName, list] of Object.entries(rec['enabledEntries'])) {
      if (Array.isArray(list)) {
        parsed[bookName] = list.filter(
          (u): u is number | string => typeof u === 'number' || typeof u === 'string',
        );
      }
    }
    enabledEntriesByBook = parsed;
  }

  const maxTotalCharsRaw = rec['maxTotalChars'];
  const maxTotalChars = typeof maxTotalCharsRaw === 'number'
    && Number.isFinite(maxTotalCharsRaw)
    && maxTotalCharsRaw > 0
    ? Math.floor(maxTotalCharsRaw)
    : undefined;

  return {
    sourceMode,
    manualBookNames,
    includeConstantEntries: rec['includeConstantEntries'] !== false,
    includeKeywordEntries: rec['includeKeywordEntries'] !== false,
    // PW-02 (master parity): `$1` defaults to NOT excluding database-generated
    // entries; only `$9` forces exclusion. (Was: missing flag defaulted true,
    // making `$1` and `$9` identical by default.)
    excludeDatabaseGenerated: rec['excludeDatabaseGenerated'] === true,
    excludeOutlineAndSummaryIndex: rec['excludeOutlineAndSummaryIndex'] !== false,
    ...(maxTotalChars !== undefined ? { maxTotalChars } : {}),
    ...(enabledEntriesByBook ? { enabledEntriesByBook } : {}),
  };
}

/**
 * Full (`$1`, respects the page's database-exclusion toggle) and
 * database-excluded (`$9`, always excludes database-generated entries)
 * variants of {@link resolvePlotWorldbookReadConfig}.
 */
export function resolvePlotWorldbookReadConfigs(
  sections: Readonly<Record<string, unknown>> | undefined,
  characterKey?: string,
): { readonly full: WorldbookReadConfig; readonly noDb: WorldbookReadConfig } {
  const full = resolvePlotWorldbookReadConfig(sections, characterKey);
  const noDb: WorldbookReadConfig = { ...full, excludeDatabaseGenerated: true };
  return { full, noDb };
}

export interface PlotDomainOptions {
  readonly aiGateway: IAiGateway;
  readonly settings?: ISettingsDomain;
  readonly recallDomain?: IRecallDomain;
  readonly worldbookDomain?: IWorldbookDomain;
  readonly tableDomain?: ITableDomain;
  readonly host?: IHostGateway;
  readonly getChatId?: () => string | null;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly epochGuard?: EpochGuard;
  readonly concurrency?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clonePreset(preset: PlotPresetConfig): PlotPresetConfig {
  // Deep lossless clone: task/segment extras (description, deletable,
  // mainSlot, ...) and unknown fields survive every copy.
  return cloneLosslessValue(preset);
}

/** Reads a string field from an unknown record, or `undefined`. */
function readRecordString(rec: Record<string, unknown>, key: string): string | undefined {
  const value = rec[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

export class PlotDomainService implements IPlotDomain {
  private readonly aiGateway: IAiGateway;
  private readonly settings?: ISettingsDomain;
  private readonly recallDomain?: IRecallDomain;
  private readonly worldbookDomain?: IWorldbookDomain;
  private readonly tableDomain?: ITableDomain;
  private readonly host?: IHostGateway;
  private readonly getChatId?: () => string | null;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly epochGuard: EpochGuard;
  private readonly ownsEpochGuard: boolean;
  private readonly rateGuard: PlotRateGuard;
  private readonly concurrency: number;
  private readonly builtinIds: ReadonlySet<string>;

  private memoryPresets: PlotPresetConfig[] = [];
  private memoryActivePresetId: string = BUILTIN_TIME_RECALL_PRESET_ID;
  /** In-memory history cache keyed `${chatScope}\u0000${presetName}` (fallback layer). */
  private readonly plotHistoryByChat = new Map<string, PlotHistoryEntry[]>();
  /**
   * Optimistic chat-binding overlay: written synchronously by
   * `setActivePresetForCurrentChat` so reads immediately after the awaited
   * write are deterministic even before the settings snapshot settles.
   * A stored binding, when present, always wins (and re-syncs this map).
   */
  private readonly memoryChatBindings = new Map<string, string>();
  /** Deferred Strategy-2 history payload awaiting its user floor (P0-19). */
  private pendingPlotHistory: PendingPlotHistory | null = null;
  private flushingPendingPlotHistory = false;
  private plotHistoryRoundCounter = 0;
  /** Last observed chat length per history scope, for floor-deletion invalidation. */
  private readonly lastSeenChatLengthByScope = new Map<string, number>();
  private unsubscribePostChatSave: (() => void) | null = null;
  private activeAbortController: AbortController | null = null;
  private inFlightPromise: Promise<PlotRunResult> | null = null;
  private disposed = false;

  constructor(options: PlotDomainOptions) {
    this.aiGateway = options.aiGateway;
    this.settings = options.settings;
    this.recallDomain = options.recallDomain;
    this.worldbookDomain = options.worldbookDomain;
    this.tableDomain = options.tableDomain;
    this.host = options.host;
    this.getChatId = options.getChatId;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.ownsEpochGuard = !options.epochGuard;
    this.epochGuard = options.epochGuard ?? new EpochGuard();
    this.rateGuard = new PlotRateGuard({ clock: this.clock });
    this.concurrency = options.concurrency ?? DEFAULT_PLOT_CONCURRENCY;
    this.builtinIds = new Set(createBuiltinPlotPresets().map(preset => preset.id));
    // P0-19: a completed host save is one of the moments a deferred
    // Strategy-2 payload can claim its newly created user floor.
    try {
      if (typeof this.host?.onPostChatSave === 'function') {
        this.unsubscribePostChatSave = this.host.onPostChatSave((persisted) => {
          if (persisted === true && this.pendingPlotHistory) {
            void this.flushPendingPlotHistory().catch((): undefined => undefined);
          }
        });
      }
    } catch {
      this.unsubscribePostChatSave = null;
    }
  }

  private getHistoryScopeKey(): string {
    return this.getChatId?.()?.trim() || this.host?.getChatId()?.trim() || '__default__';
  }

  private resolveChatId(explicitChatId?: string): string {
    return explicitChatId?.trim()
      || this.getChatId?.()?.trim()
      || this.host?.getChatId()?.trim()
      || '';
  }

  private historyMemoryKey(scopeKey: string, presetName: string): string {
    return `${scopeKey}\u0000${presetName || '__untagged__'}`;
  }

  private safeGetChat(): readonly Record<string, unknown>[] | null {
    try {
      const chat = this.host?.getChat();
      if (!Array.isArray(chat)) return null;
      const messages = chat as unknown as readonly Record<string, unknown>[];
      this.noteObservedChatLength(messages.length);
      return messages;
    } catch {
      return null;
    }
  }

  /**
   * Tracks the observed chat length per history scope and invalidates cached
   * plot history when the chat shrinks (floor deletion/rollback, P0-19):
   * memory entries anchored at or after the new length are dropped, a staged
   * pending payload whose awaited floor region rolled back is discarded, and
   * the persisted settings entries are pruned the same way.
   */
  private noteObservedChatLength(length: number): void {
    if (this.disposed) return;
    const scopeKey = this.getHistoryScopeKey();
    const previous = this.lastSeenChatLengthByScope.get(scopeKey);
    this.lastSeenChatLengthByScope.set(scopeKey, length);
    if (previous === undefined || length >= previous) return;
    this.invalidatePlotHistoryForShrunkChat(scopeKey, length);
  }

  private invalidatePlotHistoryForShrunkChat(scopeKey: string, newLength: number): void {
    const prefix = `${scopeKey}\u0000`;
    for (const key of [...this.plotHistoryByChat.keys()]) {
      if (!key.startsWith(prefix)) continue;
      const list = this.plotHistoryByChat.get(key) ?? [];
      const kept = list.filter(entry => entry.messageIndex !== undefined && entry.messageIndex < newLength);
      if (kept.length > 0) {
        this.plotHistoryByChat.set(key, kept);
      } else {
        this.plotHistoryByChat.delete(key);
      }
    }
    if (this.pendingPlotHistory
      && this.pendingPlotHistory.chatId === scopeKey
      && (this.pendingPlotHistory.boundaryLength ?? 0) > newLength) {
      this.pendingPlotHistory = null;
    }
    void this.pruneHistorySettingsForShrunkChat(scopeKey, newLength).catch((error: unknown) => {
      this.logger.warn('[plot] Failed to prune plot history settings after floor deletion:',
        error instanceof Error ? error.message : String(error));
    });
  }

  private async pruneHistorySettingsForShrunkChat(scopeKey: string, newLength: number): Promise<void> {
    if (!this.settings || this.disposed || scopeKey === '__default__') return;
    const activeCode = this.settings.getActiveIsolationCode();
    await this.settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      const byChat = profile.sections[PLOT_HISTORY_SETTINGS_SECTION];
      if (!isPlainObject(byChat)) return;
      const entries = byChat[scopeKey];
      if (!Array.isArray(entries)) return;
      const kept = entries.filter(entry => {
        if (!isPlainObject(entry)) return false;
        const messageIndex = entry['messageIndex'];
        return typeof messageIndex === 'number' && messageIndex >= 0 && messageIndex < newLength;
      });
      byChat[scopeKey] = kept;
    });
  }

  /** Latest persisted plot text for `targetPresetName` from host chat messages. */
  private readPlotHistoryFromChat(
    targetPresetName: string,
    upperBoundIndex?: number,
  ): string {
    const chat = this.safeGetChat();
    if (!chat || chat.length === 0) return '';
    const upperBound = upperBoundIndex === undefined
      ? chat.length - 1
      : Math.min(chat.length - 1, Math.max(-1, Math.floor(upperBoundIndex)));

    const plotTextOf = (message: Record<string, unknown>): string => this.readMessagePlotText(message);
    const presetNameOf = (message: Record<string, unknown>): string => this.readMessagePlotPreset(message);

    // 1) Latest entry tagged with the target preset.
    if (targetPresetName) {
      for (let i = upperBound; i >= 0; i -= 1) {
        const message = chat[i] as Record<string, unknown>;
        if (presetNameOf(message) === targetPresetName) {
          const text = plotTextOf(message);
          if (text) return text;
        }
      }
    }
    // 2) Legacy untagged fallback (pre-preset-tagging history).
    for (let i = upperBound; i >= 0; i -= 1) {
      const message = chat[i] as Record<string, unknown>;
      if (!presetNameOf(message)) {
        const text = plotTextOf(message);
        if (text) return text;
      }
    }
    return '';
  }

  private readMessageField(message: Record<string, unknown>, field: string): string {
    const direct = readRecordString(message, field);
    if (direct) return direct;
    const extra = message['extra'];
    if (isPlainObject(extra)) {
      return readRecordString(extra, field) ?? '';
    }
    return '';
  }

  private readMessagePlotText(message: Record<string, unknown>): string {
    return this.readMessageField(message, 'qrf_plot');
  }

  private readMessagePlotPreset(message: Record<string, unknown>): string {
    return this.readMessageField(message, 'qrf_plot_preset');
  }

  private readMessagePlotRoundId(message: Record<string, unknown>): string {
    return this.readMessageField(message, '_qrf_plot_round_id');
  }

  /**
   * Locates the ACTIVE (current) user floor for a run (P0-19): the trailing
   * user floor when it is the not-yet-claimed floor for this input (its text
   * is the input, or a final message built from it). A trailing user floor
   * that already carries `qrf_plot`/`_qrf_plot_round_id` is a COMPLETED
   * prior floor (Strategy 2: the new floor has not materialized yet) — it is
   * strictly-prior history, never the active floor, even when its text
   * repeats the current input ("继续"/"好"). Returns -1 when there is no
   * materialized active floor.
   */
  private findActiveFloorIndex(
    chat: readonly Record<string, unknown>[],
    userInput: string,
  ): number {
    if (!chat || chat.length === 0 || !userInput) return -1;
    const tailIndex = chat.length - 1;
    const tail = chat[tailIndex] as Record<string, unknown>;
    if (!tail || tail['is_user'] !== true) return -1;
    if (this.readMessagePlotText(tail) || this.readMessagePlotRoundId(tail)) return -1;
    const mes = typeof tail['mes'] === 'string' ? (tail['mes'] as string) : '';
    if (!mes) return -1;
    if (mes === userInput) return tailIndex;
    if (hashPlotUserInput(mes) === hashPlotUserInput(userInput)) return tailIndex;
    if (mes.startsWith(userInput)) return tailIndex;
    return -1;
  }

  private isHistoryEntryAnchored(
    entry: { readonly messageIndex?: number; readonly boundaryLength?: number },
    anchor?: { readonly chatLength?: number; readonly activeFloorIndex?: number },
  ): boolean {
    if (!anchor) return true;
    if (anchor.activeFloorIndex !== undefined
      && entry.messageIndex !== undefined
      && entry.messageIndex >= anchor.activeFloorIndex) {
      return false;
    }
    if (anchor.chatLength !== undefined
      && entry.messageIndex !== undefined
      && entry.messageIndex >= anchor.chatLength) {
      return false;
    }
    if (anchor.chatLength !== undefined
      && entry.boundaryLength !== undefined
      && entry.boundaryLength > anchor.chatLength) {
      return false;
    }
    return true;
  }

  /** Latest persisted plot text for `targetPresetName` from the settings store. */
  private readPlotHistoryFromSettings(
    targetPresetName: string,
    scopeKey: string,
    anchor?: { readonly chatLength?: number; readonly activeFloorIndex?: number },
  ): string {
    if (!this.settings || scopeKey === '__default__') return '';
    try {
      const sections = this.settings.getActiveProfile().sections;
      const byChat = sections[PLOT_HISTORY_SETTINGS_SECTION];
      if (!isPlainObject(byChat)) return '';
      const entries = byChat[scopeKey];
      if (!Array.isArray(entries)) return '';
      const readEntryText = (entry: unknown): string => {
        if (!isPlainObject(entry)) return '';
        return typeof entry['text'] === 'string' ? entry['text'] : '';
      };
      const readEntryPreset = (entry: unknown): string => {
        if (!isPlainObject(entry)) return '';
        const name = entry['presetName'];
        return typeof name === 'string' ? name.trim() : '';
      };
      const readEntryAnchor = (entry: unknown): { messageIndex?: number; boundaryLength?: number } => {
        if (!isPlainObject(entry)) return {};
        const messageIndex = entry['messageIndex'];
        const boundaryLength = entry['boundaryLength'];
        return {
          ...(typeof messageIndex === 'number' && Number.isFinite(messageIndex) ? { messageIndex } : {}),
          ...(typeof boundaryLength === 'number' && Number.isFinite(boundaryLength) ? { boundaryLength } : {}),
        };
      };
      if (targetPresetName) {
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const entry = entries[i] as unknown;
          if (readEntryPreset(entry) === targetPresetName
            && this.isHistoryEntryAnchored(readEntryAnchor(entry), anchor)) {
            const text = readEntryText(entry);
            if (text) return text;
          }
        }
      }
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i] as unknown;
        if (!readEntryPreset(entry) && this.isHistoryEntryAnchored(readEntryAnchor(entry), anchor)) {
          const text = readEntryText(entry);
          if (text) return text;
        }
      }
      return '';
    } catch {
      return '';
    }
  }

  private readPlotHistoryFromMemory(
    targetPresetName: string,
    scopeKey: string,
    anchor?: { readonly chatLength?: number; readonly activeFloorIndex?: number },
  ): string {
    const tagged = this.plotHistoryByChat.get(this.historyMemoryKey(scopeKey, targetPresetName)) ?? [];
    for (let i = tagged.length - 1; i >= 0; i -= 1) {
      const entry = tagged[i]!;
      if (entry.text && this.isHistoryEntryAnchored(entry, anchor)) return entry.text;
    }
    const untagged = this.plotHistoryByChat.get(this.historyMemoryKey(scopeKey, '')) ?? [];
    for (let i = untagged.length - 1; i >= 0; i -= 1) {
      const entry = untagged[i]!;
      if (entry.text && this.isHistoryEntryAnchored(entry, anchor)) return entry.text;
    }
    return '';
  }

  /**
   * Resolves the latest `$6` history for a preset (defaults to the active
   * preset). Sources, newest-first: host chat messages (`qrf_plot` tagged
   * per preset, legacy untagged fallback), the per-chat settings store,
   * then the in-memory cache. Survives WebView reloads via host/settings
   * persistence — never memory-only when a host or settings domain exists.
   * A read also gives any staged Strategy-2 payload a chance to commit onto
   * its newly created floor (P0-19 "next floor read" flush).
   */
  getLastPlotHistory(presetName?: string): string {
    if (this.pendingPlotHistory && !this.flushingPendingPlotHistory) {
      void this.flushPendingPlotHistory().catch((): undefined => undefined);
    }
    const targetPresetName = presetName?.trim() || this.getActivePreset().name;
    const scopeKey = this.getHistoryScopeKey();
    const chat = this.safeGetChat();
    const anchor = { chatLength: chat?.length };
    return this.readPlotHistoryFromChat(targetPresetName)
      || this.readPlotHistoryFromSettings(targetPresetName, scopeKey, anchor)
      || this.readPlotHistoryFromMemory(targetPresetName, scopeKey, anchor);
  }

  /**
   * Anchor-aware history read used before a run (P0-19): flushes the previous
   * round's staged payload first, then reads the latest history STRICTLY
   * PRIOR to the active floor — never by matching an older user message with
   * identical text. When the active floor has not materialized yet
   * (Strategy 2), every existing floor is strictly prior.
   */
  private async readPlotHistoryForRun(
    targetPresetName: string,
    userInput: string,
    scopeKey: string,
  ): Promise<string> {
    if (this.pendingPlotHistory) {
      try {
        await this.flushPendingPlotHistory();
      } catch {
        // Best-effort: the anchored read below still consults settings/memory.
      }
    }
    const chat = this.safeGetChat();
    const activeFloorIndex = chat ? this.findActiveFloorIndex(chat, userInput) : -1;
    const upperBoundIndex = activeFloorIndex >= 0 ? activeFloorIndex - 1 : undefined;
    const anchor = {
      chatLength: chat?.length,
      ...(activeFloorIndex >= 0 ? { activeFloorIndex } : {}),
    };
    return this.readPlotHistoryFromChat(targetPresetName, upperBoundIndex)
      || this.readPlotHistoryFromSettings(targetPresetName, scopeKey, anchor)
      || this.readPlotHistoryFromMemory(targetPresetName, scopeKey, anchor);
  }

  private pushHistoryToMemory(entry: PlotHistoryEntry, scopeKey: string): void {
    const key = this.historyMemoryKey(scopeKey, entry.presetName);
    let list = this.plotHistoryByChat.get(key);
    if (!list) {
      list = [];
      this.plotHistoryByChat.set(key, list);
    }
    list.push(entry);
    if (list.length > MAX_HISTORY_ENTRIES_PER_CHAT) {
      list.splice(0, list.length - MAX_HISTORY_ENTRIES_PER_CHAT);
    }
  }

  private async persistHistoryToSettings(
    entry: StoredPlotHistoryEntry,
    scopeKey: string,
  ): Promise<void> {
    if (!this.settings || this.disposed || scopeKey === '__default__') return;
    const activeCode = this.settings.getActiveIsolationCode();
    await this.settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      const existing = isPlainObject(profile.sections[PLOT_HISTORY_SETTINGS_SECTION])
        ? { ...(profile.sections[PLOT_HISTORY_SETTINGS_SECTION] as Record<string, unknown>) }
        : {};
      const rawList = Array.isArray(existing[scopeKey]) ? (existing[scopeKey] as unknown[]) : [];
      const stored: Record<string, unknown> = {
        text: entry.text,
        timestamp: entry.timestamp,
        ...(entry.presetName ? { presetName: entry.presetName } : {}),
        ...(entry.presetId ? { presetId: entry.presetId } : {}),
        ...(entry.tasks ? { tasks: { ...entry.tasks } } : {}),
        ...(entry.messageIndex !== undefined ? { messageIndex: entry.messageIndex } : {}),
        ...(entry.roundId ? { roundId: entry.roundId } : {}),
        ...(entry.boundaryLength !== undefined ? { boundaryLength: entry.boundaryLength } : {}),
      };
      existing[scopeKey] = [...rawList.slice(-(MAX_HISTORY_ENTRIES_PER_CHAT - 1)), stored];
      profile.sections[PLOT_HISTORY_SETTINGS_SECTION] = existing;
    });
  }

  private nextPlotHistoryRoundId(seedText: string): string {
    this.plotHistoryRoundCounter += 1;
    const hashPart = hashPlotUserInput(seedText).slice(0, 6) || 'x';
    return `plot_${this.clock.now().toString(36)}_${this.plotHistoryRoundCounter}_${hashPart}`;
  }

  private isHistoryClaimUnclaimed(message: Record<string, unknown>, roundId?: string): boolean {
    if (this.readMessagePlotText(message)) return false;
    const existingRoundId = this.readMessagePlotRoundId(message);
    return !existingRoundId || (roundId !== undefined && existingRoundId === roundId);
  }

  /**
   * Finds the user floor a history payload may claim (P0-19, master
   * `tryFindTarget` adapted): explicit index → `_qrf_plot_round_id` →
   * newly-created floor at/after the round boundary (hash/text match,
   * unclaimed) → trailing unclaimed floor for this input (Strategy 1).
   * NEVER matches an older claimed floor just because its text repeats.
   */
  private findHistoryClaimTarget(
    chat: readonly Record<string, unknown>[],
    claim: {
      readonly roundId?: string;
      readonly userInputHash?: string;
      readonly finalMessageHash?: string;
      readonly userInputText?: string;
      readonly finalMessageText?: string;
      readonly boundaryLength?: number;
      readonly messageIndex?: number;
    },
  ): number {
    if (claim.messageIndex !== undefined
      && Number.isInteger(claim.messageIndex)
      && claim.messageIndex >= 0
      && claim.messageIndex < chat.length) {
      return claim.messageIndex;
    }
    if (claim.roundId) {
      for (let i = chat.length - 1; i >= 0; i -= 1) {
        const message = chat[i] as Record<string, unknown>;
        if (message['is_user'] === true && this.readMessagePlotRoundId(message) === claim.roundId) {
          return i;
        }
      }
    }
    const hasIdentity = Boolean(claim.userInputHash || claim.finalMessageHash
      || claim.userInputText || claim.finalMessageText);
    const strongMatch = (message: Record<string, unknown>): boolean => {
      const mes = typeof message['mes'] === 'string' ? (message['mes'] as string) : '';
      if (!hasIdentity) return true;
      if (claim.userInputText && mes === claim.userInputText) return true;
      if (claim.finalMessageText && mes === claim.finalMessageText) return true;
      if (!mes) return false;
      const mesHash = hashPlotUserInput(mes);
      return Boolean((claim.userInputHash && mesHash === claim.userInputHash)
        || (claim.finalMessageHash && mesHash === claim.finalMessageHash));
    };
    const looseMatch = (message: Record<string, unknown>): boolean => {
      const mes = typeof message['mes'] === 'string' ? (message['mes'] as string) : '';
      if (!mes) return false;
      if (claim.userInputText && mes.startsWith(claim.userInputText)) return true;
      if (claim.finalMessageText && mes.includes(claim.finalMessageText)) return true;
      return false;
    };

    if (claim.boundaryLength !== undefined) {
      const start = Math.max(0, Math.floor(claim.boundaryLength));
      for (let i = start; i < chat.length; i += 1) {
        const message = chat[i] as Record<string, unknown>;
        if (message['is_user'] === true
          && this.isHistoryClaimUnclaimed(message, claim.roundId)
          && strongMatch(message)) {
          return i;
        }
      }
      for (let i = start; i < chat.length; i += 1) {
        const message = chat[i] as Record<string, unknown>;
        if (message['is_user'] === true
          && this.isHistoryClaimUnclaimed(message, claim.roundId)
          && looseMatch(message)) {
          return i;
        }
      }
    }

    // Strategy 1 tail claim: the current floor already materialized and no
    // newer floor appeared since the round started.
    if (chat.length > 0 && (claim.boundaryLength === undefined || claim.boundaryLength >= chat.length)) {
      const tailIndex = chat.length - 1;
      const tail = chat[tailIndex] as Record<string, unknown>;
      if (tail['is_user'] === true
        && this.isHistoryClaimUnclaimed(tail, claim.roundId)
        && strongMatch(tail)) {
        return tailIndex;
      }
    }
    return -1;
  }

  private async writeHistoryToChatMessage(
    chat: readonly Record<string, unknown>[],
    targetIndex: number,
    payload: {
      readonly text: string;
      readonly presetName?: string;
      readonly tasks?: Readonly<Record<string, string>>;
      readonly roundId?: string;
    },
  ): Promise<boolean> {
    const host = this.host;
    if (!host || this.disposed || typeof host.setChatMessages !== 'function') return false;
    const tasksRecord: Record<string, string> = payload.tasks ? { ...payload.tasks } : {};
    const nextMessages = chat.map((message, index) => {
      if (index !== targetIndex) return message;
      return {
        ...message,
        qrf_plot: payload.text,
        ...(payload.presetName ? { qrf_plot_preset: payload.presetName } : {}),
        ...(Object.keys(tasksRecord).length > 0 ? { qrf_plot_tasks: tasksRecord } : {}),
        ...(payload.roundId ? { _qrf_plot_round_id: payload.roundId } : {}),
      } as Record<string, unknown>;
    });
    try {
      const applied = await host.setChatMessages(
        nextMessages as Parameters<typeof host.setChatMessages>[0],
      );
      if (!applied) return false;
    } catch (error) {
      this.logger.warn('[plot] Failed to persist plot history to chat messages:',
        error instanceof Error ? error.message : String(error));
      return false;
    }
    try {
      if (typeof host.saveChat === 'function') {
        await host.saveChat({ immediate: true });
      }
    } catch (error) {
      this.logger.warn('[plot] Failed to save chat after persisting plot history:',
        error instanceof Error ? error.message : String(error));
    }
    return true;
  }

  /**
   * Immediately commits a history payload to its claimable user floor.
   * Returns the committed floor index, or -1 when no floor can be claimed
   * yet (Strategy 2: the payload is staged as pending instead).
   */
  private async tryCommitHistoryToChat(
    entry: StoredPlotHistoryEntry,
    claim: {
      readonly roundId?: string;
      readonly userInput?: string;
      readonly finalMessage?: string;
      readonly messageIndex?: number;
      readonly boundaryLength?: number;
    },
  ): Promise<number> {
    const host = this.host;
    if (!host || this.disposed || typeof host.setChatMessages !== 'function') return -1;
    const chat = this.safeGetChat();
    if (!chat || chat.length === 0) return -1;
    const targetIndex = this.findHistoryClaimTarget(chat, {
      roundId: claim.roundId ?? entry.roundId,
      userInputHash: claim.userInput !== undefined ? hashPlotUserInput(claim.userInput) : undefined,
      finalMessageHash: claim.finalMessage !== undefined ? hashPlotUserInput(claim.finalMessage) : undefined,
      userInputText: claim.userInput,
      finalMessageText: claim.finalMessage,
      boundaryLength: claim.boundaryLength ?? entry.boundaryLength,
      messageIndex: claim.messageIndex ?? entry.messageIndex,
    });
    if (targetIndex < 0) return -1;
    const applied = await this.writeHistoryToChatMessage(chat, targetIndex, {
      text: entry.text,
      presetName: entry.presetName,
      tasks: entry.tasks,
      roundId: claim.roundId ?? entry.roundId,
    });
    return applied ? targetIndex : -1;
  }

  private replaceMemoryHistoryEntryMessageIndex(roundId: string, messageIndex: number): void {
    for (const [key, list] of this.plotHistoryByChat.entries()) {
      const idx = list.findIndex(entry => entry.roundId === roundId);
      if (idx >= 0) {
        list[idx] = { ...list[idx]!, messageIndex };
        this.plotHistoryByChat.set(key, list);
        return;
      }
    }
  }

  private async updateCommittedHistoryIndexInSettings(
    scopeKey: string,
    roundId: string,
    messageIndex: number,
  ): Promise<void> {
    if (!this.settings || this.disposed || scopeKey === '__default__') return;
    const activeCode = this.settings.getActiveIsolationCode();
    await this.settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      const byChat = profile.sections[PLOT_HISTORY_SETTINGS_SECTION];
      if (!isPlainObject(byChat)) return;
      const entries = byChat[scopeKey];
      if (!Array.isArray(entries)) return;
      for (const entry of entries) {
        if (isPlainObject(entry) && entry['roundId'] === roundId) {
          entry['messageIndex'] = messageIndex;
          return;
        }
      }
    });
  }

  /** Returns the staged deferred payload, if any (diagnostics/tests). */
  getPendingPlotHistory(): PendingPlotHistory | null {
    return this.pendingPlotHistory;
  }

  /**
   * Commits a staged Strategy-2 payload onto its newly created user floor
   * (P0-19): finds the first unclaimed user floor at/after the round
   * boundary matching the payload hashes/texts (or the floor already stamped
   * with this round's id) and writes `qrf_plot` / `qrf_plot_preset` /
   * `qrf_plot_tasks`. Returns true when committed (or nothing was pending
   * and the floor already carries this round); false while still deferred
   * or when the payload was superseded by a chat change. Unclaimed older
   * floors with identical text are never overwritten.
   */
  async flushPendingPlotHistory(): Promise<boolean> {
    if (this.flushingPendingPlotHistory) return false;
    const pending = this.pendingPlotHistory;
    if (!pending) return false;
    this.flushingPendingPlotHistory = true;
    try {
      const currentScope = this.getHistoryScopeKey();
      if (pending.chatId && pending.chatId !== '__default__'
        && currentScope !== '__default__' && pending.chatId !== currentScope) {
        this.pendingPlotHistory = null;
        return false;
      }
      const chat = this.safeGetChat();
      if (!chat || chat.length === 0) return false;
      const targetIndex = this.findHistoryClaimTarget(chat, {
        roundId: pending.roundId,
        userInputHash: pending.userInputHash || undefined,
        finalMessageHash: pending.finalMessageHash || undefined,
        userInputText: pending.userInputText,
        finalMessageText: pending.finalMessageText,
        boundaryLength: pending.boundaryLength,
      });
      if (targetIndex < 0) return false;
      const applied = await this.writeHistoryToChatMessage(chat, targetIndex, {
        text: pending.content,
        presetName: pending.presetName,
        tasks: pending.tasks,
        roundId: pending.roundId,
      });
      if (!applied) return false;
      if (this.pendingPlotHistory === pending) {
        this.pendingPlotHistory = null;
      }
      this.replaceMemoryHistoryEntryMessageIndex(pending.roundId, targetIndex);
      try {
        await this.updateCommittedHistoryIndexInSettings(pending.chatId, pending.roundId, targetIndex);
      } catch (error) {
        this.logger.warn('[plot] Failed to record committed plot history index:',
          error instanceof Error ? error.message : String(error));
      }
      return true;
    } finally {
      this.flushingPendingPlotHistory = false;
    }
  }

  /** Alias for {@link flushPendingPlotHistory}. */
  async flushPendingPlotSave(): Promise<boolean> {
    return this.flushPendingPlotHistory();
  }

  /**
   * Persists one history entry across memory, the per-chat settings store,
   * and the host chat message (`qrf_plot` / `qrf_plot_preset` /
   * `qrf_plot_tasks`, legacy-compatible field names). When no user floor can
   * be claimed yet (Strategy 2), the payload is staged as pending for
   * `flushPendingPlotHistory()`. Each channel is best-effort: failures are
   * logged, never thrown into the plot run.
   */
  private async persistPlotHistoryEntry(
    entry: StoredPlotHistoryEntry,
    options: {
      readonly scopeKey: string;
      readonly userInput?: string;
      readonly finalMessage?: string;
      readonly messageIndex?: number;
      readonly roundId?: string;
      readonly boundaryLength?: number;
    },
  ): Promise<void> {
    const roundId = options.roundId ?? entry.roundId ?? this.nextPlotHistoryRoundId(entry.text);
    const boundaryLength = entry.boundaryLength ?? options.boundaryLength;
    const fullEntry: PlotHistoryEntry = {
      ...entry,
      presetName: entry.presetName ?? '',
      roundId,
      ...(boundaryLength !== undefined ? { boundaryLength } : {}),
      ...(entry.messageIndex === undefined && options.messageIndex !== undefined
        ? { messageIndex: options.messageIndex }
        : {}),
    };
    // Memory is updated synchronously so immediate reads (and the legacy
    // sync `savePlotToHistory` signature) already see the new entry.
    this.pushHistoryToMemory(fullEntry, options.scopeKey);

    let committedIndex = -1;
    try {
      committedIndex = await this.tryCommitHistoryToChat(fullEntry, {
        roundId,
        userInput: options.userInput,
        finalMessage: options.finalMessage,
        messageIndex: options.messageIndex,
        boundaryLength,
      });
    } catch (error) {
      this.logger.warn('[plot] Failed to persist plot history to chat:',
        error instanceof Error ? error.message : String(error));
    }

    const storedEntry: StoredPlotHistoryEntry = committedIndex >= 0
      ? { ...fullEntry, messageIndex: committedIndex }
      : fullEntry;
    if (committedIndex >= 0) {
      this.replaceMemoryHistoryEntryMessageIndex(roundId, committedIndex);
      if (this.pendingPlotHistory?.roundId === roundId) {
        this.pendingPlotHistory = null;
      }
    } else {
      // Strategy 2: stage the deferred payload (newer round supersedes).
      this.pendingPlotHistory = {
        roundId,
        userInputHash: options.userInput !== undefined ? hashPlotUserInput(options.userInput) : '',
        finalMessageHash: options.finalMessage !== undefined ? hashPlotUserInput(options.finalMessage) : '',
        content: fullEntry.text,
        presetName: fullEntry.presetName,
        ...(fullEntry.presetId ? { presetId: fullEntry.presetId } : {}),
        tasks: fullEntry.tasks ? { ...fullEntry.tasks } : {},
        chatId: options.scopeKey,
        timestamp: fullEntry.timestamp,
        ...(boundaryLength !== undefined ? { boundaryLength } : {}),
        ...(options.userInput !== undefined ? { userInputText: options.userInput } : {}),
        ...(options.finalMessage !== undefined ? { finalMessageText: options.finalMessage } : {}),
      };
    }
    try {
      await this.persistHistoryToSettings(storedEntry, options.scopeKey);
    } catch (error) {
      this.logger.warn('[plot] Failed to persist plot history to settings:',
        error instanceof Error ? error.message : String(error));
    }
  }

  savePlotToHistory(text: string, messageIndex?: number, presetName?: string): void {
    const cleaned = String(text ?? '').trim();
    if (!cleaned) return;
    const resolvedPresetName = presetName?.trim() || this.getActivePreset().name;
    const entry: StoredPlotHistoryEntry = {
      text: cleaned,
      ...(resolvedPresetName ? { presetName: resolvedPresetName } : {}),
      ...(messageIndex !== undefined ? { messageIndex } : {}),
      timestamp: this.clock.now(),
    };
    const scopeKey = this.getHistoryScopeKey();
    const boundaryLength = this.safeGetChat()?.length;
    // Memory is updated synchronously inside persist; settings/chat writes
    // continue fire-and-forget so this legacy sync signature stays intact.
    void this.persistPlotHistoryEntry(entry, {
      scopeKey,
      messageIndex,
      ...(boundaryLength !== undefined ? { boundaryLength } : {}),
    }).catch((error: unknown) => {
      this.logger.warn('[plot] Failed to persist plot history:',
        error instanceof Error ? error.message : String(error));
    });
  }

  private readStoredSection(): StoredPlotPresetsSection {
    if (!this.settings) {
      // PW-11: a chat binding pointing at a deleted/renamed preset falls back
      // to the global active preset, then to the built-in time recall.
      const known = new Set<string>();
      for (const builtin of createBuiltinPlotPresets()) {
        known.add(builtin.id);
        known.add(builtin.name);
      }
      for (const preset of this.memoryPresets) {
        known.add(preset.id);
        known.add(preset.name);
      }
      const chatId = this.getChatId?.()?.trim() || this.host?.getChatId()?.trim() || '';
      const boundName = chatId ? this.memoryChatBindings.get(chatId) : undefined;
      const resolved = (boundName && known.has(boundName))
        ? boundName
        : (known.has(this.memoryActivePresetId) ? this.memoryActivePresetId : BUILTIN_TIME_RECALL_PRESET_ID);
      return {
        activePresetId: resolved,
        presets: this.memoryPresets.map(clonePreset),
      };
    }

    const sections = this.settings.getActiveProfile().sections;
    const rawPresetsSection = sections[PLOT_PRESETS_SETTINGS_SECTION];
    const rawPlotSettings = sections[PLOT_SETTINGS_SECTION];
    const rawBindings = sections['plotPresetBindingsByChat'] ?? sections['plotPresetBindings'];

    const presetsById = new Map<string, PlotPresetConfig>();
    const addPreset = (item: unknown): void => {
      const normalized = normalizePlotPreset(item);
      if (!normalized || this.builtinIds.has(normalized.id)) return;
      presetsById.set(normalized.id, this.stripBuiltinFlag(normalized));
    };

    let activePresetId = '';

    if (isPlainObject(rawPresetsSection)) {
      if (typeof rawPresetsSection['activePresetId'] === 'string' && rawPresetsSection['activePresetId'].trim()) {
        activePresetId = rawPresetsSection['activePresetId'].trim();
      }
      if (Array.isArray(rawPresetsSection['presets'])) {
        for (const item of rawPresetsSection['presets']) {
          addPreset(item);
        }
      }
    }

    if (isPlainObject(rawPlotSettings)) {
      if (Array.isArray(rawPlotSettings['promptPresets'])) {
        for (const item of rawPlotSettings['promptPresets']) {
          addPreset(item);
        }
      }
      if (
        !activePresetId
        && typeof rawPlotSettings['lastUsedPresetName'] === 'string'
        && rawPlotSettings['lastUsedPresetName'].trim()
      ) {
        activePresetId = rawPlotSettings['lastUsedPresetName'].trim();
      }
      if (
        !activePresetId
        && Array.isArray(rawPlotSettings['plotTasks'])
        && rawPlotSettings['plotTasks'].length > 0
      ) {
        const inlinePreset = normalizePlotPreset(
          { id: 'plot_settings_active', name: '当前剧情配置', plotTasks: rawPlotSettings['plotTasks'] },
          'plot_settings_active',
        );
        if (inlinePreset) {
          presetsById.set(inlinePreset.id, this.stripBuiltinFlag(inlinePreset));
          activePresetId = inlinePreset.id;
        }
      }
    }

    const chatId = this.getChatId?.()?.trim() ?? this.host?.getChatId()?.trim() ?? '';
    let storedBinding = '';
    if (chatId && isPlainObject(rawBindings)) {
      const bound = rawBindings[chatId];
      if (typeof bound === 'string' && bound.trim()) {
        storedBinding = bound.trim();
      } else if (isPlainObject(bound) && typeof bound['presetName'] === 'string' && bound['presetName'].trim()) {
        storedBinding = bound['presetName'].trim();
      }
    }
    // PW-11 resolution chain: chat binding (only when it still names a known
    // preset) → global active preset → built-in time recall. A binding left
    // behind by a deleted/renamed preset must NOT pin the chat to the
    // built-in while a valid global default exists.
    const knownPresetKeys = new Set<string>();
    for (const builtin of createBuiltinPlotPresets()) {
      knownPresetKeys.add(builtin.id);
      knownPresetKeys.add(builtin.name);
    }
    for (const preset of presetsById.values()) {
      knownPresetKeys.add(preset.id);
      knownPresetKeys.add(preset.name);
    }
    const globalPresetId = activePresetId;
    const bindingCandidate = storedBinding
      || (chatId ? this.memoryChatBindings.get(chatId) ?? '' : '');
    if (storedBinding && chatId) {
      // Stored binding is authoritative; keep the optimistic overlay in sync.
      this.memoryChatBindings.set(chatId, storedBinding);
    }
    if (bindingCandidate && knownPresetKeys.has(bindingCandidate)) {
      activePresetId = bindingCandidate;
    } else if (globalPresetId && knownPresetKeys.has(globalPresetId)) {
      activePresetId = globalPresetId;
    } else {
      activePresetId = BUILTIN_TIME_RECALL_PRESET_ID;
    }

    return {
      activePresetId,
      presets: Array.from(presetsById.values()),
    };
  }

  private stripBuiltinFlag(preset: PlotPresetConfig): PlotPresetConfig {
    if (!preset.builtin) return clonePreset(preset);
    const { builtin: _ignored, ...rest } = preset;
    return clonePreset(rest);
  }

  /**
   * Lossless storage sync (P0-F3): operates on the RAW preset lists inside
   * the write draft — never on a pre-read normalized snapshot. Only the
   * preset explicitly being upserted/deleted changes in
   * `plotSettings.promptPresets`; every other raw preset (with all UI fields:
   * task description/triggerWhen/mergeStrategy/finalDirectiveTemplate/
   * taskApiPreset, segment deletable/mainSlot/isMain/isMain2, ...) is kept
   * byte-for-byte. The domain-owned `plotPresets` section mirrors the same
   * raw list.
   */
  private applyRawPresetUpsert(
    draftProfileSections: Record<string, unknown>,
    rawPreset: Record<string, unknown>,
  ): void {
    const incomingId = typeof rawPreset['id'] === 'string' ? rawPreset['id'].trim() : '';
    const incomingName = typeof rawPreset['name'] === 'string' ? rawPreset['name'].trim() : '';
    const matchesIncoming = (item: unknown): boolean => {
      if (!isPlainObject(item)) return false;
      const itemId = typeof item['id'] === 'string' ? item['id'].trim() : '';
      const itemName = typeof item['name'] === 'string' ? item['name'].trim() : '';
      return (incomingId !== '' && (itemId === incomingId || itemName === incomingId))
        || (incomingName !== '' && (itemId === incomingName || itemName === incomingName));
    };
    const upsertInto = (list: unknown[]): unknown[] => {
      const next = list.slice();
      const idx = next.findIndex(matchesIncoming);
      const stored = cloneLosslessValue(rawPreset);
      if (idx >= 0) {
        next[idx] = stored;
      } else {
        next.push(stored);
      }
      return next;
    };

    const existingPresetsSection = isPlainObject(draftProfileSections[PLOT_PRESETS_SETTINGS_SECTION])
      ? { ...(draftProfileSections[PLOT_PRESETS_SETTINGS_SECTION] as Record<string, unknown>) }
      : {};
    const existingDomainList = Array.isArray(existingPresetsSection['presets'])
      ? (existingPresetsSection['presets'] as unknown[])
      : [];
    existingPresetsSection['presets'] = upsertInto(existingDomainList);
    if (typeof existingPresetsSection['activePresetId'] !== 'string'
      || !(existingPresetsSection['activePresetId'] as string).trim()) {
      existingPresetsSection['activePresetId'] = BUILTIN_TIME_RECALL_PRESET_ID;
    }
    draftProfileSections[PLOT_PRESETS_SETTINGS_SECTION] = existingPresetsSection;

    const existingPlotSettings = isPlainObject(draftProfileSections[PLOT_SETTINGS_SECTION])
      ? { ...(draftProfileSections[PLOT_SETTINGS_SECTION] as Record<string, unknown>) }
      : {};
    const existingPromptList = Array.isArray(existingPlotSettings['promptPresets'])
      ? (existingPlotSettings['promptPresets'] as unknown[])
      : [];
    existingPlotSettings['promptPresets'] = upsertInto(existingPromptList);
    draftProfileSections[PLOT_SETTINGS_SECTION] = existingPlotSettings;
  }

  /** Removes one preset (by id-or-name) from both raw lists inside the draft. */
  private applyRawPresetDelete(
    draftProfileSections: Record<string, unknown>,
    removedId: string,
    removedName: string,
  ): void {
    const isRemoved = (item: unknown): boolean => {
      if (!isPlainObject(item)) return false;
      const itemId = typeof item['id'] === 'string' ? item['id'].trim() : '';
      const itemName = typeof item['name'] === 'string' ? item['name'].trim() : '';
      return itemId === removedId || itemName === removedId
        || itemId === removedName || itemName === removedName;
    };
    const filterList = (list: unknown[]): unknown[] => list.filter(item => !isRemoved(item));

    const existingPresetsSection = isPlainObject(draftProfileSections[PLOT_PRESETS_SETTINGS_SECTION])
      ? { ...(draftProfileSections[PLOT_PRESETS_SETTINGS_SECTION] as Record<string, unknown>) }
      : {};
    const existingDomainList = Array.isArray(existingPresetsSection['presets'])
      ? (existingPresetsSection['presets'] as unknown[])
      : [];
    existingPresetsSection['presets'] = filterList(existingDomainList);
    const activeId = typeof existingPresetsSection['activePresetId'] === 'string'
      ? (existingPresetsSection['activePresetId'] as string).trim()
      : '';
    if (activeId === removedId || activeId === removedName) {
      existingPresetsSection['activePresetId'] = BUILTIN_TIME_RECALL_PRESET_ID;
    }
    draftProfileSections[PLOT_PRESETS_SETTINGS_SECTION] = existingPresetsSection;

    if (isPlainObject(draftProfileSections[PLOT_SETTINGS_SECTION])) {
      const existingPlotSettings = {
        ...(draftProfileSections[PLOT_SETTINGS_SECTION] as Record<string, unknown>),
      };
      if (Array.isArray(existingPlotSettings['promptPresets'])) {
        existingPlotSettings['promptPresets'] = filterList(
          existingPlotSettings['promptPresets'] as unknown[],
        );
      }
      const lastUsed = existingPlotSettings['lastUsedPresetName'];
      if (typeof lastUsed === 'string'
        && (lastUsed.trim() === removedId || lastUsed.trim() === removedName)) {
        existingPlotSettings['lastUsedPresetName'] = createBuiltinTimeRecallPreset().name;
      }
      draftProfileSections[PLOT_SETTINGS_SECTION] = existingPlotSettings;
    }

    // PW-11: clean up stale per-chat bindings pointing at the deleted preset
    // so those chats fall back to the global active preset (not built-in).
    for (const sectionKey of [PLOT_PRESET_BINDINGS_SECTION, PLOT_PRESET_BINDINGS_LEGACY_SECTION]) {
      const rawBindings = draftProfileSections[sectionKey];
      if (!isPlainObject(rawBindings)) continue;
      const nextBindings: Record<string, unknown> = { ...(rawBindings as Record<string, unknown>) };
      let changed = false;
      for (const [chatKey, bound] of Object.entries(nextBindings)) {
        const boundName = typeof bound === 'string'
          ? bound.trim()
          : isPlainObject(bound) && typeof bound['presetName'] === 'string'
            ? (bound['presetName'] as string).trim()
            : '';
        if (boundName === removedId || boundName === removedName) {
          delete nextBindings[chatKey];
          changed = true;
        }
      }
      if (changed) {
        draftProfileSections[sectionKey] = nextBindings;
      }
    }
  }

  /**
   * Writes ONLY the global active pointers (`plotPresets.activePresetId` +
   * `plotSettings.lastUsedPresetName`); preset lists are never rewritten.
   */
  private applyGlobalActivePreset(
    draftProfileSections: Record<string, unknown>,
    matchedId: string,
    matchedName: string,
  ): void {
    const existingPresetsSection = isPlainObject(draftProfileSections[PLOT_PRESETS_SETTINGS_SECTION])
      ? { ...(draftProfileSections[PLOT_PRESETS_SETTINGS_SECTION] as Record<string, unknown>) }
      : {};
    existingPresetsSection['activePresetId'] = matchedId;
    if (!Array.isArray(existingPresetsSection['presets'])) {
      existingPresetsSection['presets'] = [];
    }
    draftProfileSections[PLOT_PRESETS_SETTINGS_SECTION] = existingPresetsSection;

    const existingPlotSettings = isPlainObject(draftProfileSections[PLOT_SETTINGS_SECTION])
      ? { ...(draftProfileSections[PLOT_SETTINGS_SECTION] as Record<string, unknown>) }
      : {};
    existingPlotSettings['lastUsedPresetName'] = matchedName;
    draftProfileSections[PLOT_SETTINGS_SECTION] = existingPlotSettings;
  }

  listPresets(): readonly PlotPresetConfig[] {
    const builtins = createBuiltinPlotPresets();
    const stored = this.readStoredSection();
    return [...builtins, ...(stored.presets ?? [])];
  }

  getActivePreset(): PlotPresetConfig {
    const stored = this.readStoredSection();
    const targetId = stored.activePresetId ?? BUILTIN_TIME_RECALL_PRESET_ID;
    const all = this.listPresets();
    const found = all.find(preset => preset.id === targetId || preset.name === targetId);
    return found ?? createBuiltinTimeRecallPreset();
  }

  async setActivePreset(presetIdOrName: string): Promise<boolean> {
    if (this.disposed) return false;
    const trimmed = presetIdOrName.trim();
    if (!trimmed) return false;

    const matched = this.listPresets().find(preset => preset.id === trimmed || preset.name === trimmed);
    if (!matched) return false;

    if (!this.settings) {
      this.memoryActivePresetId = matched.id;
      return true;
    }

    const activeCode = this.settings.getActiveIsolationCode();
    const writeResult = await this.settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      // Global pointer only — `promptPresets` raw list stays untouched.
      this.applyGlobalActivePreset(profile.sections, matched.id, matched.name);
    });

    return writeResult.ok;
  }

  /**
   * Sets the GLOBAL default preset (same semantics as `setActivePreset`) and
   * clears the current chat's binding so this chat deterministically follows
   * the new default. Chat-scoped selection must use
   * `setActivePresetForCurrentChat`, which never touches global pointers.
   */
  async setDefaultPreset(presetIdOrName: string): Promise<boolean> {
    if (this.disposed) return false;
    const trimmed = presetIdOrName.trim();
    if (!trimmed) return false;
    const matched = this.listPresets().find(preset => preset.id === trimmed || preset.name === trimmed);
    if (!matched) return false;

    const chatId = this.resolveChatId();
    if (chatId) {
      this.memoryChatBindings.delete(chatId);
    }
    if (!this.settings) {
      this.memoryActivePresetId = matched.id;
      return true;
    }

    const activeCode = this.settings.getActiveIsolationCode();
    const writeResult = await this.settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      this.applyGlobalActivePreset(profile.sections, matched.id, matched.name);
      if (chatId) {
        this.applyChatBindingWrite(profile.sections, chatId, undefined);
      }
    });
    return writeResult.ok;
  }

  /**
   * Binds a preset to the current chat ONLY. Never writes the global default
   * (`lastUsedPresetName` / `plotPresets.activePresetId`) and never rewrites
   * `plotSettings.promptPresets`. The optimistic overlay is updated
   * synchronously so an immediate read cannot bounce back to the global
   * default while the settings snapshot is still settling.
   */
  async setActivePresetForCurrentChat(
    presetIdOrName: string,
    explicitChatId?: string,
  ): Promise<boolean> {
    if (this.disposed) return false;
    const trimmed = presetIdOrName.trim();
    if (!trimmed) return false;
    const matched = this.listPresets().find(preset => preset.id === trimmed || preset.name === trimmed);
    if (!matched) return false;

    const chatId = this.resolveChatId(explicitChatId);
    if (!chatId) {
      this.logger.warn('[plot] Cannot bind preset for current chat: no chat id available');
      return false;
    }
    this.memoryChatBindings.set(chatId, matched.name);

    if (!this.settings) {
      return true;
    }
    const activeCode = this.settings.getActiveIsolationCode();
    const writeResult = await this.settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      this.applyChatBindingWrite(profile.sections, chatId, matched.name);
    });
    return writeResult.ok;
  }

  /** Clears the current chat's preset binding so the chat follows the global default. */
  async clearActivePresetForCurrentChat(explicitChatId?: string): Promise<boolean> {
    if (this.disposed) return false;
    const chatId = this.resolveChatId(explicitChatId);
    if (!chatId) return false;
    this.memoryChatBindings.delete(chatId);
    if (!this.settings) {
      return true;
    }
    const activeCode = this.settings.getActiveIsolationCode();
    const writeResult = await this.settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      this.applyChatBindingWrite(profile.sections, chatId, undefined);
    });
    return writeResult.ok;
  }

  /** Returns the stored chat-scoped preset binding (preset name) for a chat, if any. */
  getChatPresetBinding(explicitChatId?: string): string | undefined {
    const chatId = this.resolveChatId(explicitChatId);
    if (!chatId) return undefined;
    if (!this.settings) {
      return this.memoryChatBindings.get(chatId);
    }
    const sections = this.settings.getActiveProfile().sections;
    const rawBindings = sections[PLOT_PRESET_BINDINGS_SECTION] ?? sections[PLOT_PRESET_BINDINGS_LEGACY_SECTION];
    if (isPlainObject(rawBindings)) {
      const bound = rawBindings[chatId];
      if (typeof bound === 'string' && bound.trim()) {
        return bound.trim();
      }
      if (isPlainObject(bound) && typeof bound['presetName'] === 'string' && bound['presetName'].trim()) {
        return bound['presetName'].trim();
      }
    }
    return this.memoryChatBindings.get(chatId);
  }

  /** Writes (or clears, when `presetName` is undefined) one chat binding in both stores. */
  private applyChatBindingWrite(
    draftProfileSections: Record<string, unknown>,
    chatId: string,
    presetName: string | undefined,
  ): void {
    const applyTo = (sectionKey: string): void => {
      const existing = isPlainObject(draftProfileSections[sectionKey])
        ? { ...(draftProfileSections[sectionKey] as Record<string, unknown>) }
        : {};
      if (presetName === undefined) {
        delete existing[chatId];
      } else {
        existing[chatId] = presetName;
      }
      draftProfileSections[sectionKey] = existing;
    };
    applyTo(PLOT_PRESET_BINDINGS_SECTION);
    applyTo(PLOT_PRESET_BINDINGS_LEGACY_SECTION);
  }

  async upsertPreset(preset: PlotPresetConfig): Promise<boolean> {
    if (this.disposed) return false;
    const normalized = normalizePlotPreset(preset, preset.id);
    if (!normalized) return false;

    if (this.builtinIds.has(normalized.id)) {
      this.logger.warn(`[plot] Refused to overwrite built-in preset "${normalized.id}"`);
      return false;
    }

    const sanitized = this.stripBuiltinFlag(normalized);

    if (!this.settings) {
      const idx = this.memoryPresets.findIndex(item => item.id === sanitized.id || item.name === sanitized.name);
      if (idx >= 0) {
        this.memoryPresets[idx] = sanitized;
      } else {
        this.memoryPresets.push(sanitized);
      }
      return true;
    }

    const activeCode = this.settings.getActiveIsolationCode();
    // Raw incoming preset (all user fields preserved), builtin flag stripped.
    const rawIncoming = cloneLosslessValue(preset) as unknown as Record<string, unknown>;
    delete rawIncoming['builtin'];
    const writeResult = await this.settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      // Draft-raw upsert: other presets in `promptPresets` keep every field;
      // only this preset's raw object is replaced/inserted (both lists).
      this.applyRawPresetUpsert(profile.sections, rawIncoming);
    });

    return writeResult.ok;
  }

  async deletePreset(presetIdOrName: string): Promise<boolean> {
    if (this.disposed) return false;
    const trimmed = presetIdOrName.trim();
    if (!trimmed) return false;

    if (this.builtinIds.has(trimmed)) {
      this.logger.warn(`[plot] Refused to delete built-in preset "${trimmed}"`);
      return false;
    }

    const builtins = createBuiltinPlotPresets();
    if (builtins.some(b => b.name === trimmed && b.id !== trimmed)) {
      const customMatch = (this.readStoredSection().presets ?? []).some(
        item => item.id === trimmed || item.name === trimmed,
      );
      if (!customMatch) {
        this.logger.warn(`[plot] Refused to delete built-in preset "${trimmed}"`);
        return false;
      }
    }

    if (!this.settings) {
      const idx = this.memoryPresets.findIndex(item => item.id === trimmed || item.name === trimmed);
      if (idx < 0) return false;
      const removed = this.memoryPresets[idx]!;
      this.memoryPresets.splice(idx, 1);
      if (this.memoryActivePresetId === removed.id || this.memoryActivePresetId === removed.name) {
        this.memoryActivePresetId = BUILTIN_TIME_RECALL_PRESET_ID;
      }
      // PW-11: drop stale chat bindings for the deleted preset.
      for (const [chatKey, boundName] of [...this.memoryChatBindings.entries()]) {
        if (boundName === removed.id || boundName === removed.name) {
          this.memoryChatBindings.delete(chatKey);
        }
      }
      return true;
    }

    const current = this.readStoredSection();
    const existing = current.presets ?? [];
    const removed = existing.find(item => item.id === trimmed || item.name === trimmed);
    if (!removed) {
      return false;
    }
    const activeCode = this.settings.getActiveIsolationCode();
    const writeResult = await this.settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      // Draft-raw delete: surviving raw presets keep every field untouched.
      this.applyRawPresetDelete(profile.sections, removed.id, removed.name);
    });

    if (writeResult.ok) {
      for (const [chatKey, boundName] of [...this.memoryChatBindings.entries()]) {
        if (boundName === removed.id || boundName === removed.name) {
          this.memoryChatBindings.delete(chatKey);
        }
      }
    }
    return writeResult.ok;
  }

  /** Candidate per-character keys for the current character (PR-06). */
  private getPlotCharacterKeys(): string[] {
    try {
      let character: ReturnType<NonNullable<typeof this.host>['getCurrentCharacter']> = null;
      try {
        character = typeof this.host?.getCurrentCharacter === 'function'
          ? this.host.getCurrentCharacter()
          : null;
      } catch {
        character = null;
      }
      let hostCharacterId: string | null = null;
      try {
        hostCharacterId = typeof this.host?.getCharacterId === 'function'
          ? this.host.getCharacterId()
          : null;
      } catch {
        hostCharacterId = null;
      }
      const keys = resolvePlotCharacterKeys(
        character ? { id: character.id, name: character.name, raw: character.raw } : null,
        hostCharacterId,
      );
      // Prefer the avatar-based master key when the host exposes it directly.
      const avatarGetter = (this.host as unknown as Record<string, unknown> | undefined)?.['getCharacterAvatar'];
      if (typeof avatarGetter === 'function') {
        try {
          const avatar = (avatarGetter as () => unknown).call(this.host);
          if (typeof avatar === 'string' && avatar.trim()) {
            const prefixed = `char:${avatar.trim()}`;
            if (!keys.includes(prefixed)) keys.unshift(prefixed);
            if (!keys.includes(avatar.trim())) keys.splice(keys.indexOf(prefixed) + 1, 0, avatar.trim());
          }
        } catch {
          // Keep the keys derived from the character record.
        }
      }
      return keys;
    } catch {
      return [];
    }
  }

  /**
   * Persists one character's plot worldbook config into
   * `sections.plotWorldbookConfigByCharacter[characterKey]` (PR-06).
   * Returns false when no settings domain/key/config is available or the
   * write fails.
   */
  async savePlotWorldbookConfigForCharacter(
    characterKey: string,
    config: unknown,
  ): Promise<boolean> {
    if (this.disposed || !this.settings) return false;
    const key = typeof characterKey === 'string' ? characterKey.trim() : '';
    if (!key || !isPlainObject(config)) return false;
    const cloned = cloneLosslessValue(config) as Record<string, unknown>;
    const activeCode = this.settings.getActiveIsolationCode();
    const writeResult = await this.settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      const existing = isPlainObject(profile.sections['plotWorldbookConfigByCharacter'])
        ? { ...(profile.sections['plotWorldbookConfigByCharacter'] as Record<string, unknown>) }
        : {};
      existing[key] = cloneLosslessValue(cloned);
      profile.sections['plotWorldbookConfigByCharacter'] = existing;
    });
    return writeResult.ok;
  }

  private resolvePresetForRun(request: PlotRunRequest): PlotPresetConfig {
    if (request.presetOverride) {
      return normalizePlotPreset(request.presetOverride, request.presetOverride.id) ?? request.presetOverride;
    }
    if (request.presetId) {
      const match = this.listPresets().find(
        preset => preset.id === request.presetId || preset.name === request.presetId,
      );
      if (match) return match;
    }
    return this.getActivePreset();
  }

  private buildApiPresetResolutionInputs(): PlotApiPresetResolutionInputs {
    if (!this.settings) return {};
    const profile = this.settings.getActiveProfile();
    const sections = profile.sections;
    const rawOverrides = sections['plotTaskApiPresetOverridesById'];
    const overridesByTaskId: Record<string, string> = {};
    if (isPlainObject(rawOverrides)) {
      for (const [taskId, val] of Object.entries(rawOverrides)) {
        if (typeof val === 'string' && val.trim()) {
          overridesByTaskId[taskId] = val.trim();
        }
      }
    }
    const plotApiPreset =
      typeof sections['plotApiPreset'] === 'string' ? sections['plotApiPreset'].trim() : undefined;
    const featurePresetId = profile.featurePresetIds.plot?.trim();
    const activePresetId = profile.activeApiPresetId?.trim();

    return {
      overridesByTaskId,
      ...(plotApiPreset ? { plotApiPreset } : {}),
      ...(featurePresetId ? { featurePresetId } : {}),
      ...(activePresetId ? { activePresetId } : {}),
    };
  }

  async runPlotProgression(request: PlotRunRequest): Promise<PlotRunResult> {
    const startedAt = this.clock.now();
    const duration = (): number => Math.max(0, this.clock.now() - startedAt);
    const preset = this.resolvePresetForRun(request);

    if (this.disposed) {
      return {
        status: 'aborted',
        presetName: preset.name,
        taskResults: [],
        mergedTags: {},
        finalInjectionText: '',
        durationMs: duration(),
      };
    }

    // 1. Standalone chronicle recall pauses plot progression entirely.
    if (this.recallDomain?.isStandaloneActive()) {
      return {
        status: 'paused_by_recall',
        presetName: preset.name,
        taskResults: [],
        mergedTags: {},
        finalInjectionText: '',
        durationMs: duration(),
      };
    }

    // 2. Enforce rate limit ONLY when explicitly configured (> 0) and not bypassed.
    if (!request.bypassRateLimit) {
      const rateLimitMs = preset.rateLimitMs ?? 0;
      if (rateLimitMs > 0) {
        const decision = this.rateGuard.canRun(rateLimitMs);
        if (!decision.allowed) {
          return {
            status: 'rate_limited',
            presetName: preset.name,
            taskResults: [],
            mergedTags: {},
            finalInjectionText: '',
            durationMs: duration(),
            error: `Plot progression rate limited (${decision.remainingMs}ms remaining)`,
          };
        }
      }
    }

    if (request.signal?.aborted) {
      return {
        status: 'aborted',
        presetName: preset.name,
        taskResults: [],
        mergedTags: {},
        finalInjectionText: '',
        durationMs: duration(),
      };
    }

    // 3. In-flight deduplication: skip concurrent re-entry instead of aborting the active planning run.
    if (this.inFlightPromise) {
      this.logger.debug('[plot] Concurrent run skipped; awaiting existing in-flight progression.');
      return this.inFlightPromise;
    }

    const runPromise = this.executeSingleRun(request, preset, startedAt);
    this.inFlightPromise = runPromise;
    try {
      return await runPromise;
    } finally {
      if (this.inFlightPromise === runPromise) {
        this.inFlightPromise = null;
      }
    }
  }

  private async executeSingleRun(
    request: PlotRunRequest,
    preset: PlotPresetConfig,
    startedAt: number,
  ): Promise<PlotRunResult> {
    const duration = (): number => Math.max(0, this.clock.now() - startedAt);
    const runController = new AbortController();
    this.activeAbortController = runController;

    const onExternalAbort = (): void => {
      runController.abort(request.signal?.reason);
    };
    if (request.signal) {
      request.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const expectedEpoch = this.epochGuard.current();

    try {
      const catalog = request.catalog !== undefined
        ? request.catalog
        : (this.tableDomain?.getCatalog() ?? null);

      const userPersona = this.host?.getPersonaDescription() ?? '';
      const character = this.host?.getCurrentCharacter();
      const characterDescription = character
        ? [character.description, character.personality, character.scenario].filter(Boolean).join('\n\n')
        : '';
      const historyScopeKey = this.getHistoryScopeKey();
      // P0-19: give a previous round's staged Strategy-2 payload its chance
      // to commit onto the floor that has since materialized, then capture
      // this round's boundary (new floors appear at/after it).
      if (this.pendingPlotHistory) {
        try {
          await this.flushPendingPlotHistory();
        } catch {
          // Best-effort; the anchored read below still applies.
        }
      }
      const historyBoundaryLength = this.safeGetChat()?.length ?? 0;
      // `$6`: persisted history for THIS preset, strictly prior to the active
      // floor. A caller-supplied `previousPlotHistory` (host wiring) still
      // wins when present.
      const requestExtras = request as unknown as Record<string, unknown>;
      const callerPreviousHistory = typeof requestExtras['previousPlotHistory'] === 'string'
        ? (requestExtras['previousPlotHistory'] as string)
        : undefined;
      const previousPlotHistory = callerPreviousHistory !== undefined
        ? callerPreviousHistory
        : await this.readPlotHistoryForRun(preset.name, request.userInput, historyScopeKey);

      const chatMessages = this.host?.getChat();
      const aiFloorCount = Array.isArray(chatMessages)
        ? chatMessages.filter(message => isPlotAiChatMessage(
          message as unknown as Parameters<typeof isPlotAiChatMessage>[0],
        )).length
        : undefined;

      // `$7` source: last `contextTurns` AI floors from host chat with the
      // preset's extract/exclude rules applied. Caller-provided recent
      // messages (already a mixed tail) are only a fallback when no host
      // chat is readable; the scheduler re-applies rules/turns defensively.
      const presetLike = preset as unknown as PlotPresetConfigLike;
      const contextTurns = preset.contextTurns ?? DEFAULT_PLOT_CONTEXT_TURNS;
      const contextExtractTags = readRecordString(presetLike as unknown as Record<string, unknown>, 'contextExtractTags');
      const contextExcludeTags = readRecordString(presetLike as unknown as Record<string, unknown>, 'contextExcludeTags');
      let effectiveRecentMessages: readonly string[] | undefined;
      if (Array.isArray(chatMessages) && chatMessages.length > 0) {
        effectiveRecentMessages = collectRecentAiMessages(
          chatMessages as unknown as Parameters<typeof collectRecentAiMessages>[0],
          {
            contextTurns,
            currentUserInput: request.userInput,
            extractRules: preset.contextExtractRules,
            excludeRules: preset.contextExcludeRules,
            ...(contextExtractTags !== undefined ? { extractTags: contextExtractTags } : {}),
            ...(contextExcludeTags !== undefined ? { excludeTags: contextExcludeTags } : {}),
          },
        );
      } else if (request.recentMessages !== undefined) {
        effectiveRecentMessages = request.recentMessages;
      }

      // PW-07: recent USER floors join the task worldbook trigger window.
      const effectiveRecentUserMessages = Array.isArray(chatMessages) && chatMessages.length > 0
        ? collectRecentUserMessages(
          chatMessages as unknown as Parameters<typeof collectRecentUserMessages>[0],
          { limit: contextTurns, currentUserInput: request.userInput },
        )
        : undefined;

      // Captured during per-task worldbook collection for the final directive
      // (`$1`/`$9`/`$5` resolution after stages complete).
      let capturedWorldbookText: string | undefined;
      let capturedWorldbookNoDbText: string | undefined;
      let capturedSummaryIndexText: string | undefined;

      const collectWorldbookForTask = this.worldbookDomain
        ? async (task: unknown, matchText: string): Promise<{
            worldbookText: string;
            worldbookTextNoDb: string;
            summaryIndexText?: string;
          }> => {
            const sections = this.settings?.getActiveProfile().sections;
            // PR-06: per-character plot worldbook config first.
            const characterKeys = this.getPlotCharacterKeys();
            let resolvedCharacterKey: string | undefined;
            const byCharacter = isPlainObject(sections?.['plotWorldbookConfigByCharacter'])
              ? (sections!['plotWorldbookConfigByCharacter'] as Record<string, unknown>)
              : undefined;
            if (byCharacter) {
              for (const key of characterKeys) {
                if (isPlainObject(byCharacter[key])) {
                  resolvedCharacterKey = key;
                  break;
                }
              }
            }
            const { full, noDb } = resolvePlotWorldbookReadConfigs(sections, resolvedCharacterKey);
            if (!resolvedCharacterKey && characterKeys.length > 0) {
              // Persist the fallback config under this character's key so the
              // choice is scoped per character from now on (master migration).
              const plotSettingsSection = isPlainObject(sections?.[PLOT_SETTINGS_SECTION])
                ? (sections![PLOT_SETTINGS_SECTION] as Record<string, unknown>)
                : undefined;
              const fallbackRaw = plotSettingsSection?.['plotWorldbookConfig']
                ?? sections?.['plotWorldbookConfig'];
              if (isPlainObject(fallbackRaw)) {
                try {
                  await this.savePlotWorldbookConfigForCharacter(characterKeys[0]!, fallbackRaw);
                } catch {
                  // Best-effort seeding; collection proceeds with the fallback.
                }
              }
            }
            const collectedFull = await this.worldbookDomain!.collectWorldbookContext(full, matchText);
            capturedWorldbookText = collectedFull.formattedText;
            // PW-01: the `CustomExport-纪要索引` worldbook entry wins as `$5`.
            const summaryFromBook = findSummaryIndexWorldbookContent(
              collectedFull.entries as unknown as readonly unknown[],
            );
            if (summaryFromBook.trim()) {
              capturedSummaryIndexText = summaryFromBook;
            }
            // `$9` is a REAL second collection with database-generated
            // entries excluded — collected only when the task references
            // `$9` (and `$1` itself does not already exclude them).
            const needsNoDb = taskReferencesDatabaseExcludedWorldbook(
              task as unknown as Parameters<typeof taskReferencesDatabaseExcludedWorldbook>[0],
            );
            const noDbText = (full.excludeDatabaseGenerated || !needsNoDb)
              ? collectedFull.formattedText
              : (await this.worldbookDomain!.collectWorldbookContext(noDb, matchText)).formattedText;
            capturedWorldbookNoDbText = noDbText;
            return {
              worldbookText: collectedFull.formattedText,
              worldbookTextNoDb: noDbText,
              ...(capturedSummaryIndexText !== undefined
                ? { summaryIndexText: capturedSummaryIndexText }
                : {}),
            };
          }
        : undefined;

      // When per-task collection is available it is authoritative ($1/$9 per
      // task match text); a single host-collected string is only forwarded
      // when no worldbook domain can collect per task.
      const callerWorldbookNoDb = typeof requestExtras['worldbookTextNoDb'] === 'string'
        ? (requestExtras['worldbookTextNoDb'] as string)
        : undefined;
      const callerSummaryIndexText = typeof requestExtras['summaryIndexText'] === 'string'
        ? (requestExtras['summaryIndexText'] as string)
        : undefined;

      const stageResult = await executePlotStages({
        tasks: preset.tasks,
        aiGateway: this.aiGateway,
        ...(this.recallDomain ? { recallDomain: this.recallDomain } : {}),
        userInput: request.userInput,
        ...(effectiveRecentMessages !== undefined ? { recentMessages: effectiveRecentMessages } : {}),
        ...(!collectWorldbookForTask && request.worldbookText !== undefined
          ? { worldbookText: request.worldbookText }
          : {}),
        ...(!collectWorldbookForTask && callerWorldbookNoDb !== undefined
          ? { worldbookTextNoDb: callerWorldbookNoDb }
          : {}),
        ...(collectWorldbookForTask ? { collectWorldbookForTask } : {}),
        ...(callerSummaryIndexText !== undefined ? { summaryIndexText: callerSummaryIndexText } : {}),
        previousPlotHistory,
        lastPlotContent: previousPlotHistory,
        ...(effectiveRecentUserMessages !== undefined
          ? { recentUserMessages: effectiveRecentUserMessages }
          : {}),
        userPersona,
        characterDescription,
        catalog,
        rates: {
          rateMain: preset.rateMain ?? 1,
          ratePersonal: preset.ratePersonal ?? 1,
          // Master settings default for an omitted erotic rate (PW-10).
          rateErotic: preset.rateErotic ?? 0,
          rateCuckold: preset.rateCuckold ?? 1,
        },
        ...(preset.recallCount !== undefined ? { recallCount: preset.recallCount } : {}),
        ...(aiFloorCount !== undefined ? { aiFloorCount } : {}),
        contextTurns,
        contextExtractRules: preset.contextExtractRules,
        contextExcludeRules: preset.contextExcludeRules,
        ...(contextExtractTags !== undefined ? { contextExtractTags } : {}),
        ...(contextExcludeTags !== undefined ? { contextExcludeTags } : {}),
        apiPresetResolution: this.buildApiPresetResolutionInputs(),
        concurrency: this.concurrency,
        signal: runController.signal,
        epochGuard: this.epochGuard,
        expectedEpoch,
        clock: this.clock,
        logger: this.logger,
      });

      if (stageResult.aborted || stageResult.staleEpoch || runController.signal.aborted) {
        return {
          status: 'aborted',
          presetName: preset.name,
          taskResults: stageResult.taskResults,
          mergedTags: stageResult.mergedTags,
          finalInjectionText: '',
          durationMs: duration(),
        };
      }

      if (stageResult.taskResults.length === 0) {
        return {
          status: 'empty',
          presetName: preset.name,
          taskResults: [],
          mergedTags: {},
          finalInjectionText: '',
          durationMs: duration(),
        };
      }

      const hasError = stageResult.failedStage !== undefined || stageResult.taskResults.every(result => result.status === 'error');
      if (hasError) {
        const firstError = stageResult.taskResults.find(result => result.error)?.error;
        return {
          status: 'error',
          presetName: preset.name,
          taskResults: stageResult.taskResults,
          mergedTags: stageResult.mergedTags,
          finalInjectionText: '',
          durationMs: duration(),
          ...(firstError ? { error: firstError } : {}),
          ...(stageResult.failedStage !== undefined ? { failedStage: stageResult.failedStage } : {}),
          ...(stageResult.apiRetriesExhausted ? { apiRetriesExhausted: true } : {}),
        };
      }

      const rawHistoryText = buildPlotHistoryTextFromTaskResults(stageResult.taskResults);

      const hasInjectTemplate = Boolean(preset.injectTemplate?.trim());
      const hasFinalDirective = Boolean(preset.finalSystemDirective?.trim());
      // PW-05: with neither `injectTemplate` nor `finalSystemDirective`, fall
      // back to master's default SYSTEM_DIRECTIVE wrapper (not bare tags).
      let effectiveTemplate = (preset.injectTemplate?.trim() ? preset.injectTemplate : undefined)
        ?? (preset.finalSystemDirective?.trim() ? preset.finalSystemDirective : undefined)
        ?? DEFAULT_PLOT_FINAL_DIRECTIVE;
      if (effectiveTemplate) {
        // Resolve legacy master directive variables ($1/$5/$6/$7/$9/$U/$C,
        // {sulv1..4}/{zhaohui} + bare forms) with `contextExcludeRules`
        // applied to every interpolated value (PW-06), while preserving
        // `{{tag}}`, `$8`, and `{{userInput}}` for `formatMergedPlotInjection`
        // so `appendUnreferenced` tracks tag usage accurately.
        const excludeRules = parseContextBoundaryRules(
          preset.contextExcludeRules,
          contextExcludeTags,
        );
        const filterInjected = (value: string): string =>
          excludeRules.length > 0 ? applyExcludeRulesToText(value, excludeRules) : value;
        const directiveVars: Readonly<Record<string, string>> = {
          $1: wrapWorldbookContextForPlot(filterInjected(capturedWorldbookText ?? request.worldbookText ?? '')),
          $5: filterInjected(capturedSummaryIndexText ?? callerSummaryIndexText ?? formatSummaryIndexFromCatalog(catalog)),
          $6: filterInjected(previousPlotHistory),
          $7: filterInjected(formatRecentAiMessagesForPlot(effectiveRecentMessages)),
          $9: wrapWorldbookContextForPlot(filterInjected(capturedWorldbookNoDbText ?? callerWorldbookNoDb ?? request.worldbookText ?? '')),
          $U: filterInjected(userPersona),
          $C: filterInjected(characterDescription),
        };
        const rateVars: Readonly<Record<string, string>> = {
          sulv1: String(preset.rateMain ?? 1),
          sulv2: String(preset.ratePersonal ?? 1),
          sulv3: String(preset.rateErotic ?? 0),
          sulv4: String(preset.rateCuckold ?? 1),
          zhaohui: String(preset.recallCount ?? DEFAULT_PLOT_RECALL_COUNT),
        };
        // Single-pass replacement: inserted values are never rescanned for
        // further placeholders, and `$8` is left for `formatMergedPlotInjection`.
        effectiveTemplate = effectiveTemplate.replace(
          /\$(1|5|6|7|9|U|C)(?![0-9A-Za-z_])/g,
          (_match, key: string) => directiveVars[`$${key}`] ?? '',
        );
        effectiveTemplate = effectiveTemplate
          .replace(/\{(sulv[1-4]|zhaohui)\}/gi, (_match, key: string) => rateVars[key.toLowerCase()] ?? '')
          .replace(/\b(sulv[1-4]|zhaohui)\b/gi, (_match, key: string) => rateVars[key.toLowerCase()] ?? '');
        // PW-04: safely evaluate template syntax in the directive itself.
        effectiveTemplate = evaluatePlotTemplateText(effectiveTemplate, {
          catalog,
          seedContent: [request.userInput, ...(effectiveRecentMessages ?? [])].filter(Boolean).join('\n'),
          plotContent: previousPlotHistory,
          logger: this.logger,
        });
      }

      const finalInjectionText = formatMergedPlotInjection(
        stageResult.mergedTags,
        effectiveTemplate,
        {
          userInput: request.userInput,
          injectOnlyTags: stageResult.injectOnlyTags,
          appendUnreferenced: !hasInjectTemplate,
          rawFallbackText: rawHistoryText,
          // Master final-directive semantics: referenced `{{tag}}` placeholders
          // become wrapped `<tag>…</tag>` blocks; injectTemplate stays raw.
          wrapTemplateTags: !hasInjectTemplate && hasFinalDirective,
          contextExcludeRules: preset.contextExcludeRules,
          contextExcludeTags,
        },
      );

      // Persist `$6` history for the NEXT run: RAW task responses (never the
      // final injected directive text), tagged with this preset, in host
      // chat + per-chat settings + memory. Best-effort: never fails the run.
      // Skipped when the chat changed underneath us mid-run.
      if (rawHistoryText && this.getHistoryScopeKey() === historyScopeKey) {
        const tasksRecord: Record<string, string> = {};
        for (const result of stageResult.taskResults) {
          if ((result.status === 'ok' || result.status === 'delegated_recall')
            && result.taskId
            && result.rawResponse.trim()) {
            tasksRecord[result.taskId] = result.rawResponse.trim();
          }
        }
        await this.persistPlotHistoryEntry(
          {
            text: rawHistoryText,
            presetName: preset.name,
            presetId: preset.id,
            tasks: tasksRecord,
            timestamp: this.clock.now(),
          },
          {
            scopeKey: historyScopeKey,
            userInput: request.userInput,
            finalMessage: finalInjectionText,
            boundaryLength: historyBoundaryLength,
          },
        );
      }

      this.rateGuard.recordRun();

      return {
        status: 'ok',
        presetName: preset.name,
        taskResults: stageResult.taskResults,
        mergedTags: stageResult.mergedTags,
        finalInjectionText,
        durationMs: duration(),
      };
    } catch (error) {
      if (runController.signal.aborted) {
        return {
          status: 'aborted',
          presetName: preset.name,
          taskResults: [],
          mergedTags: {},
          finalInjectionText: '',
          durationMs: duration(),
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error('[plot] Plot progression run failed:', message);
      return {
        status: 'error',
        presetName: preset.name,
        taskResults: [],
        mergedTags: {},
        finalInjectionText: '',
        durationMs: duration(),
        error: message,
      };
    } finally {
      if (request.signal) {
        request.signal.removeEventListener('abort', onExternalAbort);
      }
      if (this.activeAbortController === runController) {
        this.activeAbortController = null;
      }
    }
  }

  abortActiveRun(): void {
    if (this.ownsEpochGuard && this.activeAbortController) {
      this.epochGuard.advance();
    }
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    try {
      this.unsubscribePostChatSave?.();
    } catch {
      // Listener teardown is best-effort.
    }
    this.unsubscribePostChatSave = null;
    this.abortActiveRun();
  }

}
