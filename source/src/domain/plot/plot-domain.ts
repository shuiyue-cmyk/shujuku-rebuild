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
  createBuiltinPlotPresets,
  createBuiltinTimeRecallPreset,
  normalizePlotPreset,
} from './plot-presets';
import { PlotRateGuard } from './plot-rate-guard';
import { formatMergedPlotInjection } from './plot-tag-utils';
import {
  DEFAULT_PLOT_CONCURRENCY,
  executePlotStages,
  type PlotApiPresetResolutionInputs,
} from './plot-task-scheduler';

export const PLOT_PRESETS_SETTINGS_SECTION = 'plotPresets';
export const PLOT_SETTINGS_SECTION = 'plotSettings';

interface StoredPlotPresetsSection {
  activePresetId?: string;
  presets?: PlotPresetConfig[];
}

interface PlotHistoryEntry {
  readonly text: string;
  readonly messageIndex?: number;
  readonly timestamp: number;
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
  return {
    ...preset,
    tasks: preset.tasks.map(task => ({
      ...task,
      ...(task.promptGroup ? { promptGroup: task.promptGroup.map(seg => ({ ...seg })) } : {}),
      ...(task.agentControl ? { agentControl: { ...task.agentControl } } : {}),
    })),
    ...(preset.replaceRules ? { replaceRules: preset.replaceRules.slice() } : {}),
  };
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
  private readonly plotHistoryByChat = new Map<string, PlotHistoryEntry[]>();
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

  getLastPlotHistory(): string {
    const scopeKey = this.getHistoryScopeKey();
    const list = this.plotHistoryByChat.get(scopeKey);
    if (!list || list.length === 0) return '';
    return list[list.length - 1]?.text ?? '';
  }

  savePlotToHistory(text: string, messageIndex?: number): void {
    const cleaned = String(text ?? '').trim();
    if (!cleaned) return;
    const scopeKey = this.getHistoryScopeKey();
    let list = this.plotHistoryByChat.get(scopeKey);
    if (!list) {
      list = [];
      this.plotHistoryByChat.set(scopeKey, list);
    }
    list.push({
      text: cleaned,
      ...(messageIndex !== undefined ? { messageIndex } : {}),
      timestamp: this.clock.now(),
    });
    if (list.length > 50) {
      list.splice(0, list.length - 50);
    }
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
    if (chatId && isPlainObject(rawBindings)) {
      const bound = rawBindings[chatId];
      if (typeof bound === 'string' && bound.trim()) {
        activePresetId = bound.trim();
      } else if (isPlainObject(bound) && typeof bound['presetName'] === 'string' && bound['presetName'].trim()) {
        activePresetId = bound['presetName'].trim();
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

  private syncBothSections(
    draftProfileSections: Record<string, unknown>,
    activePresetId: string,
    presets: readonly PlotPresetConfig[],
    activePresetName?: string,
  ): void {
    const clonedList = presets.map(clonePreset);
    draftProfileSections[PLOT_PRESETS_SETTINGS_SECTION] = {
      activePresetId,
      presets: clonedList,
    };

    const existingPlotSettings = isPlainObject(draftProfileSections[PLOT_SETTINGS_SECTION])
      ? { ...(draftProfileSections[PLOT_SETTINGS_SECTION] as Record<string, unknown>) }
      : {};
    existingPlotSettings['promptPresets'] = clonedList.map(clonePreset);
    if (activePresetName !== undefined) {
      existingPlotSettings['lastUsedPresetName'] = activePresetName;
    }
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
    const current = this.readStoredSection();
    const writeResult = await this.settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      this.syncBothSections(profile.sections, matched.id, current.presets ?? [], matched.name);
    });

    return writeResult.ok;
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
    const current = this.readStoredSection();
    const nextPresets = [...(current.presets ?? [])];
    const idx = nextPresets.findIndex(item => item.id === sanitized.id || item.name === sanitized.name);
    if (idx >= 0) {
      nextPresets[idx] = sanitized;
    } else {
      nextPresets.push(sanitized);
    }

    const writeResult = await this.settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      this.syncBothSections(
        profile.sections,
        current.activePresetId ?? BUILTIN_TIME_RECALL_PRESET_ID,
        nextPresets,
      );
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
    const nextPresets = existing.filter(item => item.id !== removed.id);

    const nextActiveId =
      current.activePresetId === removed.id || current.activePresetId === removed.name
        ? BUILTIN_TIME_RECALL_PRESET_ID
        : (current.activePresetId ?? BUILTIN_TIME_RECALL_PRESET_ID);

    const activeCode = this.settings.getActiveIsolationCode();
    const writeResult = await this.settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      this.syncBothSections(profile.sections, nextActiveId, nextPresets);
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
      const previousPlotHistory = this.getLastPlotHistory();

      const chatMessages = this.host?.getChat();
      const aiFloorCount = Array.isArray(chatMessages)
        ? chatMessages.filter(m => !m.is_user && !m.is_system).length
        : undefined;

      const collectWorldbookForTask = this.worldbookDomain
        ? async (_task: unknown, matchText: string): Promise<{ worldbookText: string; worldbookTextNoDb: string }> => {
            const readConfig = this.buildWorldbookReadConfig();
            const collected = await this.worldbookDomain!.collectWorldbookContext(readConfig, matchText);
            return {
              worldbookText: collected.formattedText,
              worldbookTextNoDb: collected.formattedText,
            };
          }
        : undefined;

      const stageResult = await executePlotStages({
        tasks: preset.tasks,
        aiGateway: this.aiGateway,
        ...(this.recallDomain ? { recallDomain: this.recallDomain } : {}),
        userInput: request.userInput,
        ...(request.recentMessages !== undefined ? { recentMessages: request.recentMessages } : {}),
        ...(request.worldbookText !== undefined ? { worldbookText: request.worldbookText } : {}),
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

      const effectiveTemplate = preset.injectTemplate ?? preset.finalSystemDirective;
      const finalInjectionText = formatMergedPlotInjection(
        stageResult.mergedTags,
        effectiveTemplate,
        {
          userInput: request.userInput,
          injectOnlyTags: stageResult.injectOnlyTags,
          appendUnreferenced: !preset.injectTemplate && Boolean(preset.finalSystemDirective),
        },
      );

      if (finalInjectionText.trim()) {
        this.savePlotToHistory(finalInjectionText);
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

  private buildWorldbookReadConfig(): WorldbookReadConfig {
    const sections = this.settings?.getActiveProfile().sections;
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
    const sourceMode: WorldbookReadConfig['sourceMode'] =
      sourceRaw === 'manual' ? 'manual' : (sourceRaw === 'chat' ? 'chat' : 'character');
    const manualBookNames = Array.isArray(rec['manualSelection'])
      ? rec['manualSelection'].filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];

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

    return {
      sourceMode,
      manualBookNames,
      includeConstantEntries: rec['includeConstantEntries'] !== false,
      includeKeywordEntries: rec['includeKeywordEntries'] !== false,
      excludeDatabaseGenerated: rec['excludeDatabaseGenerated'] !== false,
      excludeOutlineAndSummaryIndex: true,
      ...(enabledEntriesByBook ? { enabledEntriesByBook } : {}),
    };
  }
}
