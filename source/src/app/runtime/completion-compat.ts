/**
 * app/runtime/completion-compat.ts — Generation interceptor & template-variable
 * completion compatibility controller supporting both chat-completion (`openai`)
 * and text-completion (`textgenerationwebui`, etc.) modes without double-evaluation.
 *
 * Explicit DI, instance-scoped state, exact descriptor restore on `dispose()`.
 * Zero global mutable business singletons, zero side-effect imports, zero legacy imports.
 */

import {
  NOOP_LOGGER,
  type Disposable,
  type HostEventSubscribeOptions,
  type IHostGateway,
  type ISqliteEngine,
  type Logger,
} from '../../core/contracts';
import {
  NameMapper,
  TemplateEvalContext,
  evaluateDbSqlVariables,
  evaluateIfBlocks,
  evaluateNumericTags,
} from '../../core/template-vars';
import type { ISettingsDomain, ITableDomain } from '../../domain/contracts';

export const COMPLETION_INTERCEPTOR_NAME = 'unbirthDBPrepareCompletion';

export const COMPLETION_COMPAT_EVENT_NAMES = {
  MAIN_API_CHANGED: 'main_api_changed',
  GENERATION_AFTER_COMMANDS: 'generation_after_commands',
  CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
  GENERATE_AFTER_DATA: 'generate_after_data',
  WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded',
} as const;

export type CompletionCompatEventKey = keyof typeof COMPLETION_COMPAT_EVENT_NAMES;

export interface LoadedWorldbooksPayload {
  globalLore?: unknown[];
  characterLore?: unknown[];
  chatLore?: unknown[];
  personaLore?: unknown[];
  [key: string]: unknown;
}

export type BlockedWorldbookEntriesResolver = () =>
  | ReadonlySet<string>
  | Promise<ReadonlySet<string>>;

export interface CompletionCompatControllerOptions {
  readonly getWindow: () => Record<string, unknown> | null;
  readonly host: IHostGateway;
  readonly table: ITableDomain;
  readonly settings: ISettingsDomain;
  readonly sqliteEngine?: ISqliteEngine;
  readonly logger?: Logger;
  readonly rng?: () => number;
  readonly eventTypes?: Readonly<Partial<Record<CompletionCompatEventKey, string>>>;
  /**
   * Optional resolver returning blocked worldbook entry keys formatted as
   * `${world}\0${uid}`. Applied on `WORLDINFO_ENTRIES_LOADED` in
   * `textgenerationwebui` text-completion mode.
   */
  readonly resolveBlockedWorldbookEntries?: BlockedWorldbookEntriesResolver;
}

interface InstalledGlobalDescriptor {
  readonly target: Record<string, unknown>;
  readonly name: string;
  readonly hadOwnProperty: boolean;
  readonly previousDescriptor: PropertyDescriptor | undefined;
}

type GenerateInterceptorFn = (
  chat: unknown[],
  contextSize: number,
  abort: (immediately: boolean) => void,
  type?: string,
) => Promise<void>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readEventTypesFromRecord(source: unknown): Record<string, unknown> | null {
  if (!isRecord(source)) return null;
  const direct = source['eventTypes'];
  if (isRecord(direct)) return direct;
  const snake = source['event_types'];
  if (isRecord(snake)) return snake;
  return null;
}

function readHostContext(win: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!win) return null;

  const st = isRecord(win['SillyTavern']) ? win['SillyTavern'] : null;
  const stGetContext = st && typeof st['getContext'] === 'function' ? st['getContext'] : null;
  if (stGetContext) {
    try {
      const ctx: unknown = (stGetContext as () => unknown).call(st);
      if (isRecord(ctx)) return ctx;
    } catch {
      // Ignore context lookup failures.
    }
  }

  const globalGetContext = typeof win['getContext'] === 'function' ? win['getContext'] : null;
  if (globalGetContext) {
    try {
      const ctx: unknown = (globalGetContext as () => unknown).call(win);
      if (isRecord(ctx)) return ctx;
    } catch {
      // Ignore context lookup failures.
    }
  }

  return null;
}

