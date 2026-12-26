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
  cloneLosslessValue,
  createBuiltinPlotPresets,
  createBuiltinTimeRecallPreset,
  normalizePlotPreset,
  type PlotPresetConfigLike,
} from './plot-presets';
import { PlotRateGuard } from './plot-rate-guard';
import {
  buildPlotHistoryTextFromTaskResults,
  collectRecentAiMessages,
  formatMergedPlotInjection,
  isPlotAiChatMessage,
} from './plot-tag-utils';
import {
  DEFAULT_PLOT_CONCURRENCY,
  executePlotStages,
  formatSummaryIndexFromCatalog,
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
}

interface PlotHistoryEntry extends StoredPlotHistoryEntry {
  readonly presetName: string;
}

/** Settings section holding per-chat persisted plot history fallback records. */
export const PLOT_HISTORY_SETTINGS_SECTION = 'plotHistoryByChat';
/** Top-level settings sections holding chat-scoped preset bindings. */
export const PLOT_PRESET_BINDINGS_SECTION = 'plotPresetBindingsByChat';
export const PLOT_PRESET_BINDINGS_LEGACY_SECTION = 'plotPresetBindings';

const MAX_HISTORY_ENTRIES_PER_CHAT = 50;

/**
 * Resolves the plot worldbook read config from profile sections.
 * Priority: `plotSettings.plotWorldbookConfig` (what the plot page writes)
 * with top-level fallbacks (`plotWorldbookConfig`, `worldbookConfig`, ...).
 * Carries `enabledEntriesByBook` and `excludeOutlineAndSummaryIndex`.
 * Exported so the host generation router can share one resolver.
 */
