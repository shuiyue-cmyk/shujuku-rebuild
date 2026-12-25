/**
 * domain/recall/recall-domain.ts — Chronicle Recall Domain Service implementing
 * `IRecallDomain` with explicit dependency injection.
 *
 * Zero global mutable state, zero `any`, zero legacy imports.
 */

import { NOOP_LOGGER, SYSTEM_CLOCK, type Clock, type Logger } from '../../core/contracts';
import type { TableCatalog } from '../../core/table-model';
import type { IAiGateway, ISettingsDomain, ITableDomain } from '../contracts';
import type {
  ChronicleRecallSettings,
  IRecallDomain,
  IWorldbookDomain,
  PlotTaskLike,
  RecallEngineType,
  RecallPlotTaskOutcome,
  RecallRunResult,
  WorldbookReadConfig,
} from '../m4-contracts';
import type { DecisionApiClient } from './decision-api-client';
import {
  readChronicleRowsFromCatalog,
  runLocalChronicleRecallAsync,
} from './local-recall-engine';
import { runModelChronicleRecall } from './model-recall-engine';
import {
  buildDecisionRecallFinalMessage,
  buildRecallPlotTaskResponse,
  buildRecallTagBlock,
  canPlotTaskUseRecall,
} from './recall-plot-bridge';
import {
  createDefaultRecallSettings,
  isRecallReplacingPlotTasks,
  isStandaloneRecallActive,
  normalizeRecallSettings,
  resolveRecallDecisionEndpoint,
  shouldPauseVectorAutoRecall,
  type ExtendedChronicleRecallSettings,
} from './recall-settings';

export const RECALL_SETTINGS_SECTION_KEY = 'decisionRecallSettings';

export interface RecallDomainDeps {
  readonly settings?: ISettingsDomain;
  readonly tableDomain?: ITableDomain;
  readonly worldbookDomain?: IWorldbookDomain;
  readonly aiGateway?: IAiGateway;
  readonly decisionClient?: DecisionApiClient;
  readonly fetchFn?: typeof fetch;
  readonly candidatePoolProvider?: (userInput: string) => Promise<ReadonlySet<string> | undefined> | ReadonlySet<string> | undefined;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && error.name === 'AbortError';
}

function sliceRecentMessages(
  messages: readonly string[] | undefined,
  maxFloors: number,
): readonly string[] {
  if (!messages || messages.length === 0 || maxFloors <= 0) {
    return [];
  }
  if (messages.length <= maxFloors) {
    return messages;
  }
  return messages.slice(messages.length - maxFloors);
}

/**
 * Orchestrates local and decision-model chronicle recall as well as
 * plot recall-task delegation.
 */
export class RecallDomainService implements IRecallDomain {
  private readonly settingsDomain: ISettingsDomain | undefined;
  private readonly tableDomain: ITableDomain | undefined;
  private readonly worldbookDomain: IWorldbookDomain | undefined;
  private readonly aiGateway: IAiGateway | undefined;
  private readonly decisionClient: DecisionApiClient | undefined;
  private readonly fetchFn: typeof fetch | undefined;
  private readonly candidatePoolProvider: RecallDomainDeps['candidatePoolProvider'];
  private readonly clock: Clock;
  private readonly logger: Logger;
  private disposed = false;

  constructor(deps: RecallDomainDeps = {}) {
    this.settingsDomain = deps.settings;
    this.tableDomain = deps.tableDomain;
    this.worldbookDomain = deps.worldbookDomain;
    this.aiGateway = deps.aiGateway;
    this.decisionClient = deps.decisionClient;
    this.fetchFn = deps.fetchFn;
    this.candidatePoolProvider = deps.candidatePoolProvider;
    this.clock = deps.clock ?? SYSTEM_CLOCK;
    this.logger = deps.logger ?? NOOP_LOGGER;
  }

  getSettings(): ChronicleRecallSettings {
    if (!this.settingsDomain) {
      return createDefaultRecallSettings();
    }
    const profile = this.settingsDomain.getActiveProfile();
    const rawSection = profile?.sections?.[RECALL_SETTINGS_SECTION_KEY];
    return normalizeRecallSettings(rawSection);
  }

  isStandaloneActive(): boolean {
    return isStandaloneRecallActive(this.getSettings());
  }

  isReplacingPlotTasks(): boolean {
    return isRecallReplacingPlotTasks(this.getSettings());
  }

  shouldPauseVectorAutoRecall(): boolean {
    return shouldPauseVectorAutoRecall(this.getSettings());
  }

  canReplacePlotTask(task: PlotTaskLike | null | undefined): boolean {
    return canPlotTaskUseRecall(task);
  }

