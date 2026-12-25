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

    const rawSection = this.settings.getActiveProfile().sections[PLOT_PRESETS_SETTINGS_SECTION];
    if (!isPlainObject(rawSection)) {
      return { activePresetId: BUILTIN_TIME_RECALL_PRESET_ID, presets: [] };
    }

    const activePresetId = typeof rawSection.activePresetId === 'string' && rawSection.activePresetId.trim()
      ? rawSection.activePresetId.trim()
      : BUILTIN_TIME_RECALL_PRESET_ID;

    const presets: PlotPresetConfig[] = [];
    if (Array.isArray(rawSection.presets)) {
      for (const item of rawSection.presets) {
        const normalized = normalizePlotPreset(item);
        if (!normalized || this.builtinIds.has(normalized.id)) continue;
        presets.push(this.stripBuiltinFlag(normalized));
      }
    }

    return { activePresetId, presets };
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
    const found = all.find(preset => preset.id === targetId);
    return found ?? createBuiltinTimeRecallPreset();
  }

  async setActivePreset(presetId: string): Promise<boolean> {
    if (this.disposed) return false;
    const trimmed = presetId.trim();
    if (!trimmed) return false;

    const exists = this.listPresets().some(preset => preset.id === trimmed);
    if (!exists) return false;

    if (!this.settings) {
      this.memoryActivePresetId = trimmed;
      return true;
    }

    const activeCode = this.settings.getActiveIsolationCode();
    const writeResult = await this.settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      const current = this.readStoredSection();
      profile.sections[PLOT_PRESETS_SETTINGS_SECTION] = {
        activePresetId: trimmed,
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
      // Touch optional worldbookDomain reference cleanly without side effects
      void this.worldbookDomain;

      const catalog = request.catalog !== undefined
        ? request.catalog
        : (this.tableDomain?.getCatalog() ?? null);

      const stageResult = await executePlotStages({
        tasks: preset.tasks,
        aiGateway: this.aiGateway,
        ...(this.recallDomain ? { recallDomain: this.recallDomain } : {}),
        userInput: request.userInput,
        ...(request.recentMessages !== undefined ? { recentMessages: request.recentMessages } : {}),
        ...(request.worldbookText !== undefined ? { worldbookText: request.worldbookText } : {}),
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
}