export function resolvePlotWorldbookReadConfig(
  sections: Readonly<Record<string, unknown>> | undefined,
): WorldbookReadConfig {
  const plotSettings = isPlainObject(sections?.[PLOT_SETTINGS_SECTION])
    ? (sections![PLOT_SETTINGS_SECTION] as Record<string, unknown>)
    : undefined;
  const raw = plotSettings?.['plotWorldbookConfig']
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
    excludeDatabaseGenerated: rec['excludeDatabaseGenerated'] !== false,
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
): { readonly full: WorldbookReadConfig; readonly noDb: WorldbookReadConfig } {
  const full = resolvePlotWorldbookReadConfig(sections);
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
      return Array.isArray(chat) ? (chat as unknown as readonly Record<string, unknown>[]) : null;
    } catch {
      return null;
    }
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

    const plotTextOf = (message: Record<string, unknown>): string => {
      const direct = readRecordString(message, 'qrf_plot');
      if (direct) return direct;
      const extra = message['extra'];
      if (isPlainObject(extra)) {
        return readRecordString(extra, 'qrf_plot') ?? '';
      }
      return '';
    };
    const presetNameOf = (message: Record<string, unknown>): string => {
      const direct = readRecordString(message, 'qrf_plot_preset');
      if (direct) return direct;
      const extra = message['extra'];
      if (isPlainObject(extra)) {
        return readRecordString(extra, 'qrf_plot_preset') ?? '';
      }
      return '';
    };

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

  /** Latest persisted plot text for `targetPresetName` from the settings store. */
  private readPlotHistoryFromSettings(targetPresetName: string, scopeKey: string): string {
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
      if (targetPresetName) {
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const entry = entries[i] as unknown;
          if (readEntryPreset(entry) === targetPresetName) {
            const text = readEntryText(entry);
            if (text) return text;
          }
        }
      }
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i] as unknown;
        if (!readEntryPreset(entry)) {
          const text = readEntryText(entry);
          if (text) return text;
        }
      }
      return '';
    } catch {
      return '';
    }
  }

  private readPlotHistoryFromMemory(targetPresetName: string, scopeKey: string): string {
    const tagged = this.plotHistoryByChat.get(this.historyMemoryKey(scopeKey, targetPresetName));
    if (tagged && tagged.length > 0) {
      return tagged[tagged.length - 1]?.text ?? '';
    }
    const untagged = this.plotHistoryByChat.get(this.historyMemoryKey(scopeKey, ''));
    if (untagged && untagged.length > 0) {
      return untagged[untagged.length - 1]?.text ?? '';
    }
    return '';
  }

  /**
   * Resolves the latest `$6` history for a preset (defaults to the active
   * preset). Sources, newest-first: host chat messages (`qrf_plot` tagged
   * per preset, legacy untagged fallback), the per-chat settings store,
   * then the in-memory cache. Survives WebView reloads via host/settings
   * persistence — never memory-only when a host or settings domain exists.
   */
  getLastPlotHistory(presetName?: string): string {
    const targetPresetName = presetName?.trim() || this.getActivePreset().name;
    const scopeKey = this.getHistoryScopeKey();
    return this.readPlotHistoryFromChat(targetPresetName)
      || this.readPlotHistoryFromSettings(targetPresetName, scopeKey)
      || this.readPlotHistoryFromMemory(targetPresetName, scopeKey);
  }

  /** Anchor-aware history read used before a run: excludes the current user floor. */
  private readPlotHistoryForRun(
    targetPresetName: string,
    userInput: string,
    scopeKey: string,
  ): string {
    const chat = this.safeGetChat();
    let upperBoundIndex: number | undefined;
    if (chat && chat.length > 0 && userInput) {
      for (let i = chat.length - 1; i >= 0; i -= 1) {
        const message = chat[i] as Record<string, unknown>;
        if (message['is_user'] === true && message['mes'] === userInput) {
          upperBoundIndex = i - 1;
          break;
        }
      }
    }
    return this.readPlotHistoryFromChat(targetPresetName, upperBoundIndex)
      || this.readPlotHistoryFromSettings(targetPresetName, scopeKey)
      || this.readPlotHistoryFromMemory(targetPresetName, scopeKey);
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
      };
      existing[scopeKey] = [...rawList.slice(-(MAX_HISTORY_ENTRIES_PER_CHAT - 1)), stored];
      profile.sections[PLOT_HISTORY_SETTINGS_SECTION] = existing;
    });
  }

  private async persistHistoryToChat(
    entry: StoredPlotHistoryEntry,
    options: { readonly userInput?: string; readonly messageIndex?: number },
  ): Promise<boolean> {
    const host = this.host;
    if (!host || this.disposed) return false;
    if (typeof host.setChatMessages !== 'function') return false;
    const chat = this.safeGetChat();
    if (!chat || chat.length === 0) return false;

    let targetIndex = -1;
    if (options.messageIndex !== undefined
      && Number.isInteger(options.messageIndex)
      && options.messageIndex >= 0
      && options.messageIndex < chat.length) {
      targetIndex = options.messageIndex;
    }
    if (targetIndex < 0 && options.userInput) {
      for (let i = chat.length - 1; i >= 0; i -= 1) {
        const message = chat[i] as Record<string, unknown>;
        if (message['is_user'] === true && message['mes'] === options.userInput) {
          targetIndex = i;
          break;
        }
      }
    }
    // Strategy 2 runs before the new user floor exists in `chat[]`: never
    // overwrite an earlier turn's unrelated user floor via `setChatMessages`
    // mid-send. Per-chat settings + memory already persist `$6` across reloads.
    if (targetIndex < 0) return false;

    const tasksRecord: Record<string, string> = entry.tasks ? { ...entry.tasks } : {};
    const nextMessages = chat.map((message, index) => {
      if (index !== targetIndex) return message;
      return {
        ...message,
        qrf_plot: entry.text,
        ...(entry.presetName ? { qrf_plot_preset: entry.presetName } : {}),
        ...(Object.keys(tasksRecord).length > 0 ? { qrf_plot_tasks: tasksRecord } : {}),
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
   * Persists one history entry across memory, the per-chat settings store,
   * and the host chat message (`qrf_plot` / `qrf_plot_preset` /
   * `qrf_plot_tasks`, legacy-compatible field names). Each channel is
   * best-effort: failures are logged, never thrown into the plot run.
   */
  private async persistPlotHistoryEntry(
    entry: StoredPlotHistoryEntry,
    options: {
      readonly scopeKey: string;
      readonly userInput?: string;
      readonly messageIndex?: number;
    },
  ): Promise<void> {
    const fullEntry: PlotHistoryEntry = { ...entry, presetName: entry.presetName ?? '' };
    this.pushHistoryToMemory(fullEntry, options.scopeKey);
    try {
      await this.persistHistoryToSettings(entry, options.scopeKey);
    } catch (error) {
      this.logger.warn('[plot] Failed to persist plot history to settings:',
        error instanceof Error ? error.message : String(error));
    }
    try {
      await this.persistHistoryToChat(entry, options);
    } catch (error) {
      this.logger.warn('[plot] Failed to persist plot history to chat:',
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
    // Memory is updated synchronously inside persist; settings/chat writes
    // continue fire-and-forget so this legacy sync signature stays intact.
    void this.persistPlotHistoryEntry(entry, { scopeKey, messageIndex }).catch((error: unknown) => {
      this.logger.warn('[plot] Failed to persist plot history:',
        error instanceof Error ? error.message : String(error));
    });
  }

  private readStoredSection(): StoredPlotPresetsSection {
    if (!this.settings) {
      return {
        activePresetId: this.memoryActivePresetId,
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
    if (storedBinding) {
      // Stored binding is authoritative; keep the optimistic overlay in sync.
      if (chatId) this.memoryChatBindings.set(chatId, storedBinding);
      activePresetId = storedBinding;
    } else if (chatId) {
      // Snapshot may lag a just-awaited chat-binding write; the overlay keeps
      // the read deterministic instead of bouncing back to the global default.
      const pendingBinding = this.memoryChatBindings.get(chatId);
      if (pendingBinding) {
        activePresetId = pendingBinding;
      }
    }

    return {
      activePresetId: activePresetId || BUILTIN_TIME_RECALL_PRESET_ID,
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
      // `$6`: persisted history for THIS preset, anchored before the current
      // user floor. A caller-supplied `previousPlotHistory` (host wiring)
      // still wins when present.
      const requestExtras = request as unknown as Record<string, unknown>;
      const callerPreviousHistory = typeof requestExtras['previousPlotHistory'] === 'string'
        ? (requestExtras['previousPlotHistory'] as string)
        : undefined;
      const previousPlotHistory = callerPreviousHistory !== undefined
        ? callerPreviousHistory
        : this.readPlotHistoryForRun(preset.name, request.userInput, historyScopeKey);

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

      const collectWorldbookForTask = this.worldbookDomain
        ? async (_task: unknown, matchText: string): Promise<{ worldbookText: string; worldbookTextNoDb: string }> => {
            const sections = this.settings?.getActiveProfile().sections;
            const { full, noDb } = resolvePlotWorldbookReadConfigs(sections);
            const collectedFull = await this.worldbookDomain!.collectWorldbookContext(full, matchText);
            // `$9` is a REAL second collection with database-generated
            // entries excluded — identical configs reuse the `$1` text.
            const noDbText = full.excludeDatabaseGenerated
              ? collectedFull.formattedText
              : (await this.worldbookDomain!.collectWorldbookContext(noDb, matchText)).formattedText;
            return {
              worldbookText: collectedFull.formattedText,
              worldbookTextNoDb: noDbText,
            };
          }
        : undefined;

      // When per-task collection is available it is authoritative ($1/$9 per
      // task match text); a single host-collected string is only forwarded
      // when no worldbook domain can collect per task.
      const callerWorldbookNoDb = typeof requestExtras['worldbookTextNoDb'] === 'string'
        ? (requestExtras['worldbookTextNoDb'] as string)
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
        previousPlotHistory,
        userPersona,
        characterDescription,
        catalog,
        rates: {
          rateMain: preset.rateMain ?? 1,
          ratePersonal: preset.ratePersonal ?? 1,
          rateErotic: preset.rateErotic ?? 1,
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

      const rawEffectiveTemplate = preset.injectTemplate ?? preset.finalSystemDirective;
      // Resolve legacy master directive variables ($5/$6/$7/$U/$C/sulv1..4/zhaohui)
      // while preserving `{{tag}}`, `$8`, and `{{userInput}}` for
      // `formatMergedPlotInjection` so `appendUnreferenced` tracks tag usage accurately.
      let effectiveTemplate = rawEffectiveTemplate;
      if (effectiveTemplate && /(?:\$[567UC]|sulv[1-4]|zhaohui)/.test(effectiveTemplate)) {
        const summaryText = formatSummaryIndexFromCatalog(catalog);
        const recentText = (effectiveRecentMessages ?? []).filter(Boolean).join('\n\n');
        const directiveVars: Readonly<Record<string, string>> = {
          $5: summaryText,
          $6: previousPlotHistory,
          $7: recentText,
          $U: userPersona,
          $C: characterDescription,
          sulv1: String(preset.rateMain ?? 1),
          sulv2: String(preset.ratePersonal ?? 1),
          sulv3: String(preset.rateErotic ?? 1),
          sulv4: String(preset.rateCuckold ?? 1),
          zhaohui: String(preset.recallCount ?? 20),
        };
        for (const [token, replacement] of Object.entries(directiveVars)) {
          if (!effectiveTemplate.includes(token)) continue;
          const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const pattern = token.startsWith('$')
            ? new RegExp(`${escaped}(?![0-9A-Za-z_])`, 'g')
            : new RegExp(`\\b${escaped}\\b`, 'g');
          effectiveTemplate = effectiveTemplate.replace(pattern, () => replacement);
        }
      }

      const finalInjectionText = formatMergedPlotInjection(
        stageResult.mergedTags,
        effectiveTemplate,
        {
          userInput: request.userInput,
          injectOnlyTags: stageResult.injectOnlyTags,
          appendUnreferenced: !preset.injectTemplate && Boolean(preset.finalSystemDirective),
          rawFallbackText: rawHistoryText,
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
          { scopeKey: historyScopeKey, userInput: request.userInput },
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
    this.abortActiveRun();
  }

}