  async runRecall(options: {
    userInput: string;
    recentMessages?: readonly string[];
    catalog?: TableCatalog | null;
    settingsOverride?: Partial<ChronicleRecallSettings>;
    signal?: AbortSignal;
    dryRun?: boolean;
  }): Promise<RecallRunResult> {
    const startedAt = this.clock.now();
    const baseSettings = this.getSettings();
    const settings: ExtendedChronicleRecallSettings = options.settingsOverride
      ? normalizeRecallSettings({ ...baseSettings, ...options.settingsOverride })
      : normalizeRecallSettings(baseSettings);

    const engine: RecallEngineType = settings.engine;

    if (options.signal?.aborted) {
      return this.buildResult('aborted', engine, [], startedAt, settings, options.userInput);
    }

    if (this.disposed) {
      return this.buildResult('disabled', engine, [], startedAt, settings, options.userInput);
    }

    if (!settings.enabled && !options.dryRun) {
      return this.buildResult('disabled', engine, [], startedAt, settings, options.userInput);
    }

    const catalog =
      options.catalog !== undefined
        ? options.catalog
        : (this.tableDomain?.getCatalog() ?? null);

    const recentMessages = sliceRecentMessages(options.recentMessages, settings.contextAiFloors);

    try {
      if (engine === 'local') {
        const localResult = await runLocalChronicleRecallAsync({
          userInput: options.userInput,
          recentMessages,
          catalog,
          fixedCount: settings.localFixedCount,
          maxRecallCount: settings.maxRecallCount,
          signal: options.signal,
        });

        if (localResult.error && localResult.hits.length === 0) {
          return this.buildResult('error', engine, [], startedAt, settings, options.userInput, localResult.error);
        }
        if (localResult.hits.length === 0) {
          return this.buildResult('empty', engine, [], startedAt, settings, options.userInput);
        }
        return this.buildResult('ok', engine, localResult.hits, startedAt, settings, options.userInput, localResult.error);
      }

      // Decision-model recall engine
      const parsedRows = readChronicleRowsFromCatalog(catalog);
      if (parsedRows.error && parsedRows.rows.length === 0) {
        return this.buildResult('error', engine, [], startedAt, settings, options.userInput, parsedRows.error);
      }
      if (parsedRows.rows.length === 0) {
        return this.buildResult('empty', engine, [], startedAt, settings, options.userInput);
      }

      const resolvedEndpoint = resolveRecallDecisionEndpoint(settings);
      if (resolvedEndpoint === null && !this.aiGateway) {
        return this.buildResult(
          'error',
          engine,
          [],
          startedAt,
          settings,
          options.userInput,
          'AI 网关不可用，无法执行模型召回。',
        );
      }

      let worldbookText: string | undefined;
      if (this.worldbookDomain && settings.decisionRecallWorldbookConfig) {
        const wbCfg = settings.decisionRecallWorldbookConfig;
        const readConfig: WorldbookReadConfig = {
          sourceMode: wbCfg.source ?? 'character',
          manualBookNames: wbCfg.manualSelection ? [...wbCfg.manualSelection] : [],
          includeConstantEntries: true,
          includeKeywordEntries: true,
          excludeDatabaseGenerated: true,
          excludeOutlineAndSummaryIndex: true,
          ...(wbCfg.enabledEntries ? { enabledEntriesByBook: wbCfg.enabledEntries } : {}),
        };
        const matchText = [options.userInput, ...recentMessages].join('\n');
        const collected = await this.worldbookDomain.collectWorldbookContext(readConfig, matchText);
        if (collected.formattedText.trim()) {
          worldbookText = collected.formattedText;
        }
      }

      const candidateRowKeys = this.candidatePoolProvider
        ? await this.candidatePoolProvider(options.userInput)
        : undefined;

      const modelResult = await runModelChronicleRecall({
        userInput: options.userInput,
        recentMessages,
        rows: parsedRows.rows,
        settings,
        ...(worldbookText !== undefined ? { worldbookText } : {}),
        ...(candidateRowKeys !== undefined ? { candidateRowKeys } : {}),
        ...(this.aiGateway ? { aiGateway: this.aiGateway } : {}),
        ...(this.decisionClient ? { decisionClient: this.decisionClient } : {}),
        ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
        signal: options.signal,
      });

      if (modelResult.error && modelResult.hits.length === 0) {
        return this.buildResult('error', engine, [], startedAt, settings, options.userInput, modelResult.error);
      }
      if (modelResult.hits.length === 0) {
        return this.buildResult('empty', engine, [], startedAt, settings, options.userInput);
      }
      return this.buildResult('ok', engine, modelResult.hits, startedAt, settings, options.userInput, modelResult.error);
    } catch (error) {
      if (isAbortError(error, options.signal)) {
        this.logger.debug('[RecallDomain] Recall aborted');
        return this.buildResult('aborted', engine, [], startedAt, settings, options.userInput);
      }
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn('[RecallDomain] Recall failed:', message);
      return this.buildResult('error', engine, [], startedAt, settings, options.userInput, message);
    }
  }

  async runForPlotTask(
    task: PlotTaskLike,
    options: {
      userInput: string;
      recentMessages?: readonly string[];
      catalog?: TableCatalog | null;
      signal?: AbortSignal;
    },
  ): Promise<RecallPlotTaskOutcome> {
    const result = await this.runRecall({
      userInput: options.userInput,
      recentMessages: options.recentMessages,
      catalog: options.catalog,
      signal: options.signal,
    });

    if (result.status === 'aborted') {
      return { kind: 'aborted' };
    }

    const codes = result.status === 'ok' ? result.codes : [];
    const rawResponse = buildRecallPlotTaskResponse(task, codes);

    return {
      kind: 'done',
      rawResponse,
      result,
    };
  }

  dispose(): void {
    this.disposed = true;
  }

  private buildResult(
    status: RecallRunResult['status'],
    engine: RecallEngineType,
    selected: RecallRunResult['selected'],
    startedAt: number,
    settings: ExtendedChronicleRecallSettings,
    userInput: string,
    error?: string,
  ): RecallRunResult {
    const codes = selected.map(hit => hit.row.indexCode);
    const formattedBlock =
      settings.mode === 'standalone' && status === 'ok'
        ? buildDecisionRecallFinalMessage(settings.customDirective, userInput, codes)
        : buildRecallTagBlock(codes);
    const durationMs = Math.max(0, this.clock.now() - startedAt);
    return {
      status,
      engine,
      selected,
      codes,
      formattedBlock,
      durationMs,
      ...(error !== undefined ? { error } : {}),
    };
  }
}
