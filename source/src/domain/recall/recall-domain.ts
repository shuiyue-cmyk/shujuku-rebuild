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
  RecallHit,
  RecallPlotTaskOutcome,
  RecallRunResult,
  WorldbookReadConfig,
} from '../m4-contracts';
import type { DecisionApiClient } from './decision-api-client';
import {
  cleanFloorTextForRecall,
  collectRecentAiFloors,
  readChronicleRowsFromCatalog,
  runLocalChronicleRecallAsync,
  type CleanFloorTextForRecallOptions,
} from './local-recall-engine';
import {
  runModelChronicleRecall,
  type RecallCandidateSource,
  type RecallProgressCallback,
  type RecallProgressEvent,
} from './model-recall-engine';
import {
  buildDecisionRecallFinalMessage,
  buildRecallPlotTaskResponse,
  buildRecallTagBlock,
  canPlotTaskUseRecall,
} from './recall-plot-bridge';
import {
  createDefaultRecallSettings,
  extractCharacterRecallWorldbookConfig,
  isRecallReplacingPlotTasks,
  isStandaloneRecallActive,
  normalizeRecallSettings,
  shouldPauseVectorAutoRecall,
  type ExtendedChronicleRecallSettings,
  type RecallWorldbookConfigRaw,
} from './recall-settings';

export const RECALL_SETTINGS_SECTION_KEY = 'decisionRecallSettings';

export type RecallWorldbookConfigProvider = () =>
  | RecallWorldbookConfigRaw
  | undefined
  | null
  | Promise<RecallWorldbookConfigRaw | undefined | null>;

