/**
 * app/runtime/bootstrap-container.ts — Explicit DI bootstrap & lifecycle orchestrator.
 *
 * Wires every vnext service into a fresh `AppContainer` under `APP_TOKENS`,
 * executes ordered startup (settings → SQLite → chat session → event router → API mount),
 * and guarantees clean reverse-order (LIFO) disposal with exact global property restore.
 *
 * Zero global mutable singletons, zero side-effect imports, zero legacy imports.
 */

import { EpochGuard, type TimerAdapter } from '../../core/concurrency';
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
import { ContinuationDomainService } from '../../domain/continuation/continuation-domain';
import { OptimizationDomainService } from '../../domain/optimization/optimization-domain';
import { PlotDomainService } from '../../domain/plot/plot-domain';
import { RecallDomainService } from '../../domain/recall/recall-domain';
import { SettingsDomainService } from '../../domain/settings/settings-domain';
import { TableDomainService } from '../../domain/table/table-domain';
import { VectorDomainService } from '../../domain/vector/vector-domain';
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
  type UdbAppRuntime,
  type UdbAppServices,
  type UiLauncherHooks,
} from '../contracts';
import { CompletionCompatController } from './completion-compat';
import { HostEventRouter } from './host-event-router';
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
      c =>
        new VectorDomainService({
          settings: c.resolve(APP_TOKENS.SettingsDomain),
          recallDomain: c.resolve(APP_TOKENS.RecallDomain),
          host: c.resolve(APP_TOKENS.HostGateway),
          clock: c.resolve(APP_TOKENS.Clock),
          logger: c.resolve(APP_TOKENS.Logger),
        }),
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
      c =>
        new ContinuationDomainService({
          aiGateway: c.resolve(APP_TOKENS.AiGateway),
          settings: c.resolve(APP_TOKENS.SettingsDomain),
          host: c.resolve(APP_TOKENS.HostGateway),
          epochGuard: c.resolve(APP_TOKENS.EpochGuard),
          clock: c.resolve(APP_TOKENS.Clock),
          logger: c.resolve(APP_TOKENS.Logger),
        }),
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
        const mvuGate = new MvuAnalysisGate({
          host,
          getWindow,
          clock: c.resolve(APP_TOKENS.Clock),
          logger: c.resolve(APP_TOKENS.Logger),
          getIgnoreMvuUpdate: () => optimization.getOptimizationSettings().ignoreMvuUpdate === true,
        });
        return new HostEventRouter({
          host,
          table: c.resolve(APP_TOKENS.TableDomain),
          settings: c.resolve(APP_TOKENS.SettingsDomain),
          worldbook: c.resolve(APP_TOKENS.WorldbookDomain),
          recall: c.resolve(APP_TOKENS.RecallDomain),
          plot: c.resolve(APP_TOKENS.PlotDomain),
          vector: c.resolve(APP_TOKENS.VectorDomain),
          optimization,
          continuation: c.resolve(APP_TOKENS.ContinuationDomain),
          epochGuard: c.resolve(APP_TOKENS.EpochGuard),
          tracer: c.resolve(APP_TOKENS.PerformanceTracer),
          mvuGate,
          completionCompat: {
            setTurnPromptInjection: (text: string | null) => {
              completionCompatRef.current?.setTurnPromptInjection(text);
            },
            setTurnBlockedWorldbookKeys: (keys: ReadonlySet<string>) => {
              completionCompatRef.current?.setTurnBlockedWorldbookKeys(keys);
            },
            clearTurnInjections: () => {
              completionCompatRef.current?.clearTurnInjections();
            },
          },
          onFillRunEnded: options.onFillRunEnded,
          clock: c.resolve(APP_TOKENS.Clock),
          logger: c.resolve(APP_TOKENS.Logger),
          getWindow,
          materializationRetries: options.materializationRetries,
          materializationRetryDelayMs: options.materializationRetryDelayMs,
          mutationDebounceMs: options.mutationDebounceMs,
          sleep: options.sleep,
          timer: options.timer,
        });
      },
    );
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

  const runStart = async (): Promise<void> => {
    const bootSpan = services.tracer.startSpan('app.bootstrap');
    try {
      // 1. Settings load (with automatic read-only legacy settings migration).
      const settingsSpan = services.tracer.startSpan('bootstrap.settings_load', undefined, bootSpan.runId);
      const snapshot = await services.settings.load();
      settingsSpan.end({ migratedFromLegacy: snapshot.migratedFromLegacy });

      // 2. SQLite WASM engine initialization.
      const sqliteSpan = services.tracer.startSpan('bootstrap.sqlite_init', undefined, bootSpan.runId);
      await services.sqliteEngine.init();
      sqliteSpan.end({ isOpen: services.sqliteEngine.isOpen });

      // 3. Hydrate active chat session (`udb_v3` or read-only legacy Era 1/2/3 chat).
      const chatLength = services.host.getChatLength();
      const chatSpan = services.tracer.startSpan(
        'bootstrap.load_chat_session',
        { chatLength },
        bootSpan.runId,
      );
      const sessionState = await services.table.loadChatSession();
      chatSpan.end({ ready: sessionState.ready, origin: sessionState.origin });

      // 4. Start host event router & completion compatibility interceptor.
      services.eventRouter.start();
      completionCompat.start();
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

      // 5. Optionally mount public API onto host window.
      if (shouldMountGlobal && options.publicApiFactory) {
        const win = getWindow();
        if (win) {
          const api = ensurePublicApi();
          mountedGlobal = mountGlobalProperty(win, globalApiName, api);
        }
      }

      status = 'running';
      bootSpan.end({ ok: true, origin: sessionState.origin, mountedGlobal: mountedGlobal !== null });
    } catch (error: unknown) {
      completionCompat.stop();
      services.eventRouter.stop();
      if (mountedGlobal) {
        restoreGlobalProperty(mountedGlobal);
        mountedGlobal = null;
      }
      status = 'created';
      startPromise = null;
      bootSpan.end({ ok: false, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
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

    async dispose(): Promise<void> {
      if (status === 'disposed') return;
      status = 'disposed';

      if (unsubPostChatSave) {
        unsubPostChatSave();
        unsubPostChatSave = null;
      }
      completionCompat.dispose();
      services.eventRouter.stop();

      if (mountedGlobal) {
        restoreGlobalProperty(mountedGlobal);
        mountedGlobal = null;
      }

      await container.dispose();
    },
  };
}
