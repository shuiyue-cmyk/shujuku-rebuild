/**
 * app/runtime/bootstrap-container.ts — Explicit DI bootstrap & lifecycle orchestrator.
 *
 * Wires every vnext service into a fresh `AppContainer` under `APP_TOKENS`,
 * executes ordered startup (settings → SQLite → chat session → event router → API mount),
 * and guarantees clean reverse-order (LIFO) disposal with exact global property restore.
 *
 * Zero global mutable singletons, zero side-effect imports, zero legacy imports.
 */

import { EpochGuard, StaleEpochError, type TimerAdapter } from '../../core/concurrency';
import { AppContainer } from '../../core/container';
import {
  NOOP_LOGGER,
  SYSTEM_CLOCK,
  type Clock,
  type ISqliteEngine,
  type Logger,
} from '../../core/contracts';
import {
  AiGatewayService,
  type AiCallLogFinishEvent,
  type AiCallLogStartEvent,
} from '../../domain/ai/ai-gateway';
import { SupportAssistantService } from '../../domain/assistants/support-assistant';
import { TemplateAssistantService } from '../../domain/assistants/template-assistant';
import { VisualizerDomainService } from '../../domain/assistants/visualizer-domain';
import {
  CONTINUATION_SETTINGS_SECTION,
  ContinuationDomainService,
} from '../../domain/continuation/continuation-domain';
import { createContinuationWebResearchProvider } from '../../domain/continuation/agent/web-research-client';
import { ContinuationHostGenerationBridge } from '../../domain/continuation/host-generation-bridge';
import { OptimizationDomainService } from '../../domain/optimization/optimization-domain';
import { VectorHttpClient } from '../../domain/vector/embedding-rerank-client';
import { createStFilesVectorExternalStore } from '../../domain/vector/st-files-store';
import { createDefaultVectorFileStore, type VectorIndexedDbFactoryLike } from '../../domain/vector/vector-index-store';
import type { IExternalVectorFileStore } from '../../domain/m5-contracts';
import { PlotDomainService } from '../../domain/plot/plot-domain';
import { formatSummaryIndexFromCatalog } from '../../domain/plot/plot-task-scheduler';
import { RecallDomainService } from '../../domain/recall/recall-domain';
import {
  readCharacterRecallWorldbookConfig,
  resolveCurrentRecallCharacterKey,
} from '../../domain/recall/recall-settings';
import { SettingsDomainService } from '../../domain/settings/settings-domain';
import { TableDomainService } from '../../domain/table/table-domain';
import { createCrossfireCandidatePoolProvider } from '../../domain/recall/crossfire-candidate-pool';
import { VectorDomainService, getCrossfireSummaryIndexEntryComment } from '../../domain/vector/vector-domain';
import { WorldbookDomainService } from '../../domain/worldbook/worldbook-domain';
import { TauriTavernHostGateway } from '../../infra/host/host-gateway';
import { SettingsStorageBridge } from '../../infra/host/storage-bridge';
import { LegacyChatImporter } from '../../infra/migration/chat-migrator';
import { LegacySettingsMigrator } from '../../infra/migration/settings-migrator';
import { UnifiedChatPersistence } from '../../infra/migration/unified-chat-loader';
import { UdbChatMetaStore } from '../../infra/persistence/chat-meta-store';
import { UdbV3JournalStore } from '../../infra/persistence/journal-store';
import { SqliteEngine } from '../../infra/sqlite/sqlite-engine';
import {
  APP_TOKENS,
  type AppLifecycleStatus,
  type AutoCardUpdaterPublicApi,
  type ManualOptimizationReviewHandler,
  type UdbAppRuntime,
  type UdbAppServices,
  type UdbNoticeHandle,
  type UdbNoticeHandler,
  type UdbNoticeLevel,
  type UdbNoticeOptions,
  type UiLauncherHooks,
} from '../contracts';
import { CompletionCompatController, type BlockedWorldbookEntryText } from './completion-compat';
import { buildWorldbookReadConfigFromSections, HostEventRouter } from './host-event-router';
import { MvuAnalysisGate } from './mvu-analysis-gate';
import { PerformanceTracer } from './performance-tracer';
import { settlePlotDraft } from './plot-pending-disguise';

export const DEFAULT_GLOBAL_API_NAME = 'AutoCardUpdaterAPI';

export interface CreateUdbAppOptions {
  readonly getWindow?: () => Record<string, unknown> | null;
  readonly indexedDb?: IDBFactory | null;
  readonly fetchFn?: typeof fetch;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly uiLauncher?: UiLauncherHooks;
  readonly mountGlobalApi?: boolean;
  readonly globalApiName?: string;
  readonly publicApiFactory?: (
    services: UdbAppServices,
    uiLauncher: UiLauncherHooks,
  ) => AutoCardUpdaterPublicApi;
  readonly overrides?: Partial<UdbAppServices>;
  readonly createSqliteEngine?: () => ISqliteEngine;
  readonly materializationRetries?: number;
  readonly materializationRetryDelayMs?: number;
  readonly mutationDebounceMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timer?: TimerAdapter;
  readonly onAiCallLog?: {
    readonly onStart?: (event: AiCallLogStartEvent) => void;
    readonly onFinish?: (event: AiCallLogFinishEvent) => void;
  };
  readonly onFillRunEnded?: () => void;
  /** Host toast bridge (defaults to window.toastr when available). */
  readonly onNotice?: UdbNoticeHandler;
  /** Manual content-optimization confirm-diff handler (Wave-4 UI registers here or via runtime setter). */
  readonly onManualOptimizationReview?: ManualOptimizationReviewHandler;
  readonly onOptimizationApplied?: (event: {
    readonly floorIndex: number;
    readonly originalContent: string;
    readonly optimizedContent: string;
    readonly showDiff: boolean;
  }) => void;
  readonly onBeforeGenerationInitCheck?: (params: {
    readonly generationType: string | null;
    readonly chatId: string | null;
  }) => void | Promise<void>;
  readonly getDocument?: () => Document | null;
  /** External vector file store override (defaults to the IndexedDB-backed store). */
  readonly vectorExternalStore?: IExternalVectorFileStore;
  readonly endedDebounceMs?: number;
  /** PR-04: bounded poll for a late-arriving host chatId during startup. */
  readonly startupChatIdPollAttempts?: number;
  readonly startupChatIdPollDelayMs?: number;
  /** PR-04: extra `loadChatSession` attempts when a startup-window CHAT_CHANGED supersedes the load. */
  readonly startupLoadRetries?: number;
}

interface MountedGlobalApiRecord {
  readonly target: Record<string, unknown>;
  readonly name: string;
  readonly hadOwnProperty: boolean;
  readonly previousDescriptor: PropertyDescriptor | undefined;
}

function defaultGetWindow(): Record<string, unknown> | null {
  if (typeof globalThis === 'undefined') return null;
  const candidate: unknown = globalThis;
  if (candidate !== null && typeof candidate === 'object') {
    return candidate as Record<string, unknown>;
  }
  return null;
}

