/**
 * domain/plot/plot-domain.ts — Plot Progression domain service implementing `IPlotDomain`.
 *
 * Coordinates preset CRUD (protecting built-ins), standalone recall pausing,
 * rate limiting, active-run abort handling, and multi-stage task execution.
 *
 * Zero global mutable state, zero side effects, zero legacy imports.
 */

import { EpochGuard } from '../../core/concurrency';
import {
  NOOP_LOGGER,
  SYSTEM_CLOCK,
  type Clock,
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
import { DEFAULT_PLOT_CONCURRENCY, executePlotStages } from './plot-task-scheduler';

export const PLOT_PRESETS_SETTINGS_SECTION = 'plotPresets';
export const PLOT_SETTINGS_SECTION = 'plotSettings';

interface StoredPlotPresetsSection {
  activePresetId?: string;
  presets?: PlotPresetConfig[];
}

export interface PlotDomainOptions {
  readonly aiGateway: IAiGateway;
  readonly settings?: ISettingsDomain;
  readonly recallDomain?: IRecallDomain;
  readonly worldbookDomain?: IWorldbookDomain;
  readonly tableDomain?: ITableDomain;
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
    tasks: preset.tasks.map(task => ({ ...task })),
  };
}

export class PlotDomainService implements IPlotDomain {
  private readonly aiGateway: IAiGateway;
  private readonly settings?: ISettingsDomain;
  private readonly recallDomain?: IRecallDomain;
  private readonly worldbookDomain?: IWorldbookDomain;
  private readonly tableDomain?: ITableDomain;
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
  private activeAbortController: AbortController | null = null;
  private disposed = false;

  constructor(options: PlotDomainOptions) {
    this.aiGateway = options.aiGateway;
    this.settings = options.settings;
    this.recallDomain = options.recallDomain;
    this.worldbookDomain = options.worldbookDomain;
    this.tableDomain = options.tableDomain;
    this.getChatId = options.getChatId;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.ownsEpochGuard = !options.epochGuard;
    this.epochGuard = options.epochGuard ?? new EpochGuard();
    this.rateGuard = new PlotRateGuard({ clock: this.clock });
    this.concurrency = options.concurrency ?? DEFAULT_PLOT_CONCURRENCY;
    this.builtinIds = new Set(createBuiltinPlotPresets().map(preset => preset.id));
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
      if (typeof rawPresetsSection.activePresetId === 'string' && rawPresetsSection.activePresetId.trim()) {
        activePresetId = rawPresetsSection.activePresetId.trim();
      }
      if (Array.isArray(rawPresetsSection.presets)) {
        for (const item of rawPresetsSection.presets) {
          addPreset(item);
        }
      }
    }

    if (isPlainObject(rawPlotSettings)) {
      if (Array.isArray(rawPlotSettings.promptPresets)) {
        for (const item of rawPlotSettings.promptPresets) {
          addPreset(item);
        }
      }
      if (
        !activePresetId
        && typeof rawPlotSettings.lastUsedPresetName === 'string'
        && rawPlotSettings.lastUsedPresetName.trim()
      ) {
        activePresetId = rawPlotSettings.lastUsedPresetName.trim();
      }
      if (
        !activePresetId
        && Array.isArray(rawPlotSettings.plotTasks)
        && rawPlotSettings.plotTasks.length > 0
      ) {
        const inlinePreset = normalizePlotPreset(
          { id: 'plot_settings_active', name: '当前剧情配置', plotTasks: rawPlotSettings.plotTasks },
          'plot_settings_active',
        );
        if (inlinePreset) {
          presetsById.set(inlinePreset.id, this.stripBuiltinFlag(inlinePreset));
          activePresetId = inlinePreset.id;
        }
      }
    }

    const chatId = this.getChatId?.()?.trim() ?? '';
    if (chatId && isPlainObject(rawBindings)) {
      const bound = rawBindings[chatId];
      if (typeof bound === 'string' && bound.trim()) {
        activePresetId = bound.trim();
      } else if (isPlainObject(bound) && typeof bound.presetName === 'string' && bound.presetName.trim()) {
        activePresetId = bound.presetName.trim();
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
    return {
      ...rest,
      tasks: rest.tasks.map(task => ({ ...task })),
    };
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

  async setActivePreset(presetId: string): Promise<boolean> {
    if (this.disposed) return false;
    const trimmed = presetId.trim();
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
      const current = this.readStoredSection();
      profile.sections[PLOT_PRESETS_SETTINGS_SECTION] = {
        activePresetId: matched.id,
        presets: current.presets ?? [],
      };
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
      const idx = this.memoryPresets.findIndex(item => item.id === sanitized.id);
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
    const idx = nextPresets.findIndex(item => item.id === sanitized.id);
    if (idx >= 0) {
      nextPresets[idx] = sanitized;
    } else {
      nextPresets.push(sanitized);
    }

    const writeResult = await this.settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      profile.sections[PLOT_PRESETS_SETTINGS_SECTION] = {
        activePresetId: current.activePresetId ?? BUILTIN_TIME_RECALL_PRESET_ID,
        presets: nextPresets,
      };
    });

    return writeResult.ok;
  }