export interface RecallDomainDeps {
  readonly settings?: ISettingsDomain;
  readonly tableDomain?: ITableDomain;
  readonly worldbookDomain?: IWorldbookDomain;
  readonly aiGateway?: IAiGateway;
  readonly decisionClient?: DecisionApiClient;
  readonly fetchFn?: typeof fetch;
  /**
   * Crossfire/vector candidate-pool narrowing. Returning `undefined`/empty
   * (or throwing) falls back to scoring all chronicle rows — never an error.
   * See `createCrossfireCandidatePoolProvider`.
   */
  readonly candidatePoolProvider?: (
    userInput: string,
    signal?: AbortSignal,
  ) => Promise<ReadonlySet<string> | undefined> | ReadonlySet<string> | undefined;
  /**
   * Character-scoped decision-recall worldbook config (the entries the user
   * saved per character card). Preferred source for attached worldbook text;
   * typically wired to the ui-bridge's current-character config reader.
   */
  readonly characterWorldbookConfigProvider?: RecallWorldbookConfigProvider;
  /** Alias for `characterWorldbookConfigProvider`. */
  readonly decisionRecallWorldbookConfigProvider?: RecallWorldbookConfigProvider;
  /**
   * Resolves the current character key used to look up
   * `sections.characterSettings[key].decisionRecallWorldbookConfig`
   * (legacy `char:` keys and bare avatar keys are both honoured).
   */
  readonly resolveCharacterKey?: () => string | null | undefined;
  /** Alias for `resolveCharacterKey`. */
  readonly characterKeyProvider?: () => string | null | undefined;
  /**
   * Active time-recall / plot preset `contextExcludeRules` (raw shape:
   * JSON string, rule array, or legacy tags). When provided, its rules are
   * merged with the built-in noise rules when cleaning recent AI floors.
   * Per-call options and saved recall settings still win over this provider.
   */
  readonly contextExcludeRulesProvider?: () => unknown | Promise<unknown>;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

/** Why a recall run was gracefully skipped (host sends the message as-is). */
export type RecallSkipReason = 'table_unavailable' | 'no_rows' | 'not_ready';

export type RecallRunStatusEx = RecallRunResult['status'] | 'skipped';

/**
 * Rich run detail returned alongside the legacy `RecallRunResult` shape.
 * `skipped: true` (with `skipReason`) marks the graceful no-table/no-rows
 * path: the message must be sent unchanged.
 */
export interface RecallRunDetail {
  readonly candidateSource: RecallCandidateSource;
  readonly candidateCount: number;
  readonly scored: readonly RecallHit[];
  readonly unscored: readonly RecallHit[];
  readonly fixed: readonly RecallHit[];
  readonly batchCount: number;
  readonly failedBatchCount: number;
  readonly failedRunCount: number;
  readonly worldbookChars: number;
  readonly missingKey: boolean;
  readonly missingField?: string;
  readonly providerLabel?: string;
  readonly errors: readonly string[];
  readonly unscoredCount: number;
  /** True when the whole-run deadline stopped unfinished batches. */
  readonly timedOut?: boolean;
  readonly warning?: string;
  readonly skipped?: boolean;
  readonly skipReason?: RecallSkipReason;
}

/** `runRecall` result: legacy fields plus the full detail (status stays in the legacy union; skipped runs report `'empty'` + `skipped: true`). */
export type ExtendedRecallRunResult = RecallRunResult & RecallRunDetail;

/** `runRecallDetailed` result: same detail, with the literal `'skipped'` status for graceful no-table runs. */
export interface RecallDetailedRunResult extends Omit<RecallRunResult, 'status'>, RecallRunDetail {
  readonly status: RecallRunStatusEx;
}

/** One recent context floor with explicit authorship (AI floors only are used for scoring). */
export interface RecallContextFloor {
  readonly text: string;
  readonly isAi?: boolean;
  readonly isUser?: boolean;
  readonly isSystem?: boolean;
  readonly role?: string;
}

export interface RunRecallOptions {
  readonly userInput: string;
  /** Legacy pre-filtered AI floor texts (kept for backward compatibility). */
  readonly recentMessages?: readonly string[];
  /** AI floors only — preferred over `recentMessages` when both are given. */
  readonly recentAiMessages?: readonly string[];
  /** Structured floors; only `isAi` floors (not user/system/tool) are used. */
  readonly recentMessageFloors?: readonly RecallContextFloor[];
  /**
   * Raw host chat records (`{mes,is_user,is_system,role}`); the last
   * `contextAiFloors` AI replies are collected and cleaned from it.
   */
  readonly chat?: readonly unknown[];
  readonly catalog?: TableCatalog | null;
  readonly settingsOverride?: Partial<ExtendedChronicleRecallSettings>;
  readonly signal?: AbortSignal;
  readonly dryRun?: boolean;
  readonly onProgress?: RecallProgressCallback;
  /** Per-call decision-recall worldbook config (highest precedence). */
  readonly decisionRecallWorldbookConfig?: RecallWorldbookConfigRaw;
  /** Alias for `decisionRecallWorldbookConfig`. */
  readonly characterWorldbookConfig?: RecallWorldbookConfigRaw;
  /** Alias for `decisionRecallWorldbookConfig`. */
  readonly worldbookConfig?: RecallWorldbookConfigRaw;
  readonly characterKey?: string;
  /** Direct candidate-pool narrowing (e.g. crossfire index codes). */
  readonly candidateRowKeys?: ReadonlySet<string>;
  readonly candidateSource?: 'crossfire_index' | 'all';
  /** Whole-run deadline override for model recall (default 90s × judgeRuns). */
  readonly totalTimeoutMs?: number;
  /** Active plot/time-recall preset `contextExcludeRules` for this run (merged with built-in noise rules). */
  readonly contextExcludeRules?: unknown;
  readonly contextExcludeTags?: string;
}

export type { RecallProgressCallback, RecallProgressEvent };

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
 * Resolves the `contextAiFloors` context: the last N **AI replies** only.
 * Raw host chat (`chat`) and structured floors are filtered to AI floors
 * (user/system/tool floors never consume a slot); `recentAiMessages` is the
 * pre-filtered fast path; legacy `recentMessages` is treated as pre-filtered
 * AI texts for backward compatibility.
 */
export function resolveRecallAiFloors(
  options: Pick<RunRecallOptions, 'chat' | 'recentMessageFloors' | 'recentAiMessages' | 'recentMessages'>,
  maxFloors: number,
  cleanOptions?: CleanFloorTextForRecallOptions,
): readonly string[] {
  if (maxFloors <= 0) return [];
  if (options.chat !== undefined) {
    return collectRecentAiFloors(options.chat, maxFloors, cleanOptions);
  }
  if (options.recentMessageFloors !== undefined) {
    const aiTexts = options.recentMessageFloors
      .filter(floor => floor.isAi === true && floor.isUser !== true && floor.isSystem !== true && floor.role !== 'tool')
      .map(floor => floor.text);
    return sliceRecentMessages(aiTexts, maxFloors);
  }
  if (options.recentAiMessages !== undefined) {
    return sliceRecentMessages(options.recentAiMessages, maxFloors);
  }
  return sliceRecentMessages(options.recentMessages, maxFloors);
}

function nonEmptyEnabledEntries(
  enabledEntries: RecallWorldbookConfigRaw['enabledEntries'],
): Record<string, readonly (number | string)[]> | undefined {
  if (!enabledEntries) return undefined;
  const out: Record<string, readonly (number | string)[]> = {};
  for (const [bookName, uids] of Object.entries(enabledEntries)) {
    if (Array.isArray(uids) && uids.length > 0) out[bookName] = uids;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Maps a saved decision-recall worldbook config onto the shared
 * `WorldbookReadConfig` contract (legacy semantics, as far as the contract
 * expresses them):
 * - `'active'` （正文接收）: character-bound books plus manual extras, ALL
 *   constant/keyword entries — checked entries must never whitelist-filter
 *   the blue-light entries away, so `enabledEntriesByBook` is omitted.
 * - `'character'`: character-bound books; only a non-empty checked list
 *   filters entries (empty list = select all, legacy rule).
 * - `'manual'`: only the manually selected books, same checked-list rule.
 */
export function buildRecallWorldbookReadConfig(
  config: RecallWorldbookConfigRaw,
): WorldbookReadConfig {
  const manualBookNames = config.manualSelection ? [...config.manualSelection] : [];
  const enabledEntriesByBook = nonEmptyEnabledEntries(config.enabledEntries);
  const base = {
    includeConstantEntries: true,
    includeKeywordEntries: true,
    excludeDatabaseGenerated: true,
    excludeOutlineAndSummaryIndex: true,
  } as const;
  switch (config.source) {
    case 'manual':
      return {
        ...base,
        sourceMode: 'manual',
        manualBookNames,
        ...(enabledEntriesByBook ? { enabledEntriesByBook } : {}),
      };
    case 'character':
      return {
        ...base,
        sourceMode: 'character',
        manualBookNames: [],
        ...(enabledEntriesByBook ? { enabledEntriesByBook } : {}),
      };
    case 'chat':
      return {
        ...base,
        sourceMode: 'chat',
        manualBookNames,
        ...(enabledEntriesByBook ? { enabledEntriesByBook } : {}),
      };
    case 'active':
    default:
      return {
        ...base,
        sourceMode: 'chat',
        manualBookNames,
      };
  }
}

export interface RecallWarningDetail {
  readonly missingKey?: boolean;
  readonly missingField?: string;
  readonly providerLabel?: string;
  readonly batchCount?: number;
  readonly failedBatchCount?: number;
  readonly failedRunCount?: number;
  readonly judgeRuns?: number;
  readonly unscoredCount?: number;
  readonly fixedCount?: number;
  readonly timedOut?: boolean;
}

/** Legacy warning texts for degraded model recall (missing key / failed batches / missing answers). */
export function describeDecisionRecallWarning(detail: RecallWarningDetail): string {
  const fixedCount = detail.fixedCount ?? 0;
  if (detail.missingKey) {
    return `决策召回还没填 ${detail.providerLabel ?? '决策接口'} ${detail.missingField || 'Key'}，本次只带上最新 ${fixedCount} 条纪要。`;
  }
  if (detail.timedOut) {
    return `决策召回总时长超过时限，未打完分的组已跳过，本次只带上已打分结果与最新 ${fixedCount} 条纪要。`;
  }
  const batchCount = detail.batchCount ?? 0;
  if (batchCount > 0 && (detail.failedBatchCount ?? 0) >= batchCount) {
    return `决策召回全部 ${batchCount} 组打分都失败了，本次只带上最新 ${fixedCount} 条纪要。`;
  }
  if ((detail.failedBatchCount ?? 0) > 0) {
    return `决策召回有 ${detail.failedBatchCount}/${batchCount} 组打分失败，已跳过这些组，从其余纪要里选取。`;
  }
  if ((detail.failedRunCount ?? 0) > 0) {
    const judgeRuns = Math.max(1, detail.judgeRuns ?? 1);
    return `决策召回有 ${detail.failedRunCount}/${batchCount * judgeRuns} 次判定失败，已按成功的几次取平均。`;
  }
  if ((detail.unscoredCount ?? 0) > 0) {
    return `决策模型漏答了 ${detail.unscoredCount} 条纪要，这些纪要本次没参与挑选。`;
  }
  return '';
}

function emptyRecallDetail(overrides: Partial<RecallRunDetail> = {}): RecallRunDetail {
  return {
    candidateSource: 'none',
    candidateCount: 0,
    scored: [],
    unscored: [],
    fixed: [],
    batchCount: 0,
    failedBatchCount: 0,
    failedRunCount: 0,
    worldbookChars: 0,
    missingKey: false,
    errors: [],
    unscoredCount: 0,
    ...overrides,
  };
}

function emitDomainProgress(
  callback: RecallProgressCallback | undefined,
  event: RecallProgressEvent,
): void {
  if (!callback) return;
  try {
    callback(event);
  } catch {
    // Progress observers must never break recall.
  }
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
  private readonly characterWorldbookConfigProvider: RecallWorldbookConfigProvider | undefined;
  private readonly resolveCharacterKey: (() => string | null | undefined) | undefined;
  private readonly contextExcludeRulesProvider: RecallDomainDeps['contextExcludeRulesProvider'];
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
    this.characterWorldbookConfigProvider =
      deps.characterWorldbookConfigProvider ?? deps.decisionRecallWorldbookConfigProvider;
    this.resolveCharacterKey = deps.resolveCharacterKey ?? deps.characterKeyProvider;
    this.contextExcludeRulesProvider = deps.contextExcludeRulesProvider;
    this.clock = deps.clock ?? SYSTEM_CLOCK;
    this.logger = deps.logger ?? NOOP_LOGGER;
  }

  /**
   * Normalized settings with the character-scoped
   * `decisionRecallWorldbookConfig` merged in when one is saved for the
   * current character (per-call/provider configs still win in `runRecall`).
   */
  getSettings(): ExtendedChronicleRecallSettings {
    if (!this.settingsDomain) {
      return normalizeRecallSettings(createDefaultRecallSettings());
    }
    const profile = this.settingsDomain.getActiveProfile();
    const rawSection = profile?.sections?.[RECALL_SETTINGS_SECTION_KEY];
    const normalized = normalizeRecallSettings(rawSection);
    const characterConfig = this.readCharacterWorldbookConfigFromProfile(profile?.sections);
    if (characterConfig) {
      return { ...normalized, decisionRecallWorldbookConfig: characterConfig };
    }
    return normalized;
  }

  private readCharacterWorldbookConfigFromProfile(
    sections: Record<string, unknown> | undefined,
  ): RecallWorldbookConfigRaw | undefined {
    if (!sections) return undefined;
    let characterKey: string | null | undefined;
    try {
      characterKey = this.resolveCharacterKey?.();
    } catch {
      characterKey = undefined;
    }
    return extractCharacterRecallWorldbookConfig(sections, characterKey);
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

  /**
   * Runs recall and returns the extended result (legacy `RecallRunResult`
   * fields plus scoring detail/warning). Graceful no-table/no-rows runs
   * report `status: 'empty'` with `skipped: true` — use
   * `runRecallDetailed()` for the literal `'skipped'` status.
   */
  async runRecall(options: RunRecallOptions): Promise<ExtendedRecallRunResult> {
    const detailed = await this.executeRecall(options);
    const { status, ...rest } = detailed;
    return { ...rest, status: status === 'skipped' ? 'empty' : status };
  }

  /** Same as `runRecall`, but graceful no-table/no-rows runs carry `status: 'skipped'`. */
  async runRecallDetailed(options: RunRecallOptions): Promise<RecallDetailedRunResult> {
    return this.executeRecall(options);
  }

  private async executeRecall(options: RunRecallOptions): Promise<RecallDetailedRunResult> {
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

    // `contextAiFloors` counts AI replies only (see resolveRecallAiFloors).
    const recentMessages = resolveRecallAiFloors(options, settings.contextAiFloors);
    emitDomainProgress(options.onProgress, { phase: 'start', message: `engine=${engine}` });

    try {
      // Active preset exclude rules (per-call > settings > provider), merged
      // with built-in noise rules by the floor cleaner in every engine path.
      const cleanOptions = await this.resolveContextExcludeRules(options, settings);

      // Missing / uninitialized / empty chronicle table is a graceful skip,
      // never an error: the host must send the user's message as-is.
      const parsedRows = readChronicleRowsFromCatalog(catalog);
      if (parsedRows.rows.length === 0) {
        const skipReason: RecallSkipReason = parsedRows.error ? 'table_unavailable' : 'no_rows';
        const message = parsedRows.error ?? '纪要表还没有纪要。';
        return this.buildResult('skipped', engine, [], startedAt, settings, options.userInput, {
          error: message,
          detail: emptyRecallDetail({
            skipped: true,
            skipReason,
            warning: `${message}本次召回已跳过。`,
            errors: [message],
          }),
        });
      }

      if (engine === 'local') {
        const localResult = await runLocalChronicleRecallAsync({
          userInput: options.userInput,
          recentMessages,
          catalog,
          fixedCount: settings.localFixedCount,
          maxRecallCount: settings.maxRecallCount,
          ...(cleanOptions?.excludeRules !== undefined ? { contextExcludeRules: cleanOptions.excludeRules } : {}),
          ...(cleanOptions?.excludeTags !== undefined ? { contextExcludeTags: cleanOptions.excludeTags } : {}),
          signal: options.signal,
        });

        const detail = emptyRecallDetail({
          candidateSource: 'local',
          candidateCount: localResult.candidateCount ?? 0,
          scored: localResult.scored ?? [],
          fixed: localResult.fixed ?? [],
          errors: localResult.error ? [localResult.error] : [],
        });
        if (localResult.error && localResult.hits.length === 0) {
          return this.buildResult('skipped', engine, [], startedAt, settings, options.userInput, {
            error: localResult.error,
            detail: { ...detail, skipped: true, skipReason: 'table_unavailable', warning: `${localResult.error}本次召回已跳过。` },
          });
        }
        if (localResult.hits.length === 0) {
          return this.buildResult('empty', engine, [], startedAt, settings, options.userInput, { detail });
        }
        return this.buildResult('ok', engine, localResult.hits, startedAt, settings, options.userInput, {
          error: localResult.error,
          detail,
        });
      }

      // Decision-model recall engine. Endpoint problems (missing key/url/
      // model, unreachable gateway) degrade inside the engine to the fixed
      // latest rows with a warning — they never become `status: 'error'`.
      const candidateRowKeys = await this.resolveCandidateRowKeys(options);

      const modelResult = await runModelChronicleRecall({
        userInput: options.userInput,
        recentMessages,
        rows: parsedRows.rows,
        settings,
        worldbookTextLoader: () => this.loadRecallWorldbookText(options, settings, recentMessages, cleanOptions),
        ...(candidateRowKeys !== undefined ? { candidateRowKeys } : {}),
        ...(options.candidateSource ? { candidateSource: options.candidateSource } : {}),
        ...(this.aiGateway ? { aiGateway: this.aiGateway } : {}),
        ...(this.decisionClient ? { decisionClient: this.decisionClient } : {}),
        ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
        signal: options.signal,
        onProgress: options.onProgress,
        ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
        ...(cleanOptions?.excludeRules !== undefined ? { contextExcludeRules: cleanOptions.excludeRules } : {}),
        ...(cleanOptions?.excludeTags !== undefined ? { contextExcludeTags: cleanOptions.excludeTags } : {}),
      });

      const warning = describeDecisionRecallWarning({
        missingKey: modelResult.missingKey,
        missingField: modelResult.missingField,
        providerLabel: modelResult.providerLabel,
        batchCount: modelResult.batchCount,
        failedBatchCount: modelResult.failedBatchCount,
        failedRunCount: modelResult.failedRunCount,
        judgeRuns: settings.judgeRuns,
        unscoredCount: modelResult.unscoredCount,
        fixedCount: modelResult.fixed?.length ?? modelResult.hits.filter(hit => hit.pinned).length,
        timedOut: modelResult.timedOut,
      });
      const detail = emptyRecallDetail({
        candidateSource: modelResult.candidateSource ?? 'all',
        candidateCount: modelResult.candidateCount ?? 0,
        scored: modelResult.scored ?? [],
        unscored: modelResult.unscored ?? [],
        fixed: modelResult.fixed ?? [],
        batchCount: modelResult.batchCount ?? 0,
        failedBatchCount: modelResult.failedBatchCount ?? 0,
        failedRunCount: modelResult.failedRunCount ?? 0,
        worldbookChars: modelResult.worldbookChars ?? 0,
        missingKey: modelResult.missingKey ?? false,
        ...(modelResult.missingField !== undefined ? { missingField: modelResult.missingField } : {}),
        ...(modelResult.providerLabel !== undefined ? { providerLabel: modelResult.providerLabel } : {}),
        errors: modelResult.errors ?? (modelResult.error ? [modelResult.error] : []),
        unscoredCount: modelResult.unscoredCount ?? 0,
        ...(modelResult.timedOut ? { timedOut: true } : {}),
        ...(warning ? { warning } : {}),
      });

      if (modelResult.hits.length === 0) {
        return this.buildResult('empty', engine, [], startedAt, settings, options.userInput, {
          error: modelResult.error,
          detail,
        });
      }
      return this.buildResult('ok', engine, modelResult.hits, startedAt, settings, options.userInput, {
        error: modelResult.error,
        detail,
      });
    } catch (error) {
      if (isAbortError(error, options.signal)) {
        this.logger.debug('[RecallDomain] Recall aborted');
        return this.buildResult('aborted', engine, [], startedAt, settings, options.userInput);
      }
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn('[RecallDomain] Recall failed:', message);
      return this.buildResult('error', engine, [], startedAt, settings, options.userInput, {
        error: message,
        detail: emptyRecallDetail({ errors: [message], warning: message }),
      });
    }
  }

  async runForPlotTask(
    task: PlotTaskLike,
    options: {
      userInput: string;
      recentMessages?: readonly string[];
      recentAiMessages?: readonly string[];
      recentMessageFloors?: readonly RecallContextFloor[];
      chat?: readonly unknown[];
      catalog?: TableCatalog | null;
      signal?: AbortSignal;
      onProgress?: RecallProgressCallback;
      decisionRecallWorldbookConfig?: RecallWorldbookConfigRaw;
      characterWorldbookConfig?: RecallWorldbookConfigRaw;
      worldbookConfig?: RecallWorldbookConfigRaw;
      characterKey?: string;
    },
  ): Promise<RecallPlotTaskOutcome> {
    const result = await this.runRecall(options);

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

  /**
   * Effective floor-cleaning exclude rules: per-call options win, then the
   * saved recall settings copy, then the active-preset provider. The floor
   * cleaner merges whichever source applies with the built-in noise rules.
   */
  private async resolveContextExcludeRules(
    options: RunRecallOptions,
    settings: ExtendedChronicleRecallSettings,
  ): Promise<CleanFloorTextForRecallOptions | undefined> {
    const excludeRules = options.contextExcludeRules ?? settings.contextExcludeRules;
    const excludeTags = options.contextExcludeTags ?? settings.contextExcludeTags;
    if (excludeRules !== undefined || excludeTags !== undefined) {
      return { excludeRules, excludeTags };
    }
    if (!this.contextExcludeRulesProvider) return undefined;
    try {
      const provided = await this.contextExcludeRulesProvider();
      return provided === undefined ? undefined : { excludeRules: provided };
    } catch (error) {
      if (isAbortError(error, options.signal)) throw error;
      this.logger.warn('[RecallDomain] Context exclude rules provider failed, using built-in rules:', String(error));
      return undefined;
    }
  }

  private async resolveCandidateRowKeys(
    options: RunRecallOptions,
  ): Promise<ReadonlySet<string> | undefined> {
    if (options.candidateRowKeys !== undefined) {
      return options.candidateRowKeys.size > 0 ? options.candidateRowKeys : undefined;
    }
    if (!this.candidatePoolProvider) return undefined;
    try {
      const keys = await this.candidatePoolProvider(options.userInput, options.signal);
      return keys && keys.size > 0 ? keys : undefined;
    } catch (error) {
      // A broken crossfire index provider falls back to the full pool.
      if (isAbortError(error, options.signal)) throw error;
      this.logger.warn('[RecallDomain] Candidate pool provider failed, using all rows:', String(error));
      return undefined;
    }
  }

  private async resolveEffectiveWorldbookConfig(
    options: RunRecallOptions,
    settings: ExtendedChronicleRecallSettings,
  ): Promise<RecallWorldbookConfigRaw | undefined> {
    const explicit =
      options.decisionRecallWorldbookConfig
      ?? options.characterWorldbookConfig
      ?? options.worldbookConfig;
    if (explicit) return explicit;
    if (this.characterWorldbookConfigProvider) {
      try {
        const provided = await this.characterWorldbookConfigProvider();
        if (provided) return provided;
      } catch (error) {
        if (isAbortError(error, options.signal)) throw error;
        this.logger.warn('[RecallDomain] Character worldbook config provider failed:', String(error));
      }
    }
    return settings.decisionRecallWorldbookConfig;
  }

  /**
   * Lazily loads attached worldbook text. Called by the model engine only
   * when scoring is imminent; any failure degrades to scoring without
   * worldbook entries (warning logged), never to a recall error.
   */
  private async loadRecallWorldbookText(
    options: RunRecallOptions,
    settings: ExtendedChronicleRecallSettings,
    recentMessages: readonly string[],
    cleanOptions?: CleanFloorTextForRecallOptions,
  ): Promise<string | undefined> {
    if (!this.worldbookDomain) return undefined;
    if (options.signal?.aborted) {
      const abortError = new Error('Aborted');
      abortError.name = 'AbortError';
      throw abortError;
    }
    const wbConfig = await this.resolveEffectiveWorldbookConfig(options, settings);
    if (!wbConfig) return undefined;
    if (wbConfig.source === 'manual' && (!wbConfig.manualSelection || wbConfig.manualSelection.length === 0)) {
      return undefined;
    }
    const readConfig = buildRecallWorldbookReadConfig(wbConfig);
    // Keyword (green-light) matching runs on cleaned AI context + input.
    const cleanedFloors = recentMessages.map(text => cleanFloorTextForRecall(text, cleanOptions)).filter(Boolean);
    const matchText = [options.userInput, ...cleanedFloors].join('\n');
    try {
      const collected = await this.worldbookDomain.collectWorldbookContext(readConfig, matchText);
      const text = collected.formattedText.trim();
      return text ? collected.formattedText : undefined;
    } catch (error) {
      if (isAbortError(error, options.signal)) throw error;
      this.logger.warn('[RecallDomain] Attached worldbook load failed, scoring without it:', String(error));
      return undefined;
    }
  }

  private buildResult(
    status: RecallRunStatusEx,
    engine: RecallEngineType,
    selected: RecallRunResult['selected'],
    startedAt: number,
    settings: ExtendedChronicleRecallSettings,
    userInput: string,
    extras: { readonly error?: string; readonly detail?: RecallRunDetail } = {},
  ): RecallDetailedRunResult {
    const codes = selected.map(hit => hit.row.indexCode);
    const formattedBlock =
      status !== 'ok' || codes.length === 0
        ? ''
        : settings.mode === 'standalone'
          ? buildDecisionRecallFinalMessage(settings.customDirective, userInput, codes)
          : buildRecallTagBlock(codes);
    const durationMs = Math.max(0, this.clock.now() - startedAt);
    const detail = extras.detail ?? emptyRecallDetail();
    return {
      status,
      engine,
      selected,
      codes,
      formattedBlock,
      durationMs,
      ...(extras.error !== undefined ? { error: extras.error } : {}),
      ...detail,
    };
  }
}