function readDynamicEventTypes(
  host: IHostGateway,
  getWindow: () => Record<string, unknown> | null,
): Record<string, unknown> | null {
  const hostObj: unknown = host;
  if (isRecord(hostObj)) {
    const getter = hostObj['getEventTypes'];
    if (typeof getter === 'function') {
      try {
        const result: unknown = (getter as () => unknown).call(hostObj);
        if (isRecord(result)) return result;
      } catch {
        // Ignore host getter failures and fall back.
      }
    }
    const fromHost = readEventTypesFromRecord(hostObj);
    if (fromHost) return fromHost;
  }

  const win = getWindow();
  const ctx = readHostContext(win);
  const fromCtx = readEventTypesFromRecord(ctx);
  if (fromCtx) return fromCtx;

  return readEventTypesFromRecord(win);
}

function extractMainApiMode(arg: unknown): string | null {
  if (typeof arg === 'string' && arg.trim().length > 0) {
    return arg.trim().toLowerCase();
  }
  if (isRecord(arg)) {
    const candidate = arg['apiId'] ?? arg['mainApi'] ?? arg['main_api'] ?? arg['api'];
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim().toLowerCase();
    }
  }
  return null;
}

function installGlobalProperty(
  target: Record<string, unknown>,
  name: string,
  value: GenerateInterceptorFn,
): InstalledGlobalDescriptor {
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

function restoreGlobalProperty(record: InstalledGlobalDescriptor): void {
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

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null
    && typeof value === 'object'
    && typeof (value as { then?: unknown }).then === 'function'
  );
}

function buildWorldbookBlockKey(entry: Record<string, unknown>): string | null {
  const world = entry['world'];
  const uid = entry['uid'];
  if (typeof world !== 'string' || world.length === 0) return null;
  if (uid === undefined || uid === null) return null;
  return `${world}\u0000${String(uid).trim()}`;
}

function hasTemplateSyntax(text: string): boolean {
  return (
    text.includes('<')
    || text.includes('[')
    || text.includes('{[')
    || text.includes('$')
  );
}

/**
 * Installs `unbirthDBPrepareCompletion` and evaluates UnbirthDB template variables
 * on outbound generation requests across OpenAI chat-completion and text-generation
 * API modes without double-evaluating `<random>` tags.
 */
export class CompletionCompatController implements Disposable {
  private readonly getWindow: () => Record<string, unknown> | null;
  private readonly host: IHostGateway;
  private readonly table: ITableDomain;
  private readonly settings: ISettingsDomain;
  private readonly sqliteEngine: ISqliteEngine | undefined;
  private readonly logger: Logger;
  private readonly rng: () => number;
  private readonly explicitEventTypes: Readonly<Partial<Record<CompletionCompatEventKey, string>>> | undefined;
  private readonly resolveBlockedWorldbookEntries: BlockedWorldbookEntriesResolver | undefined;

  private installedDescriptors: InstalledGlobalDescriptor[] = [];
  private unsubscribers: Array<() => void> = [];
  private evalContext = new TemplateEvalContext();
  private currentMainApi: string | null = null;
  private turnMainApi: string | null = null;
  private pendingTurnPromptInjection: string | null = null;
  private pendingBlockedWorldbookKeys: ReadonlySet<string> | null = null;
  private turnBlockedKeysExplicit = false;
  private running = false;
  private disposed = false;

  constructor(options: CompletionCompatControllerOptions) {
    this.getWindow = options.getWindow;
    this.host = options.host;
    this.table = options.table;
    this.settings = options.settings;
    this.sqliteEngine = options.sqliteEngine;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.rng = options.rng ?? Math.random;
    this.explicitEventTypes = options.eventTypes;
    this.resolveBlockedWorldbookEntries = options.resolveBlockedWorldbookEntries;
  }

  start(): void {
    if (this.disposed || this.running) return;
    this.running = true;

    const initialCtx = readHostContext(this.getWindow());
    const initialApi = initialCtx ? extractMainApiMode(initialCtx['mainApi'] ?? initialCtx['main_api']) : null;
    if (initialApi) {
      this.currentMainApi = initialApi;
    }

    this.installInterceptor();
    this.subscribeEvents();
  }