function mountGlobalProperty(
  target: Record<string, unknown>,
  name: string,
  value: AutoCardUpdaterPublicApi,
): MountedGlobalApiRecord {
  const hadOwnProperty = Object.prototype.hasOwnProperty.call(target, name);
  const previousDescriptor = hadOwnProperty
    ? Object.getOwnPropertyDescriptor(target, name)
    : undefined;

  if (!previousDescriptor || previousDescriptor.configurable !== false) {
    Object.defineProperty(target, name, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    target[name] = value;
  }

  return { target, name, hadOwnProperty, previousDescriptor };
}

function restoreGlobalProperty(record: MountedGlobalApiRecord): void {
  const { target, name, hadOwnProperty, previousDescriptor } = record;
  if (!hadOwnProperty) {
    try {
      delete target[name];
    } catch {
      target[name] = undefined;
    }
    return;
  }

  if (previousDescriptor) {
    try {
      Object.defineProperty(target, name, previousDescriptor);
    } catch {
      if (previousDescriptor.writable !== false && 'value' in previousDescriptor) {
        target[name] = previousDescriptor.value;
      }
    }
  }
}

/**
 * PW-24 detection: an ST/TT browser host exposes `SillyTavern.getContext()`
 * and/or `TavernHelper` on `window`. Headless/test environments (no such
 * markers and no injected `fetchFn`) fall back to the local IndexedDB/memory
 * store cleanly.
 */
export function detectStFilesVectorStoreEnvironment(
  win: Record<string, unknown> | null | undefined,
): boolean {
  if (!win || typeof win !== 'object') return false;
  try {
    const st = win['SillyTavern'];
    if (st !== null && typeof st === 'object') {
      const rec = st as Record<string, unknown>;
      if (typeof rec['getContext'] === 'function') return true;
    }
    return win['TavernHelper'] !== undefined && win['TavernHelper'] !== null;
  } catch {
    return false;
  }
}

export interface BootstrapVectorStores {
  readonly externalStore: IExternalVectorFileStore;
  /** Local hot-cache tier, present only for the ST dual-tier composition. */
  readonly hotCacheStore?: IExternalVectorFileStore;
  readonly usesStFilesVectorStore: boolean;
}

/**
 * Production vector persistence composition (PW-24):
 * - explicit `vectorExternalStore` override always wins;
 * - in an ST/TT browser (detected host markers, or an injected `fetchFn`),
 *   the authoritative tier is `createStFilesVectorExternalStore` backed by
 *   the host fetch + CSRF request headers, dual-tiered with the local
 *   IndexedDB hot cache (remote failures degrade to the local copy);
 * - otherwise the local IndexedDB/memory default store alone.
 */
export function createBootstrapVectorStores(options: {
  readonly getWindow?: () => Record<string, unknown> | null;
  readonly fetchFn?: typeof fetch;
  readonly host?: { getRequestHeaders(): Record<string, string> };
  readonly logger?: Logger;
  readonly indexedDb?: IDBFactory | null;
  readonly vectorExternalStore?: IExternalVectorFileStore;
}): BootstrapVectorStores {
  if (options.vectorExternalStore) {
    return { externalStore: options.vectorExternalStore, usesStFilesVectorStore: false };
  }
  const logger = options.logger ?? NOOP_LOGGER;
  const indexedDbOption = options.indexedDb !== undefined
    ? { indexedDB: options.indexedDb as unknown as VectorIndexedDbFactoryLike | null }
    : {};
  const hotCacheStore = createDefaultVectorFileStore({ logger, ...indexedDbOption });

  let win: Record<string, unknown> | null = null;
  try {
    win = options.getWindow?.() ?? null;
  } catch {
    win = null;
  }
  const useStFiles = detectStFilesVectorStoreEnvironment(win) || options.fetchFn !== undefined;
  if (!useStFiles) {
    return { externalStore: hotCacheStore, usesStFilesVectorStore: false };
  }
  const remoteStore = createStFilesVectorExternalStore({
    logger,
    ...(options.fetchFn ? { fetchFn: options.fetchFn as (input: string, init?: RequestInit) => Promise<Response> } : {}),
    ...(options.host ? { host: options.host } : {}),
  });
  return { externalStore: remoteStore, hotCacheStore, usesStFilesVectorStore: true };
}

/**
 * PW-21: finds the crossfire summary-index entry by its exact
 * isolation-prefixed comment (`ACU-[iso]-TavernDB-ACU-CustomExport-纪要索引`,
 * baseline `decision-recall-sources` rule) instead of the first entry whose
 * comment merely includes `纪要索引`. Returns the entry content or `null`.
 */
export function findCrossfireIndexEntryContent(
  entries: readonly { readonly comment: string; readonly content: string }[],
  isolationKey?: string,
): string | null {
  const exactComment = getCrossfireSummaryIndexEntryComment(isolationKey);
  const entry = entries.find(item => item.comment === exactComment);
  return entry && typeof entry.content === 'string' ? entry.content : null;
}

function isSettingsRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

interface ContinuationWebResearchProviderSettings {
  readonly sources: readonly string[] | undefined;
  readonly searchProvider: string;
  readonly searxngBaseUrl: string;
  readonly pageCharLimit: number | undefined;
  readonly blockedDomains: string | undefined;
}

/**
 * Reads the live `continuationSettings.webResearch` section tolerantly.
 * A missing section/sources object keeps `sources: undefined` so the
 * web-research provider falls back to its encyclopedia defaults; an
 * explicitly present sources object is honoured exactly (plus `searxng`
 * when SearXNG with an instance URL is the configured channel).
 */
function readContinuationWebResearchProviderSettings(
  rawSection: unknown,
): ContinuationWebResearchProviderSettings {
  if (!isSettingsRecord(rawSection) || !isSettingsRecord(rawSection['webResearch'])) {
    return {
      sources: undefined,
      searchProvider: 'searxng',
      searxngBaseUrl: '',
      pageCharLimit: undefined,
      blockedDomains: undefined,
    };
  }
  const web: Record<string, unknown> = rawSection['webResearch'];
  const searchProvider: string = typeof web['searchProvider'] === 'string' && web['searchProvider'].trim()
    ? web['searchProvider'].trim()
    : 'searxng';
  const searxngBaseUrl: string = typeof web['searxngBaseUrl'] === 'string'
    ? web['searxngBaseUrl'].trim()
    : '';
  let sources: readonly string[] | undefined;
  if (isSettingsRecord(web['sources'])) {
    const sourcesRecord: Record<string, unknown> = web['sources'];
    const list: string[] = [];
    if (sourcesRecord['moegirl'] === true) list.push('moegirl');
    if (sourcesRecord['wikipediaZh'] === true) list.push('zhwiki');
    if (sourcesRecord['wikipediaEn'] === true) list.push('enwiki');
    if (sourcesRecord['baidu'] === true) list.push('baidu');
    if (searchProvider.toLowerCase() === 'searxng' && searxngBaseUrl) list.push('searxng');
    sources = list;
  }
  const pageCharLimitRaw: number = Number(web['pageCharLimit']);
  return {
    sources,
    searchProvider,
    searxngBaseUrl,
    pageCharLimit: Number.isFinite(pageCharLimitRaw) && pageCharLimitRaw > 0
      ? Math.floor(pageCharLimitRaw)
      : undefined,
    blockedDomains: typeof web['blockedDomains'] === 'string' && web['blockedDomains']
      ? web['blockedDomains']
      : undefined,
  };
}

/**
 * Constructs a fresh, isolated `UdbAppRuntime` instance with all vnext services
 * wired through an explicit `AppContainer`.
 */
export function createUdbAppRuntime(options: CreateUdbAppOptions = {}): UdbAppRuntime {
  const container = new AppContainer();
  const overrides = options.overrides ?? {};
  const clock = options.clock ?? SYSTEM_CLOCK;
  const logger = options.logger ?? NOOP_LOGGER;
  const getWindow = options.getWindow ?? defaultGetWindow;
  const globalApiName = options.globalApiName ?? DEFAULT_GLOBAL_API_NAME;
  const shouldMountGlobal = options.mountGlobalApi !== false;
  const sqliteFactory =
    options.createSqliteEngine ??
    (() => new SqliteEngine({ logger, allowGlobalWasmBase64: true }));

  // Mutable launcher holder so M7 ui-bridge can attach openVisualizer/openSettings post-mount.
  const uiLauncherHolder: UiLauncherHooks = {
    ...(options.uiLauncher ?? {}),
  };

  // Late-bound per-runtime ref connecting HostEventRouter and CompletionCompatController
  // without circular construction or global singletons.
  const completionCompatRef: { current: CompletionCompatController | null } = {
    current: null,
  };
  const eventRouterRef: { current: HostEventRouter | null } = { current: null };
  let continuationBridgeRef: ContinuationHostGenerationBridge | null = null;

  // P0-01: exactly ONE ContinuationHostGenerationBridge per runtime, shared by
  // ContinuationDomainService and HostEventRouter (master continuation-runtime
  // parity). The domain executor must never lazily spawn its own bridge.
  interface ContinuationBridgeAttachable {
    attachHostGenerationBridge?(bridge: ContinuationHostGenerationBridge): void;
    getHostGenerationBridge?(): ContinuationHostGenerationBridge | undefined;
  }
  const attachContinuationBridge = (domain: unknown, bridge: ContinuationHostGenerationBridge): void => {
    const attachable = domain as ContinuationBridgeAttachable | null;
    if (attachable && typeof attachable.attachHostGenerationBridge === 'function') {
      attachable.attachHostGenerationBridge(bridge);
    }
  };
  const getOrCreateContinuationBridge = (c: AppContainer): ContinuationHostGenerationBridge => {
    if (continuationBridgeRef) return continuationBridgeRef;
    const bridge = new ContinuationHostGenerationBridge({
      host: c.resolve(APP_TOKENS.HostGateway),
      clock: c.resolve(APP_TOKENS.Clock),
    });
    continuationBridgeRef = bridge;
    return bridge;
  };

  const defaultNoticeHandler: UdbNoticeHandler = (
    level: UdbNoticeLevel,
    message: string,
    title: string,
    noticeOptions?: UdbNoticeOptions,
  ): UdbNoticeHandle | void => {
    if (options.onNotice) {
      return noticeOptions !== undefined
        ? options.onNotice(level, message, title, noticeOptions)
        : options.onNotice(level, message, title);
    }
    // Default toast bridge: window.toastr (TT/ST) when present, else logger.
    try {
      const win = getWindow();
      const toastr = win && typeof win === 'object' ? (win as Record<string, unknown>)['toastr'] : undefined;
      if (toastr !== null && typeof toastr === 'object') {
        const toastrRec = toastr as Record<string, unknown>;
        const fn = toastrRec[level];
        if (typeof fn === 'function') {
          const toastEl = noticeOptions?.durationMs === 0
            ? (fn as (msg: string, ttl: string, opts: Record<string, unknown>) => unknown).call(
                toastr,
                message,
                title,
                { timeOut: 0, extendedTimeOut: 0, tapToDismiss: false },
              )
            : (fn as (msg: string, ttl: string) => unknown).call(toastr, message, title);
          if (toastEl && typeof toastrRec['clear'] === 'function') {
            return {
              dismiss: () => {
                try {
                  (toastrRec['clear'] as (el: unknown) => unknown).call(toastr, toastEl);
                } catch {
                  // Ignore clear errors on detached toasts.
                }
              },
            };
          }
          return;
        }
      }
    } catch {
      // Fall through to logger.
    }
    logger.warn(`[UdbApp] ${title}: ${message}`);
  };
  // `null` means "no custom handler": notices fall back to the default
  // toastr/logger bridge above (never to a dead `undefined` handler).
  const noticeHolder: { current: UdbNoticeHandler | null } = { current: null };
  const emitNotice: UdbNoticeHandler = (
    level: UdbNoticeLevel,
    message: string,
    title: string,
    noticeOptions?: UdbNoticeOptions,
  ): UdbNoticeHandle | void => {
    if (noticeHolder.current) {
      return noticeOptions !== undefined
        ? noticeHolder.current(level, message, title, noticeOptions)
        : noticeHolder.current(level, message, title);
    }
    return defaultNoticeHandler(level, message, title, noticeOptions);
  };
  const bootstrapNoticeHandler: UdbNoticeHandler = (level, message, title, noticeOptions) => {
    return emitNotice(level, message, title, noticeOptions);
  };
  const manualReviewHolder: { current: ManualOptimizationReviewHandler | undefined } = {
    current: options.onManualOptimizationReview,
  };

  // Cache of blocked-entry texts for chat-completion greenlight filtering,
  // populated (async) whenever the router sets blocked keys. The resolver
  // awaits population, and `GENERATION_AFTER_COMMANDS` /
  // `unbirthDBPrepareCompletion` warm it eagerly before CCSR can fire
  // synchronously on hosts that do not await listener promises.
  const blockedEntryTextCache = new Map<string, BlockedWorldbookEntryText>();
  const invalidateBlockedEntryTextCache = (): void => {
    blockedEntryTextCache.clear();
  };
  const populateBlockedEntryTexts = async (keys: ReadonlySet<string>): Promise<void> => {
    const missingByBook = new Map<string, string[]>();
    for (const key of keys) {
      if (blockedEntryTextCache.has(key)) continue;
      const sep = key.indexOf('\u0000');
      if (sep <= 0) continue;
      const book = key.slice(0, sep);
      const list = missingByBook.get(book);
      if (list) list.push(key);
      else missingByBook.set(book, [key]);
    }
    await Promise.all(Array.from(missingByBook.entries()).map(async ([book, missingKeys]) => {
      try {
        const host = container.resolve(APP_TOKENS.HostGateway);
        const entries = await host.getWorldbookEntries(book);
        const wanted = new Set(missingKeys);
        for (const entry of entries) {
          const cacheKey = `${book}\u0000${String(entry.uid).trim()}`;
          if (wanted.has(cacheKey)) {
            blockedEntryTextCache.set(cacheKey, {
              bookName: book,
              uid: entry.uid,
              content: entry.content,
              comment: entry.comment,
            });
          }
        }
      } catch {
        // Entry texts are best-effort; message filtering degrades gracefully.
      }
    }));
  };

  // Cached `$1` worldbook text for optimization placeholders. The provider
  // is synchronous, so collection happens async (pre-warmed at startup and
  // refreshed lazily when chat/isolation/character scope changes).
  let placeholderWorldbookCache: { readonly key: string; readonly text: string } | null = null;
  let placeholderWorldbookInFlight: Promise<void> | null = null;
  const placeholderWorldbookKey = (): string => {
    try {
      const host = container.resolve(APP_TOKENS.HostGateway);
      const settings = container.resolve(APP_TOKENS.SettingsDomain);
      return `${host.getChatId() ?? ''}\u0000${settings.getActiveIsolationCode()}\u0000${host.getCharacterId() ?? ''}`;
    } catch {
      return '';
    }
  };
  const refreshPlaceholderWorldbookText = (): Promise<void> => {
    if (placeholderWorldbookInFlight) return placeholderWorldbookInFlight;
    const key = placeholderWorldbookKey();
    placeholderWorldbookInFlight = (async (): Promise<void> => {
      try {
        const host = container.resolve(APP_TOKENS.HostGateway);
        const settings = container.resolve(APP_TOKENS.SettingsDomain);
        const worldbook = container.resolve(APP_TOKENS.WorldbookDomain);
        if (typeof worldbook.collectWorldbookContext !== 'function') return;
        const sections = settings.getActiveProfile().sections;
        const config = buildWorldbookReadConfigFromSections(sections);
        const matchText = host.getChat().slice(-10).map(msg => (typeof msg.mes === 'string' ? msg.mes : '')).join('\n');
        const collected = await worldbook.collectWorldbookContext(config, matchText);
        placeholderWorldbookCache = { key, text: collected.formattedText ?? '' };
      } catch {
        // Placeholder worldbook text is best-effort ($1 degrades to empty).
      } finally {
        placeholderWorldbookInFlight = null;
      }
    })();
    return placeholderWorldbookInFlight;
  };

  container.registerInstance(APP_TOKENS.Clock, clock);
  container.registerInstance(APP_TOKENS.Logger, logger);
  container.registerInstance(APP_TOKENS.UiLauncher, uiLauncherHolder);

  if (overrides.epochGuard) {
    container.registerInstance(APP_TOKENS.EpochGuard, overrides.epochGuard);
  } else {
    container.register(APP_TOKENS.EpochGuard, () => new EpochGuard());
  }

  if (overrides.host) {
    container.registerInstance(APP_TOKENS.HostGateway, overrides.host);
  } else {
    container.register(
      APP_TOKENS.HostGateway,
      c =>
        new TauriTavernHostGateway({
          getWindow,
          logger: c.resolve(APP_TOKENS.Logger),
          clock: c.resolve(APP_TOKENS.Clock),
        }),
    );
  }

  if (overrides.storageBridge) {
    container.registerInstance(APP_TOKENS.SettingsStorageBridge, overrides.storageBridge);
  } else {
    container.register(
      APP_TOKENS.SettingsStorageBridge,
      c =>
        new SettingsStorageBridge({
          host: c.resolve(APP_TOKENS.HostGateway),
          indexedDb: options.indexedDb ?? null,
          logger: c.resolve(APP_TOKENS.Logger),
        }),
    );
  }

  if (overrides.sqliteEngine) {
    container.registerInstance(APP_TOKENS.SqliteEngine, overrides.sqliteEngine);
  } else {
    container.register(APP_TOKENS.SqliteEngine, () => sqliteFactory());
  }

  container.register(
    APP_TOKENS.JournalStore,
    c =>
      new UdbV3JournalStore({
        clock: c.resolve(APP_TOKENS.Clock),
        logger: c.resolve(APP_TOKENS.Logger),
      }),
  );

  container.register(
    APP_TOKENS.ChatMetaStore,
    c =>
      new UdbChatMetaStore({
        clock: c.resolve(APP_TOKENS.Clock),
        logger: c.resolve(APP_TOKENS.Logger),
      }),
  );

  container.register(
    APP_TOKENS.LegacySettingsMigrator,
    c =>
      new LegacySettingsMigrator({
        logger: c.resolve(APP_TOKENS.Logger),
      }),
  );

  container.register(
    APP_TOKENS.LegacyChatImporter,
    c =>
      new LegacyChatImporter({
        createSqliteEngine: sqliteFactory,
        clock: c.resolve(APP_TOKENS.Clock),
        logger: c.resolve(APP_TOKENS.Logger),
      }),
  );

  if (overrides.persistence) {
    container.registerInstance(APP_TOKENS.UnifiedChatPersistence, overrides.persistence);
  } else {
    container.register(
      APP_TOKENS.UnifiedChatPersistence,
      c =>
        new UnifiedChatPersistence({
          journalStore: c.resolve(APP_TOKENS.JournalStore),
          metaStore: c.resolve(APP_TOKENS.ChatMetaStore),
          legacyImporter: c.resolve(APP_TOKENS.LegacyChatImporter),
          clock: c.resolve(APP_TOKENS.Clock),
          logger: c.resolve(APP_TOKENS.Logger),
        }),
    );
  }

  if (overrides.settings) {
    container.registerInstance(APP_TOKENS.SettingsDomain, overrides.settings);
  } else {
    container.register(
      APP_TOKENS.SettingsDomain,
      c =>
        new SettingsDomainService({
          storageBridge: c.resolve(APP_TOKENS.SettingsStorageBridge),
          legacyMigrator: c.resolve(APP_TOKENS.LegacySettingsMigrator),
          clock: c.resolve(APP_TOKENS.Clock),
          logger: c.resolve(APP_TOKENS.Logger),
        }),
    );
  }

  if (overrides.ai) {
    container.registerInstance(APP_TOKENS.AiGateway, overrides.ai);
  } else {
    container.register(
      APP_TOKENS.AiGateway,
      c =>
        new AiGatewayService({
          settings: c.resolve(APP_TOKENS.SettingsDomain),
          fetchFn: options.fetchFn,
          getHostRequestHeaders: () => c.resolve(APP_TOKENS.HostGateway).getRequestHeaders(),
          clock: c.resolve(APP_TOKENS.Clock),
          logger: c.resolve(APP_TOKENS.Logger),
          onCallLogStart: options.onAiCallLog?.onStart,
          onCallLogFinish: options.onAiCallLog?.onFinish,
        }),
    );
  }

  if (overrides.table) {
    container.registerInstance(APP_TOKENS.TableDomain, overrides.table);
  } else {
    container.register(
      APP_TOKENS.TableDomain,
      c =>
        new TableDomainService({
          host: c.resolve(APP_TOKENS.HostGateway),
          persistence: c.resolve(APP_TOKENS.UnifiedChatPersistence),
          sqliteEngine: c.resolve(APP_TOKENS.SqliteEngine),
          settings: c.resolve(APP_TOKENS.SettingsDomain),
          aiGateway: c.resolve(APP_TOKENS.AiGateway),
          worldbook: c.resolve(APP_TOKENS.WorldbookDomain),
          getLastPlotHistory: () => c.resolve(APP_TOKENS.PlotDomain).getLastPlotHistory?.() ?? '',
          clock: c.resolve(APP_TOKENS.Clock),
          logger: c.resolve(APP_TOKENS.Logger),
        }),
    );
  }

  if (overrides.worldbook) {
    container.registerInstance(APP_TOKENS.WorldbookDomain, overrides.worldbook);
  } else {
    container.register(
      APP_TOKENS.WorldbookDomain,
      c =>
        new WorldbookDomainService({
          host: c.resolve(APP_TOKENS.HostGateway),
          settings: c.resolve(APP_TOKENS.SettingsDomain),
          aiGateway: c.resolve(APP_TOKENS.AiGateway),
          clock: c.resolve(APP_TOKENS.Clock),
          logger: c.resolve(APP_TOKENS.Logger),
        }),
    );
  }

  if (overrides.recall) {
    container.registerInstance(APP_TOKENS.RecallDomain, overrides.recall);
  } else {
    container.register(
      APP_TOKENS.RecallDomain,
      c =>
        new RecallDomainService({
          settings: c.resolve(APP_TOKENS.SettingsDomain),
          tableDomain: c.resolve(APP_TOKENS.TableDomain),
          worldbookDomain: c.resolve(APP_TOKENS.WorldbookDomain),
          aiGateway: c.resolve(APP_TOKENS.AiGateway),
          // Character-scoped recall config (pure domain helpers over the
          // injected host + settings — never imported from ui-bridge here):
          // `resolveCharacterKey` feeds the domain's profile-section merge,
          // the provider is the preferred scoring-time source.
          resolveCharacterKey: () => resolveCurrentRecallCharacterKey(c.resolve(APP_TOKENS.HostGateway)),
          characterWorldbookConfigProvider: () =>
            readCharacterRecallWorldbookConfig(
              c.resolve(APP_TOKENS.HostGateway),
              c.resolve(APP_TOKENS.SettingsDomain).getActiveProfile().sections,
            ),
          // Crossfire narrowing: when summary-vector mode is on, decision recall
          // scores only the rows kept in the published crossfire index entry.
          // Any failure degrades to the full pool inside the provider/domain.
          candidatePoolProvider: createCrossfireCandidatePoolProvider({
            isEnabled: () =>
              c.resolve(APP_TOKENS.SettingsDomain).getSnapshot().globalMeta.summaryVectorIndexModeGlobal === true,
            loadIndexContent: async (): Promise<string | null> => {
              const host = c.resolve(APP_TOKENS.HostGateway);
              const settings = c.resolve(APP_TOKENS.SettingsDomain);
              const sections = settings.getActiveProfile().sections;
              const wbRaw = sections['worldbookConfig'] ?? sections['worldbook'] ?? sections['worldbookSettings'];
              const wbRec = wbRaw !== null && typeof wbRaw === 'object' && !Array.isArray(wbRaw)
                ? wbRaw as Record<string, unknown>
                : {};
              const rawTarget = typeof wbRec['targetBook'] === 'string'
                ? wbRec['targetBook']
                : (typeof wbRec['injectionTarget'] === 'string' ? wbRec['injectionTarget'] : 'character');
              let targetBook: string | null = rawTarget.trim().length > 0 && rawTarget.trim() !== 'character'
                ? rawTarget.trim()
                : null;
              if (!targetBook) {
                const binding = await host.getCharacterWorldbookBinding();
                targetBook = binding.primary?.trim() ? binding.primary.trim() : null;
              }
              if (!targetBook) return null;
              const entries = await host.getWorldbookEntries(targetBook);
              // PW-21: exact isolation-prefixed comment in the target book,
              // never the first entry merely mentioning 纪要索引.
              return findCrossfireIndexEntryContent(entries, settings.getActiveIsolationCode());
            },
          }),
          clock: c.resolve(APP_TOKENS.Clock),
          logger: c.resolve(APP_TOKENS.Logger),
        }),
    );
  }

  if (overrides.plot) {
    container.registerInstance(APP_TOKENS.PlotDomain, overrides.plot);
  } else {
    container.register(
      APP_TOKENS.PlotDomain,
      c =>
        new PlotDomainService({
          aiGateway: c.resolve(APP_TOKENS.AiGateway),
          settings: c.resolve(APP_TOKENS.SettingsDomain),
          recallDomain: c.resolve(APP_TOKENS.RecallDomain),
          worldbookDomain: c.resolve(APP_TOKENS.WorldbookDomain),
          tableDomain: c.resolve(APP_TOKENS.TableDomain),
          host: c.resolve(APP_TOKENS.HostGateway),
          getChatId: () => c.resolve(APP_TOKENS.HostGateway).getChatId(),
          clock: c.resolve(APP_TOKENS.Clock),
          logger: c.resolve(APP_TOKENS.Logger),
          epochGuard: c.resolve(APP_TOKENS.EpochGuard),
        }),
    );
  }

  if (overrides.vector) {
    container.registerInstance(APP_TOKENS.VectorDomain, overrides.vector);
  } else {
    container.register(
      APP_TOKENS.VectorDomain,
      c => {
        // PW-24: production persistence composes the ST-files remote tier
        // (host fetch + CSRF, cross-device) with the IndexedDB hot cache
        // in a real ST/TT browser, falling back to IndexedDB/memory in
        // headless/test environments; injectable via vectorExternalStore.
        const vectorStores = createBootstrapVectorStores({
          getWindow,
          fetchFn: options.fetchFn,
          host: c.resolve(APP_TOKENS.HostGateway),
          logger: c.resolve(APP_TOKENS.Logger),
          indexedDb: options.indexedDb,
          vectorExternalStore: options.vectorExternalStore,
        });
        return new VectorDomainService({
          settings: c.resolve(APP_TOKENS.SettingsDomain),
          recallDomain: c.resolve(APP_TOKENS.RecallDomain),
          host: c.resolve(APP_TOKENS.HostGateway),
          aiGateway: c.resolve(APP_TOKENS.AiGateway),
          externalStore: vectorStores.externalStore,
          hotCacheStore: vectorStores.hotCacheStore ?? null,
          // PW-31: forward embedding/rerank HTTP calls to the runtime API
          // Call Log hook so they appear alongside chat completions.
          httpClient: new VectorHttpClient({
            logger: c.resolve(APP_TOKENS.Logger),
            ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
            onCallLogStart: options.onAiCallLog?.onStart
              ? (event): void => {
                  options.onAiCallLog?.onStart?.(event as unknown as AiCallLogStartEvent);
                }
              : undefined,
            onCallLogFinish: options.onAiCallLog?.onFinish
              ? (event): void => {
                  options.onAiCallLog?.onFinish?.(event as unknown as AiCallLogFinishEvent);
                }
              : undefined,
          }),
          clock: c.resolve(APP_TOKENS.Clock),
          logger: c.resolve(APP_TOKENS.Logger),
        });
      },
    );
  }

  if (overrides.optimization) {
    container.registerInstance(APP_TOKENS.OptimizationDomain, overrides.optimization);
  } else {
    container.register(
      APP_TOKENS.OptimizationDomain,
      c =>
        new OptimizationDomainService({
          aiGateway: c.resolve(APP_TOKENS.AiGateway),
          settings: c.resolve(APP_TOKENS.SettingsDomain),
          // Seed the initial chat scope so auto-optimization cache keys
          // (`chatId::floorIndex`) match from the very first run.
          chatId: c.resolve(APP_TOKENS.HostGateway).getChatId() ?? undefined,
          // Placeholder context for optimization prompts ($1/$5/$6/$7/$8/
          // persona): $5 derives synchronously from the table catalog, $1
          // from the async-refreshed worldbook cache (pre-warmed at startup).
          placeholderContextProvider: () => {
            try {
              const host = c.resolve(APP_TOKENS.HostGateway);
              const chat = host.getChat();
              let userMessage = '';
              let recentAiText = '';
              for (let i = chat.length - 1; i >= 0; i -= 1) {
                const msg = chat[i];
                if (!msg) continue;
                if (!userMessage && msg.is_user === true && typeof msg.mes === 'string') {
                  userMessage = msg.mes;
                }
                if (!recentAiText && msg.is_user !== true && msg.is_system !== true
                  && (msg as { role?: unknown }).role !== 'tool' && typeof msg.mes === 'string') {
                  recentAiText = msg.mes;
                }
                if (userMessage && recentAiText) break;
              }
              let previousPlotHistory = '';
              try {
                previousPlotHistory = c.resolve(APP_TOKENS.PlotDomain).getLastPlotHistory?.() ?? '';
              } catch {
                previousPlotHistory = '';
              }
              // $1: worldbook text from the async cache (kick a refresh when
              // the scope key moved; never block the synchronous provider).
              const wbKey = placeholderWorldbookKey();
              if (!placeholderWorldbookCache || placeholderWorldbookCache.key !== wbKey) {
                void refreshPlaceholderWorldbookText();
              }
              const worldbookText = placeholderWorldbookCache?.key === wbKey
                ? placeholderWorldbookCache.text
                : '';
              // $5: chronicle/summary index text straight from the catalog.
              let summaryIndexText = '';
              try {
                summaryIndexText = formatSummaryIndexFromCatalog(
                  c.resolve(APP_TOKENS.TableDomain).getCatalog(),
                );
              } catch {
                summaryIndexText = '';
              }
              return {
                userMessage,
                recentAiText,
                previousPlotHistory,
                userPersona: host.getPersonaDescription(),
                characterDescription: host.getCurrentCharacter()?.description ?? '',
                worldbookText,
                summaryIndexText,
              };
            } catch {
              return undefined;
            }
          },
          // Auto-compression vector sync hook: after a verified compression
          // batch, re-sync the chronicle vector index from the live catalog.
          // (The router's own compression path syncs again after write-back.)
          onChronicleCompressed: async (): Promise<void> => {
            try {
              const host = c.resolve(APP_TOKENS.HostGateway);
              const settings = c.resolve(APP_TOKENS.SettingsDomain);
              const chatId = host.getChatId();
              const catalog = c.resolve(APP_TOKENS.TableDomain).getCatalog();
              if (!chatId || !catalog) return;
              if (!settings.getSnapshot().globalMeta.summaryVectorIndexModeGlobal) return;
              await c.resolve(APP_TOKENS.VectorDomain).syncChronicleIndex({
                chatId,
                isolationKey: settings.getActiveIsolationCode(),
                catalog,
              });
              // Resolve the target book exactly like
              // `HostEventRouter.resolveWorldbookAutoSyncTarget`:
              // worldbookConfig/worldbook/worldbookSettings fallback chain,
              // targetBook → injectionTarget → 'character', autoSync opt-out.
              const sections = settings.getActiveProfile().sections;
              const wbRaw = sections['worldbookConfig'] ?? sections['worldbook'] ?? sections['worldbookSettings'];
              const rec = wbRaw !== null && typeof wbRaw === 'object' && !Array.isArray(wbRaw)
                ? wbRaw as Record<string, unknown>
                : {};
              let targetBook: string | null = null;
              if (rec['autoSync'] !== false) {
                const rawTarget = typeof rec['targetBook'] === 'string'
                  ? rec['targetBook']
                  : (typeof rec['injectionTarget'] === 'string' ? rec['injectionTarget'] : 'character');
                const worldbookDomain = c.resolve(APP_TOKENS.WorldbookDomain);
                if (typeof worldbookDomain.resolveInjectionTarget === 'function') {
                  targetBook = await worldbookDomain.resolveInjectionTarget(rawTarget);
                } else {
                  const explicit = rawTarget.trim();
                  if (explicit.length > 0 && explicit !== 'character') {
                    targetBook = explicit;
                  } else if (host.isWorldbookAvailable()) {
                    const binding = await host.getCharacterWorldbookBinding();
                    targetBook = binding.primary?.trim() ? binding.primary.trim() : null;
                  }
                }
              }
              if (targetBook) {
                await c.resolve(APP_TOKENS.WorldbookDomain).syncCatalogToWorldbook(
                  catalog,
                  targetBook,
                  { isolationKey: settings.getActiveIsolationCode() },
                );
              }
            } catch {
              // Hook failures are logged by the optimization domain wrapper.
            }
          },
          clock: c.resolve(APP_TOKENS.Clock),
          logger: c.resolve(APP_TOKENS.Logger),
        }),
    );
  }

  if (overrides.continuation) {
    container.registerInstance(APP_TOKENS.ContinuationDomain, overrides.continuation);
  } else {
    container.register(
      APP_TOKENS.ContinuationDomain,
      c => {
        const continuationBridge = getOrCreateContinuationBridge(c);
        const domainService = new ContinuationDomainService({
          aiGateway: c.resolve(APP_TOKENS.AiGateway),
          settings: c.resolve(APP_TOKENS.SettingsDomain),
          host: c.resolve(APP_TOKENS.HostGateway),
          epochGuard: c.resolve(APP_TOKENS.EpochGuard),
          clock: c.resolve(APP_TOKENS.Clock),
          logger: c.resolve(APP_TOKENS.Logger),
          // Real TT web research (#17): the provider reads the live
          // continuation webResearch settings on every invocation so
          // Moegirl / Zh-Wiki / En-Wiki / SearXNG actually execute
          // (encyclopedia APIs directly, SearXNG via the TT same-origin
          // proxy with host CSRF headers) instead of silently skipping.
          // CT-05: forward the caller's AbortSignal so stop cancels in-flight research.
          webResearchProvider: async (query: string, signal?: AbortSignal): Promise<string> => {
            const webSettings: ContinuationWebResearchProviderSettings =
              readContinuationWebResearchProviderSettings(
                c.resolve(APP_TOKENS.SettingsDomain).getActiveProfile().sections[CONTINUATION_SETTINGS_SECTION],
              );
            const provider: (query: string, signal?: AbortSignal) => Promise<string> =
              createContinuationWebResearchProvider({
                ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
                getRequestHeaders: (): Record<string, string> =>
                  c.resolve(APP_TOKENS.HostGateway).getRequestHeaders(),
                logger: c.resolve(APP_TOKENS.Logger),
                ...(webSettings.sources !== undefined ? { sources: webSettings.sources } : {}),
                searchProvider: webSettings.searchProvider,
                searxngBaseUrl: webSettings.searxngBaseUrl,
                ...(webSettings.pageCharLimit !== undefined
                  ? { pageCharLimit: webSettings.pageCharLimit }
                  : {}),
                ...(webSettings.blockedDomains !== undefined
                  ? { blockedDomains: webSettings.blockedDomains }
                  : {}),
              });
            return provider(query, signal);
          },
        });
        attachContinuationBridge(domainService, continuationBridge);
        return domainService;
      },
    );
  }

  if (overrides.templateAssistant) {
    container.registerInstance(APP_TOKENS.TemplateAssistant, overrides.templateAssistant);
  } else {
    container.register(
      APP_TOKENS.TemplateAssistant,
      c =>
        new TemplateAssistantService({
          aiGateway: c.resolve(APP_TOKENS.AiGateway),
          tableDomain: c.resolve(APP_TOKENS.TableDomain),
          logger: c.resolve(APP_TOKENS.Logger),
        }),
    );
  }

  if (overrides.supportAssistant) {
    container.registerInstance(APP_TOKENS.SupportAssistant, overrides.supportAssistant);
  } else {
    container.register(
      APP_TOKENS.SupportAssistant,
      c =>
        new SupportAssistantService({
          aiGateway: c.resolve(APP_TOKENS.AiGateway),
          settings: c.resolve(APP_TOKENS.SettingsDomain),
          logger: c.resolve(APP_TOKENS.Logger),
        }),
    );
  }

  if (overrides.visualizer) {
    container.registerInstance(APP_TOKENS.VisualizerDomain, overrides.visualizer);
  } else {
    container.register(
      APP_TOKENS.VisualizerDomain,
      c =>
        new VisualizerDomainService({
          tableDomain: c.resolve(APP_TOKENS.TableDomain),
          logger: c.resolve(APP_TOKENS.Logger),
        }),
    );
  }

  if (overrides.tracer) {
    container.registerInstance(APP_TOKENS.PerformanceTracer, overrides.tracer);
  } else {
    container.register(
      APP_TOKENS.PerformanceTracer,
      c =>
        new PerformanceTracer({
          clock: c.resolve(APP_TOKENS.Clock),
        }),
    );
  }

  if (overrides.eventRouter) {
    container.registerInstance(APP_TOKENS.EventRouter, overrides.eventRouter);
  } else {
    container.register(
      APP_TOKENS.EventRouter,
      c => {
        const host = c.resolve(APP_TOKENS.HostGateway);
        const optimization = c.resolve(APP_TOKENS.OptimizationDomain);
        const clock = c.resolve(APP_TOKENS.Clock);
        const bridgeLogger = c.resolve(APP_TOKENS.Logger);
        // P0-01: reuse the single runtime bridge (also attached to the
        // ContinuationDomainService above) — never a second instance.
        const continuation = c.resolve(APP_TOKENS.ContinuationDomain);
        const continuationBridge = getOrCreateContinuationBridge(c);
        attachContinuationBridge(continuation, continuationBridge);
        const mvuGate = new MvuAnalysisGate({
          host,
          getWindow,
          clock,
          logger: bridgeLogger,
          getIgnoreMvuUpdate: () => optimization.getOptimizationSettings().ignoreMvuUpdate === true,
          getLatestFloorKey: () => eventRouterRef.current?.getLatestFloorKey() ?? null,
          hasProcessedFloor: (floorKey, includeOptimization) =>
            eventRouterRef.current?.hasProcessedFloor(floorKey, includeOptimization) ?? false,
          clearProcessedFloor: (floorKey, includeOptimization) => {
            eventRouterRef.current?.clearProcessedFloor(floorKey, includeOptimization);
          },
          onRerun: async (rerunOptions?: { readonly fillOnly?: boolean }) => {
            // PR-17: forward the gate's fillOnly decision (ignore-MVU on →
            // fill-only rerun, never re-run content optimization). The
            // router interface types `rerunProcessedFloor` as zero-arg, so
            // widen structurally like the other late-bound router hooks.
            interface RerunCapableRouter {
              rerunProcessedFloor?(options?: { readonly fillOnly?: boolean }): Promise<void> | void;
            }
            const capable = eventRouterRef.current as unknown as RerunCapableRouter | null;
            await capable?.rerunProcessedFloor?.(rerunOptions);
          },
        });
        const router = new HostEventRouter({
          host,
          table: c.resolve(APP_TOKENS.TableDomain),
          settings: c.resolve(APP_TOKENS.SettingsDomain),
          worldbook: c.resolve(APP_TOKENS.WorldbookDomain),
          recall: c.resolve(APP_TOKENS.RecallDomain),
          plot: c.resolve(APP_TOKENS.PlotDomain),
          vector: c.resolve(APP_TOKENS.VectorDomain),
          optimization,
          continuation,
          epochGuard: c.resolve(APP_TOKENS.EpochGuard),
          tracer: c.resolve(APP_TOKENS.PerformanceTracer),
          mvuGate,
          continuationBridge,
          completionCompat: {
            setTurnPromptInjection: (text: string | null) => {
              completionCompatRef.current?.setTurnPromptInjection(text);
            },
            setTurnBlockedWorldbookKeys: (keys: ReadonlySet<string>) => {
              completionCompatRef.current?.setTurnBlockedWorldbookKeys(keys);
              return populateBlockedEntryTexts(keys);
            },
            invalidateBlockedWorldbookEntryTexts: () => {
              invalidateBlockedEntryTextCache();
            },
            clearTurnInjections: () => {
              completionCompatRef.current?.clearTurnInjections();
            },
          },
          onFillRunEnded: options.onFillRunEnded,
          onNotice: bootstrapNoticeHandler,
          onManualOptimizationReview: event => manualReviewHolder.current?.(event),
          onOptimizationApplied: options.onOptimizationApplied,
          onBeforeGenerationInitCheck: options.onBeforeGenerationInitCheck,
          getDocument: options.getDocument,
          clock,
          logger: bridgeLogger,
          getWindow,
          materializationRetries: options.materializationRetries,
          materializationRetryDelayMs: options.materializationRetryDelayMs,
          mutationDebounceMs: options.mutationDebounceMs,
          endedDebounceMs: options.endedDebounceMs,
          sleep: options.sleep,
          timer: options.timer,
        });
        eventRouterRef.current = router;
        return router;
      },
    );
  }

  // P0-01 safety net: override paths (custom continuation/router instances)
  // must still share the single bridge instead of letting the domain lazily
  // spawn an unattached third bridge on its first host turn.
  if (!continuationBridgeRef) {
    const bridge = getOrCreateContinuationBridge(container);
    attachContinuationBridge(container.resolve(APP_TOKENS.ContinuationDomain), bridge);
  }

  // Resolve in deterministic dependency order so LIFO disposal tears down
  // eventRouter → domains → table → sqliteEngine → storageBridge → host.
  const services: UdbAppServices = {
    epochGuard: container.resolve(APP_TOKENS.EpochGuard),
    host: container.resolve(APP_TOKENS.HostGateway),
    storageBridge: container.resolve(APP_TOKENS.SettingsStorageBridge),
    sqliteEngine: container.resolve(APP_TOKENS.SqliteEngine),
    persistence: container.resolve(APP_TOKENS.UnifiedChatPersistence),
    settings: container.resolve(APP_TOKENS.SettingsDomain),
    ai: container.resolve(APP_TOKENS.AiGateway),
    table: container.resolve(APP_TOKENS.TableDomain),
    worldbook: container.resolve(APP_TOKENS.WorldbookDomain),
    recall: container.resolve(APP_TOKENS.RecallDomain),
    plot: container.resolve(APP_TOKENS.PlotDomain),
    vector: container.resolve(APP_TOKENS.VectorDomain),
    optimization: container.resolve(APP_TOKENS.OptimizationDomain),
    continuation: container.resolve(APP_TOKENS.ContinuationDomain),
    templateAssistant: container.resolve(APP_TOKENS.TemplateAssistant),
    supportAssistant: container.resolve(APP_TOKENS.SupportAssistant),
    visualizer: container.resolve(APP_TOKENS.VisualizerDomain),
    tracer: container.resolve(APP_TOKENS.PerformanceTracer),
    eventRouter: container.resolve(APP_TOKENS.EventRouter),
    ...(continuationBridgeRef ? { continuationBridge: continuationBridgeRef } : {}),
  };

  const completionCompat = new CompletionCompatController({
    getWindow,
    host: services.host,
    table: services.table,
    settings: services.settings,
    sqliteEngine: services.sqliteEngine,
    logger,
    isAgentControlEnabled: () => services.worldbook.getAgentControlMode() === 'agent',
    resolveBlockedWorldbookEntries: () => {
      const pending = completionCompatRef.current?.getPendingBlockedWorldbookKeys();
      return pending ?? new Set<string>();
    },
    resolveBlockedWorldbookEntryTexts: async (): Promise<BlockedWorldbookEntryText[]> => {
      const pending = completionCompatRef.current?.getPendingBlockedWorldbookKeys();
      if (!pending || pending.size === 0) return [];
      // Await population so a cold cache can never race the CCSR filter;
      // the controller also warms this eagerly on GAC / interceptor paths.
      await populateBlockedEntryTexts(pending);
      const out: BlockedWorldbookEntryText[] = [];
      for (const key of pending) {
        const cached = blockedEntryTextCache.get(key);
        if (cached) out.push(cached);
      }
      return out;
    },
    getPlotContent: () => {
      try {
        return services.plot.getLastPlotHistory?.() ?? '';
      } catch {
        return '';
      }
    },
    onNotify: message => {
      emitNotice('warning', message, '数据库提示词');
    },
    onStop: () => {
      eventRouterRef.current?.markStoppedSendForRetry();
    },
  });
  completionCompatRef.current = completionCompat;

  let unsubPostChatSave: (() => void) | null = null;

  let status: AppLifecycleStatus = 'created';
  let startPromise: Promise<void> | null = null;
  let cachedPublicApi: AutoCardUpdaterPublicApi | null = null;
  let mountedGlobal: MountedGlobalApiRecord | null = null;

  const ensurePublicApi = (): AutoCardUpdaterPublicApi => {
    if (cachedPublicApi) return cachedPublicApi;
    if (!options.publicApiFactory) {
      throw new Error('No publicApiFactory configured for UdbAppRuntime.');
    }
    cachedPublicApi = options.publicApiFactory(services, uiLauncherHolder);
    return cachedPublicApi;
  };

  // PR-01/PR-02 (master `api-registry` parity): mount
  // `window.AutoCardUpdaterAPI` synchronously at `start()` entry — before
  // any awaited settings/SQLite/session work — so early third-party
  // scripts see it immediately and it stays available (for the Debug
  // panel / log export) even when startup later fails. Best-effort here:
  // a factory failure is logged and retried at the late-mount point.
  // `dispose()` remains the single place that restores the prior global.
  const mountGlobalApiEarly = (): void => {
    if (!shouldMountGlobal || !options.publicApiFactory || mountedGlobal) return;
    try {
      const win = getWindow();
      if (!win) return;
      mountedGlobal = mountGlobalProperty(win, globalApiName, ensurePublicApi());
    } catch (error: unknown) {
      logger.warn(
        `[UdbApp] Early global API mount failed (will retry after startup): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const startupSleep: (ms: number) => Promise<void> = options.sleep
    ?? ((ms: number): Promise<void> => new Promise<void>(resolve => {
      setTimeout(resolve, ms);
    }));

  const isStartupStaleLoadError = (error: unknown): boolean => {
    if (error instanceof StaleEpochError) return true;
    if (error instanceof Error) {
      if (error.name === 'StaleEpochError') return true;
      if (/superseded/i.test(error.message)) return true;
    }
    return false;
  };

  // PR-04: the host may not have published a chatId yet when it reports
  // ready — poll briefly (bounded) so the initial session load targets
  // the real chat instead of an empty one. Returns as soon as a non-empty
  // id appears; exhausting the budget proceeds with whatever is current.
  const resolveStartupChatId = async (): Promise<string | null> => {
    const maxAttempts = Math.max(0, Math.floor(options.startupChatIdPollAttempts ?? 10));
    const delayMs = Math.max(0, Math.floor(options.startupChatIdPollDelayMs ?? 100));
    for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
      const current = services.host.getChatId();
      if (typeof current === 'string' && current.trim().length > 0) return current;
      if (attempt >= maxAttempts) return current ?? null;
      await startupSleep(delayMs);
    }
    return services.host.getChatId() ?? null;
  };

  // PR-04: a CHAT_CHANGED during the startup window advances the shared
  // epoch and supersedes this load (`StaleEpochError`) — absorb and retry
  // against the newest chat instead of aborting the whole startup.
  const loadInitialChatSession = async () => {
    const maxRetries = Math.max(0, Math.floor(options.startupLoadRetries ?? 2));
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      await resolveStartupChatId();
      try {
        return await services.table.loadChatSession();
      } catch (error: unknown) {
        if (!isStartupStaleLoadError(error) || attempt >= maxRetries) throw error;
        logger.warn(
          `[UdbApp] Initial chat load superseded by a startup-window chat switch; retrying (${attempt + 1}/${maxRetries})...`,
        );
      }
    }
    // Unreachable (the loop throws on its last attempt), kept for the
    // type checker: surface the id-less state instead of fabricating one.
    return services.table.loadChatSession();
  };

  const runStart = async (): Promise<void> => {
    const bootSpan = services.tracer.startSpan('app.bootstrap');
    try {
      // -1. Mount `window.AutoCardUpdaterAPI` FIRST (synchronously, before
      // any await) — PR-01/PR-02: visible to early scripts immediately and
      // retained after a failed startup so Debug/log export stays reachable.
      mountGlobalApiEarly();

      // 0. Subscribe to host events FIRST so a chat switch during the slow
      // settings/SQLite hydration below is never missed. Start
      // `completionCompat` BEFORE `eventRouter` so `completionCompat`'s
      // `GENERATION_AFTER_COMMANDS` listener initializes turn state first
      // synchronously (matching d681465c `completionCompatibility.begin()`),
      // and `eventRouter` finishes LAST right after writing `#send_textarea`
      // with zero trailing async listeners delaying host send.
      completionCompat.start();
      services.eventRouter.start();

      // 1. Settings load (with automatic read-only legacy settings migration).
      const settingsSpan = services.tracer.startSpan('bootstrap.settings_load', undefined, bootSpan.runId);
      const snapshot = await services.settings.load();
      settingsSpan.end({ migratedFromLegacy: snapshot.migratedFromLegacy });

      // 2. SQLite WASM engine initialization.
      const sqliteSpan = services.tracer.startSpan('bootstrap.sqlite_init', undefined, bootSpan.runId);
      await services.sqliteEngine.init();
      sqliteSpan.end({ isOpen: services.sqliteEngine.isOpen });

      // 3. Hydrate active chat session (`udb_v3` or read-only legacy Era 1/2/3 chat).
      // PR-04: bounded chatId poll + stale-supersede retry absorbs a
      // startup-window chat switch instead of aborting startup.
      const chatLength = services.host.getChatLength();
      const chatSpan = services.tracer.startSpan(
        'bootstrap.load_chat_session',
        { chatLength },
        bootSpan.runId,
      );
      const sessionState = await loadInitialChatSession();
      chatSpan.end({ ready: sessionState.ready, origin: sessionState.origin });

      // PW-35/PW-36 startup recovery (best-effort, never breaks startup):
      // restore temporary greenlights left by a crashed/reloaded takeover,
      // then migrate legacy hidden-entry Agent config/snapshots when the
      // worldbook domain provides that migration.
      try {
        const worldbookRecovery = services.worldbook as unknown as {
          recoverPendingGreenlights?: () => Promise<unknown>;
        };
        await worldbookRecovery.recoverPendingGreenlights?.();
      } catch (error: unknown) {
        logger.warn(
          `[UdbApp] Startup pending-greenlight recovery failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      try {
        const worldbookMigration = services.worldbook as unknown as {
          migrateLegacyHiddenAgentEntriesIfNeeded?: () => Promise<unknown>;
        };
        await worldbookMigration.migrateLegacyHiddenAgentEntriesIfNeeded?.();
      } catch (error: unknown) {
        logger.warn(
          `[UdbApp] Startup legacy hidden Agent entry migration failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      // 4. Router & interceptor are already running (step 0); attach the
      // post-save draft settler and perform the initial chat sync that the
      // host may have emitted before we subscribed (draft restore + worldbook
      // refresh for the initially-open chat).
      if (!unsubPostChatSave && typeof services.host.onPostChatSave === 'function') {
        unsubPostChatSave = services.host.onPostChatSave(persisted => {
          if (!persisted) return;
          settlePlotDraft({
            host: services.host,
            chatId: services.host.getChatId(),
            isolationKey: services.settings.getActiveIsolationCode(),
          });
        });
      }
      try {
        // PR-04: the initial load above already hydrated this chat — sync
        // without reloading it again (the router skips `loadChatSession`
        // when its session is already ready for this chat). Lightweight
        // custom routers without `syncInitialChatSession` keep the legacy
        // forwarding, gated on the same already-loaded check.
        const initialChatId = services.host.getChatId() ?? undefined;
        interface InitialSyncRouter {
          syncInitialChatSession?(chatId?: string): Promise<void> | void;
        }
        const routerForInit = services.eventRouter as unknown as InitialSyncRouter;
        if (typeof routerForInit.syncInitialChatSession === 'function') {
          await routerForInit.syncInitialChatSession(initialChatId);
        } else {
          let alreadyLoaded = false;
          try {
            const existing = services.table.getSessionState();
            alreadyLoaded = existing.ready
              && (initialChatId === undefined || existing.chatId === initialChatId);
          } catch {
            alreadyLoaded = false;
          }
          if (!alreadyLoaded) {
            await services.eventRouter.handleChatChanged(initialChatId);
          }
        }
      } catch (error: unknown) {
        logger.warn(`[UdbApp] Initial chat sync failed: ${error instanceof Error ? error.message : String(error)}`);
      }

      // Pre-warm the `$1` placeholder worldbook text for the initial chat so
      // the first optimization prompt is fully populated (best-effort).
      await refreshPlaceholderWorldbookText();

      // 5. Public API was already mounted early (step -1); this idempotent
      // call covers the case where the early factory attempt failed.
      mountGlobalApiEarly();

      status = 'running';
      bootSpan.end({ ok: true, origin: sessionState.origin, mountedGlobal: mountedGlobal !== null });
    } catch (error: unknown) {
      completionCompat.stop();
      services.eventRouter.stop();
      // PR-01/PR-02: deliberately KEEP the early-mounted global API after
      // a failed startup (master parity) — the error toast tells the user
      // to open the Debug panel and export logs, which requires the API/UI
      // to remain reachable. `dispose()` is where the prior global value
      // is restored.
      status = 'created';
      startPromise = null;
      bootSpan.end({ ok: false, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  };

  const applyNoticeHandler = (handler: UdbNoticeHandler | null | undefined): void => {
    if (handler) {
      noticeHolder.current = handler;
      eventRouterRef.current?.setNoticeHandler?.(handler);
      return;
    }
    // Clearing the handler only resets the holder to `null` (default
    // toastr/logger fallback via `emitNotice`); the router's notice slot is
    // restored to the bootstrap bridge — NEVER overwritten with `undefined`,
    // which would silently kill every router notice.
    noticeHolder.current = null;
    eventRouterRef.current?.setNoticeHandler?.(bootstrapNoticeHandler);
  };
  const applyManualOptimizationReviewHandler = (
    handler: ManualOptimizationReviewHandler | null | undefined,
  ): void => {
    manualReviewHolder.current = handler ?? undefined;
    eventRouterRef.current?.setManualOptimizationReviewHandler?.(handler ?? undefined);
  };

  return {
    container,
    services,

    getStatus(): AppLifecycleStatus {
      return status;
    },

    start(): Promise<void> {
      if (status === 'disposed') {
        return Promise.reject(new Error('UdbAppRuntime has already been disposed.'));
      }
      if (status === 'running') {
        return Promise.resolve();
      }
      if (startPromise) {
        return startPromise;
      }
      status = 'starting';
      startPromise = runStart();
      return startPromise;
    },

    getPublicApi(): AutoCardUpdaterPublicApi {
      return ensurePublicApi();
    },

    setUiLauncherHooks(hooks: UiLauncherHooks): void {
      if (hooks.openVisualizer !== undefined) {
        uiLauncherHolder.openVisualizer = hooks.openVisualizer;
      }
      if (hooks.openSettings !== undefined) {
        uiLauncherHolder.openSettings = hooks.openSettings;
      }
    },

    setNoticeHandler(handler: UdbNoticeHandler | null | undefined): void {
      applyNoticeHandler(handler);
    },

    registerNoticeHandler(handler: UdbNoticeHandler | null | undefined): void {
      applyNoticeHandler(handler);
    },

    setManualOptimizationReviewHandler(handler: ManualOptimizationReviewHandler | null | undefined): void {
      applyManualOptimizationReviewHandler(handler);
    },

    registerManualOptimizationReviewHandler(handler: ManualOptimizationReviewHandler | null | undefined): void {
      applyManualOptimizationReviewHandler(handler);
    },

    async dispose(): Promise<void> {
      if (status === 'disposed') return;
      status = 'disposed';

      if (unsubPostChatSave) {
        unsubPostChatSave();
        unsubPostChatSave = null;
      }
      invalidateBlockedEntryTextCache();
      placeholderWorldbookCache = null;
      completionCompat.dispose();
      services.eventRouter.stop();
      continuationBridgeRef?.dispose();
      continuationBridgeRef = null;
      eventRouterRef.current = null;

      if (mountedGlobal) {
        restoreGlobalProperty(mountedGlobal);
        mountedGlobal = null;
      }

      await container.dispose();
    },
  };
}