  async deletePreset(presetId: string): Promise<boolean> {
    if (this.disposed) return false;
    const trimmed = presetId.trim();
    if (!trimmed) return false;

    if (this.builtinIds.has(trimmed)) {
      this.logger.warn(`[plot] Refused to delete built-in preset "${trimmed}"`);
      return false;
    }

    if (!this.settings) {
      const idx = this.memoryPresets.findIndex(item => item.id === trimmed);
      if (idx < 0) return false;
      this.memoryPresets.splice(idx, 1);
      if (this.memoryActivePresetId === trimmed) {
        this.memoryActivePresetId = BUILTIN_TIME_RECALL_PRESET_ID;
      }
      return true;
    }

    const current = this.readStoredSection();
    const existing = current.presets ?? [];
    const nextPresets = existing.filter(item => item.id !== trimmed);
    if (nextPresets.length === existing.length) {
      return false;
    }

    const nextActiveId = current.activePresetId === trimmed
      ? BUILTIN_TIME_RECALL_PRESET_ID
      : (current.activePresetId ?? BUILTIN_TIME_RECALL_PRESET_ID);

    const activeCode = this.settings.getActiveIsolationCode();
    const writeResult = await this.settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      profile.sections[PLOT_PRESETS_SETTINGS_SECTION] = {
        activePresetId: nextActiveId,
        presets: nextPresets,
      };
    });

    return writeResult.ok;
  }

  private resolvePresetForRun(request: PlotRunRequest): PlotPresetConfig {
    if (request.presetOverride) {
      return normalizePlotPreset(request.presetOverride, request.presetOverride.id) ?? request.presetOverride;
    }
    if (request.presetId) {
      const match = this.listPresets().find(preset => preset.id === request.presetId);
      if (match) return match;
    }
    return this.getActivePreset();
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

    // 2. Enforce rate limit unless bypassed.
    if (!request.bypassRateLimit) {
      const rateLimitMs = preset.rateLimitMs ?? 0;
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

    // 3. Create per-run AbortController linked to caller signal.
    if (this.activeAbortController) {
      this.activeAbortController.abort();
    }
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
      let worldbookText = request.worldbookText;
      if (worldbookText === undefined && this.worldbookDomain) {
        const readConfig = this.buildWorldbookReadConfig();
        const matchText = [request.userInput, ...(request.recentMessages ?? [])].join('\n');
        const collected = await this.worldbookDomain.collectWorldbookContext(readConfig, matchText);
        worldbookText = collected.formattedText;
      }

      const catalog = request.catalog !== undefined
        ? request.catalog
        : (this.tableDomain?.getCatalog() ?? null);

      const stageResult = await executePlotStages({
        tasks: preset.tasks,
        aiGateway: this.aiGateway,
        ...(this.recallDomain ? { recallDomain: this.recallDomain } : {}),
        userInput: request.userInput,
        ...(request.recentMessages !== undefined ? { recentMessages: request.recentMessages } : {}),
        ...(worldbookText !== undefined ? { worldbookText } : {}),
        catalog,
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

      const allErrored = stageResult.taskResults.every(result => result.status === 'error');
      if (allErrored) {
        const firstError = stageResult.taskResults.find(result => result.error)?.error;
        return {
          status: 'error',
          presetName: preset.name,
          taskResults: stageResult.taskResults,
          mergedTags: stageResult.mergedTags,
          finalInjectionText: '',
          durationMs: duration(),
          ...(firstError ? { error: firstError } : {}),
        };
      }

      const finalInjectionText = formatMergedPlotInjection(
        stageResult.mergedTags,
        preset.injectTemplate,
      );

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
    const raw = sections?.['plotWorldbookConfig']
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
    return {
      sourceMode,
      manualBookNames,
      includeConstantEntries: rec['includeConstantEntries'] !== false,
      includeKeywordEntries: rec['includeKeywordEntries'] !== false,
      excludeDatabaseGenerated: rec['excludeDatabaseGenerated'] !== false,
    };
  }
}