  stop(): void {
    if (!this.running && this.unsubscribers.length === 0 && this.installedDescriptors.length === 0) {
      return;
    }
    this.running = false;

    const cleanups = this.unsubscribers;
    this.unsubscribers = [];
    for (const unsub of cleanups) {
      try {
        unsub();
      } catch (error: unknown) {
        this.logger.warn(`[CompletionCompat] Failed to unsubscribe listener: ${errorMessage(error)}`);
      }
    }

    const descriptors = this.installedDescriptors;
    this.installedDescriptors = [];
    for (let i = descriptors.length - 1; i >= 0; i -= 1) {
      const record = descriptors[i];
      if (record) {
        restoreGlobalProperty(record);
      }
    }

    this.evalContext.clear();
    this.turnMainApi = null;
    this.pendingTurnPromptInjection = null;
    this.pendingBlockedWorldbookKeys = null;
    this.turnBlockedKeysExplicit = false;
  }

  setTurnPromptInjection(text: string | null): void {
    if (this.disposed) return;
    if (typeof text === 'string' && text.trim().length > 0) {
      this.pendingTurnPromptInjection = text.trim();
    } else {
      this.pendingTurnPromptInjection = null;
    }
  }

  setTurnBlockedWorldbookKeys(keys: ReadonlySet<string>): void {
    if (this.disposed) return;
    this.pendingBlockedWorldbookKeys = new Set(keys);
    this.turnBlockedKeysExplicit = true;
  }

  clearTurnInjections(): void {
    this.pendingTurnPromptInjection = null;
    this.pendingBlockedWorldbookKeys = null;
    this.turnBlockedKeysExplicit = false;
  }

  getPendingTurnPromptInjection(): string | null {
    return this.pendingTurnPromptInjection;
  }

  getPendingBlockedWorldbookKeys(): ReadonlySet<string> | null {
    return this.pendingBlockedWorldbookKeys;
  }

  isRunning(): boolean {
    return this.running && !this.disposed;
  }

  getCurrentMainApi(): string | null {
    return this.currentMainApi;
  }

  dispose(): void {
    if (this.disposed) return;
    this.stop();
    this.currentMainApi = null;
    this.disposed = true;
  }

  private installInterceptor(): void {
    const interceptor: GenerateInterceptorFn = async (
      _chat: unknown[],
      _contextSize: number,
      _abort: (immediately: boolean) => void,
      _type?: string,
    ): Promise<void> => {
      // Interceptor runs before `gad`/`ccsr`/`worldbooksLoaded`. Do not abort host generation;
      // capture turn API mode and pre-resolve blocked worldbook entries for text-completion mode.
      if (this.disposed) return;
      const effectiveMode = this.resolveEffectiveMainApi();
      this.turnMainApi = effectiveMode;
      if (!this.turnBlockedKeysExplicit) {
        this.pendingBlockedWorldbookKeys = null;
      }

      if (
        effectiveMode === 'textgenerationwebui'
        && !this.turnBlockedKeysExplicit
        && this.resolveBlockedWorldbookEntries
      ) {
        try {
          const blocked = await this.resolveBlockedWorldbookEntries();
          if (this.disposed || this.hasTurnModeChanged()) return;
          this.pendingBlockedWorldbookKeys = blocked;
        } catch (error: unknown) {
          this.logger.warn(
            `[CompletionCompat] Failed to resolve blocked worldbook entries: ${errorMessage(error)}`,
          );
        }
      }
    };

    const targets: Record<string, unknown>[] = [];
    const win = this.getWindow();
    if (win) {
      targets.push(win);
    }

    if (typeof globalThis === 'object' && globalThis !== null) {
      const g = globalThis as Record<string, unknown>;
      if (!targets.includes(g)) {
        targets.push(g);
      }
    }

    for (const target of targets) {
      this.installedDescriptors.push(
        installGlobalProperty(target, COMPLETION_INTERCEPTOR_NAME, interceptor),
      );
    }
  }

  private subscribeEvents(): void {
    const dynamicTypes = readDynamicEventTypes(this.host, this.getWindow);
    const resolveName = (key: CompletionCompatEventKey): string => {
      const explicit = this.explicitEventTypes?.[key];
      if (typeof explicit === 'string' && explicit.length > 0) return explicit;
      const dynamic = dynamicTypes ? dynamicTypes[key] : undefined;
      if (typeof dynamic === 'string' && dynamic.length > 0) return dynamic;
      return COMPLETION_COMPAT_EVENT_NAMES[key];
    };

    const subscribe = (
      key: CompletionCompatEventKey,
      listener: (...args: unknown[]) => void,
      options?: HostEventSubscribeOptions,
    ): void => {
      const unsub = this.host.onHostEvent(resolveName(key), listener, options);
      this.unsubscribers.push(unsub);
    };

    subscribe('MAIN_API_CHANGED', (arg) => {
      this.handleMainApiChanged(arg);
    }, { priority: 'last' });
    subscribe('GENERATION_AFTER_COMMANDS', () => {
      this.handleGenerationAfterCommands();
    });
    subscribe('CHAT_COMPLETION_SETTINGS_READY', (request) => {
      this.handleChatCompletionSettingsReady(request);
    }, { priority: 'last' });
    subscribe('GENERATE_AFTER_DATA', (request) => {
      this.handleGenerateAfterData(request);
    }, { priority: 'last' });
    subscribe('WORLDINFO_ENTRIES_LOADED', (books) => {
      this.handleWorldInfoEntriesLoaded(books);
    }, { priority: 'last' });
  }

  private resolveEffectiveMainApi(): string | null {
    if (this.currentMainApi !== null) {
      return this.currentMainApi;
    }
    const ctx = readHostContext(this.getWindow());
    return ctx ? extractMainApiMode(ctx['mainApi'] ?? ctx['main_api']) : null;
  }

  private hasTurnModeChanged(): boolean {
    if (this.turnMainApi === null) return false;
    const current = this.resolveEffectiveMainApi();
    return current !== null && current !== this.turnMainApi;
  }

  private handleMainApiChanged(arg: unknown): void {
    if (this.disposed) return;
    const previous = this.currentMainApi;
    let next = extractMainApiMode(arg);
    if (!next) {
      const ctx = readHostContext(this.getWindow());
      next = ctx ? extractMainApiMode(ctx['mainApi'] ?? ctx['main_api']) : null;
    }
    if (!next) return;
    this.currentMainApi = next;
    if (previous !== null && previous !== next) {
      if (!this.turnBlockedKeysExplicit) {
        this.pendingBlockedWorldbookKeys = null;
      }
    }
  }

  private handleGenerationAfterCommands(): void {
    if (this.disposed) return;
    this.evalContext = new TemplateEvalContext();
    this.turnMainApi = this.resolveEffectiveMainApi();
    if (!this.turnBlockedKeysExplicit) {
      this.pendingBlockedWorldbookKeys = null;
    }
  }

  private isChatCompletionMode(): boolean {
    const api = this.resolveEffectiveMainApi();
    if (api !== null) {
      return api === 'openai';
    }
    return true;
  }

  private handleWorldInfoEntriesLoaded(books: unknown): void {
    if (this.disposed || !isRecord(books)) return;
    if (this.hasTurnModeChanged()) return;

    const api = this.resolveEffectiveMainApi();
    let blocked = this.pendingBlockedWorldbookKeys;
    if (
      (!blocked || blocked.size === 0)
      && api === 'textgenerationwebui'
      && this.resolveBlockedWorldbookEntries
    ) {
      try {
        const result = this.resolveBlockedWorldbookEntries();
        if (!isPromiseLike(result)) {
          blocked = result;
        }
      } catch (error: unknown) {
        this.logger.warn(
          `[CompletionCompat] Failed to resolve blocked worldbook entries: ${errorMessage(error)}`,
        );
        return;
      }
    }
    if (!blocked || blocked.size === 0) return;
    if (api !== 'textgenerationwebui' && api !== 'openai' && api !== null) return;

    const payload = books as LoadedWorldbooksPayload;
    for (const entries of [
      payload.globalLore,
      payload.characterLore,
      payload.chatLore,
      payload.personaLore,
    ]) {
      if (!Array.isArray(entries)) continue;
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i];
        if (!isRecord(entry)) continue;
        const key = buildWorldbookBlockKey(entry);
        if (key !== null && blocked.has(key)) {
          entries.splice(i, 1);
        }
      }
    }
  }

  private handleChatCompletionSettingsReady(request: unknown): void {
    if (this.disposed || !isRecord(request)) return;
    if (this.hasTurnModeChanged()) return;
    if (!this.isChatCompletionMode()) return;

    const messages = request['messages'];
    if (!Array.isArray(messages)) return;

    if (this.pendingTurnPromptInjection) {
      const injection = this.pendingTurnPromptInjection;
      this.pendingTurnPromptInjection = null;
      const alreadyPresent = messages.some(
        (m) => isRecord(m) && typeof m['content'] === 'string' && m['content'].includes(injection),
      );
      if (!alreadyPresent) {
        let insertIndex = messages.length;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const candidate = messages[i];
          if (isRecord(candidate) && candidate['role'] === 'user') {
            insertIndex = i;
            break;
          }
        }
        messages.splice(insertIndex, 0, { role: 'system', content: injection });
      }
    }

    for (const msg of messages) {
      if (!isRecord(msg)) continue;
      const content = msg['content'];
      if (typeof content !== 'string' || !hasTemplateSyntax(content)) continue;
      msg['content'] = this.evaluateText(content);
    }
  }

  private handleGenerateAfterData(request: unknown): void {
    if (this.disposed || !isRecord(request)) return;
    if (this.hasTurnModeChanged()) return;

    const prompt = request['prompt'];
    if (typeof prompt === 'string') {
      let nextPrompt = prompt;
      if (this.pendingTurnPromptInjection) {
        const injection = this.pendingTurnPromptInjection;
        this.pendingTurnPromptInjection = null;
        if (!nextPrompt.includes(injection)) {
          nextPrompt = nextPrompt.length > 0 ? `${nextPrompt}\n\n${injection}` : injection;
        }
      }
      // Non-OpenAI textgen modes (e.g. textgenerationwebui) deliver a single prompt string.
      if (hasTemplateSyntax(nextPrompt)) {
        nextPrompt = this.evaluateText(nextPrompt);
      }
      request['prompt'] = nextPrompt;
      return;
    }

    // When `prompt` is an array of messages in OpenAI mode, leave it untouched so
    // `CHAT_COMPLETION_SETTINGS_READY` handles evaluation without double-evaluating `<random>`.
  }

  private evaluateText(text: string): string {
    if (!text) return text;

    // Access settings to keep explicit DI contract active if host options are consulted later.
    void this.settings;

    const catalog = this.table.getCatalog() ?? undefined;
    const canReadSql = Boolean(
      this.sqliteEngine
      && this.sqliteEngine.isOpen
      && this.table.isSqlReadReady(),
    );
    const nameMapper = canReadSql
      ? (catalog ? NameMapper.fromCatalog(catalog) : new NameMapper())
      : undefined;

    let output = text;

    try {
      if (canReadSql && this.sqliteEngine && nameMapper && (output.includes('{[db.') || output.includes('{[sql '))) {
        output = evaluateDbSqlVariables(output, {
          engine: this.sqliteEngine,
          nameMapper,
          ctx: this.evalContext,
          logger: this.logger,
        });
      }

      if (output.includes('<') || output.includes('$')) {
        output = evaluateNumericTags(output, this.evalContext, this.rng, {
          catalog,
          logger: this.logger,
        });
      }

      if (output.includes('[if') || output.includes('<if')) {
        output = evaluateIfBlocks(output, {
          catalog,
          ctx: this.evalContext,
          engine: canReadSql ? this.sqliteEngine : undefined,
          nameMapper,
          logger: this.logger,
        });
      }
    } catch (error: unknown) {
      this.logger.warn(`[CompletionCompat] Template evaluation failed: ${errorMessage(error)}`);
      return text;
    }

    return output;
  }
}
