/**
 * app/runtime/completion-compat.ts — Generation interceptor & template-variable
 * completion compatibility controller supporting both chat-completion (`openai`)
 * and text-completion (`textgenerationwebui`, etc.) modes without double-evaluation.
 *
 * - Gates template expansion on `promptTemplateSettings.enabled === true`.
 * - Supports multimodal message arrays (`part.type === 'text'`).
 * - Expands `negative_prompt` & checks context budget via `host.getTokenCountAsync`.
 * - Supports `GROUP_WRAPPER_STARTED`/`GROUP_WRAPPER_FINISHED` batch approval reuse
 *   and `MAIN_API_CHANGED` abort/notify.
 * - Fail-closed `worldbooksFiltered` check when Agent worldbook control is enabled.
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
  GROUP_WRAPPER_STARTED: 'group_wrapper_started',
  GROUP_WRAPPER_FINISHED: 'group_wrapper_finished',
  GENERATION_AFTER_COMMANDS: 'generation_after_commands',
  CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
  GENERATE_AFTER_DATA: 'generate_after_data',
  WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded',
} as const;

export type CompletionCompatEventKey = keyof typeof COMPLETION_COMPAT_EVENT_NAMES;

const MODE_CHANGE_NOTICE = '正文补全模式已切换，本轮发送将停止。输入会保留，可重试本轮。';
const WORLDBOOK_CONFIRMATION_NOTICE = '未能确认本轮世界书放行范围。这次发送已停止，请重试。';
const BUDGET_OVERFLOW_NOTICE = '展开数据库提示词后超出当前模型的上下文上限。这次发送已停止，请缩短提示词或调大上下文后重试。';
const BACKENDS_WITHOUT_NEGATIVE_PROMPT: ReadonlySet<string> = new Set([
  'generic',
  'vllm',
  'featherless',
  'infermaticai',
  'togetherai',
  'openrouter',
  'ollama',
]);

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
  readonly resolveBlockedWorldbookEntries?: BlockedWorldbookEntriesResolver;
  readonly isAgentControlEnabled?: () => boolean;
  readonly onNotify?: (message: string) => void;
  readonly onStop?: (message: string) => void;
}

interface InstalledGlobalDescriptor {
  readonly target: Record<string, unknown>;
  readonly name: string;
  readonly hadOwnProperty: boolean;
  readonly previousDescriptor: PropertyDescriptor | undefined;
}

interface GroupBatchState {
  readonly id: unknown;
  readonly trigger: string | undefined;
  readonly mode: string;
  modeChanged: boolean;
  stopped: boolean;
  blockedKeys: ReadonlySet<string> | null;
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
  private readonly isAgentControlEnabled: (() => boolean) | undefined;
  private readonly onNotify: ((message: string) => void) | undefined;
  private readonly onStop: ((message: string) => void) | undefined;

  private installedDescriptors: InstalledGlobalDescriptor[] = [];
  private unsubscribers: Array<() => void> = [];
  private evalContext = new TemplateEvalContext();
  private currentMainApi: string | null = null;
  private turnMainApi: string | null = null;
  private turnBudget = 0;
  private pendingTurnPromptInjection: string | null = null;
  private pendingBlockedWorldbookKeys: ReadonlySet<string> | null = null;
  private turnBlockedKeysExplicit = false;
  private worldbooksFiltered = true;
  private groupBatch: GroupBatchState | null = null;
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
    this.isAgentControlEnabled = options.isAgentControlEnabled;
    this.onNotify = options.onNotify;
    this.onStop = options.onStop;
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
    this.turnBudget = 0;
    this.pendingTurnPromptInjection = null;
    this.pendingBlockedWorldbookKeys = null;
    this.turnBlockedKeysExplicit = false;
    this.worldbooksFiltered = true;
    this.groupBatch = null;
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
    this.worldbooksFiltered = keys.size === 0;
  }

  clearTurnInjections(): void {
    this.pendingTurnPromptInjection = null;
    this.pendingBlockedWorldbookKeys = null;
    this.turnBlockedKeysExplicit = false;
    this.worldbooksFiltered = true;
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

  private isPromptTemplateEnabled(): boolean {
    if (typeof this.settings?.getActiveProfile !== 'function') return true;
    const sections = this.settings.getActiveProfile().sections;
    const raw = sections['promptTemplateSettings'];
    if (!isRecord(raw)) return true;
    return raw['enabled'] !== false;
  }

  private isAgentModeActive(): boolean {
    if (this.isAgentControlEnabled) {
      return this.isAgentControlEnabled();
    }
    if (typeof this.settings?.getActiveProfile !== 'function') return false;
    const section = this.settings.getActiveProfile().sections['agentWorldbookControl'];
    if (section === 'agent') return true;
    if (isRecord(section) && section['mode'] === 'agent') return true;
    return false;
  }

  private stopGenerationWithNotice(message: string, abort?: (immediately: boolean) => void): void {
    if (this.groupBatch) {
      this.groupBatch.stopped = true;
    }
    abort?.(true);
    this.host.stopGeneration();
    this.onNotify?.(message);
    this.onStop?.(message);
  }

  private installInterceptor(): void {
    const interceptor: GenerateInterceptorFn = async (
      _chat: unknown[],
      contextSize: number,
      abort: (immediately: boolean) => void,
      _type?: string,
    ): Promise<void> => {
      if (this.disposed) return;
      if (this.groupBatch?.stopped) {
        abort(true);
        return;
      }

      const effectiveMode = this.resolveEffectiveMainApi();
      this.turnMainApi = effectiveMode;
      this.turnBudget = Number.isFinite(contextSize) && contextSize > 0 ? contextSize : 0;

      if (this.hasTurnModeChanged()) {
        this.stopGenerationWithNotice(MODE_CHANGE_NOTICE, abort);
        return;
      }

      const agentActive = this.isAgentModeActive();
      if (!this.turnBlockedKeysExplicit && this.groupBatch?.blockedKeys) {
        this.pendingBlockedWorldbookKeys = this.groupBatch.blockedKeys;
        this.worldbooksFiltered = this.groupBatch.blockedKeys.size === 0;
        return;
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
          if (this.groupBatch) {
            this.groupBatch.blockedKeys = blocked;
          }
          if (agentActive && blocked.size > 0) {
            const eventTypes = readDynamicEventTypes(this.host, this.getWindow);
            const hasWorldinfoEvent = Boolean(
              this.explicitEventTypes?.['WORLDINFO_ENTRIES_LOADED']
              || eventTypes?.['WORLDINFO_ENTRIES_LOADED'],
            );
            this.worldbooksFiltered = !hasWorldinfoEvent ? false : false;
            if (!hasWorldinfoEvent) {
              this.stopGenerationWithNotice(WORLDBOOK_CONFIRMATION_NOTICE, abort);
              return;
            }
          } else {
            this.worldbooksFiltered = blocked.size === 0;
          }
        } catch (error: unknown) {
          this.logger.warn(
            `[CompletionCompat] Failed to resolve blocked worldbook entries: ${errorMessage(error)}`,
          );
          if (agentActive) {
            this.worldbooksFiltered = false;
            this.stopGenerationWithNotice(WORLDBOOK_CONFIRMATION_NOTICE, abort);
          }
          return;
        }
      } else if (agentActive && effectiveMode === 'textgenerationwebui' && !this.turnBlockedKeysExplicit) {
        // Fail-closed: Agent enabled in text-completion mode with no resolver.
        this.worldbooksFiltered = false;
        this.stopGenerationWithNotice(WORLDBOOK_CONFIRMATION_NOTICE, abort);
        return;
      } else if (this.pendingBlockedWorldbookKeys && this.pendingBlockedWorldbookKeys.size > 0) {
        this.worldbooksFiltered = false;
      } else {
        this.worldbooksFiltered = true;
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
      listener: (...args: unknown[]) => void | Promise<void> | unknown,
      options?: HostEventSubscribeOptions,
    ): void => {
      const unsub = this.host.onHostEvent(resolveName(key), listener, options);
      this.unsubscribers.push(unsub);
    };

    subscribe('MAIN_API_CHANGED', (arg) => {
      this.handleMainApiChanged(arg);
    }, { priority: 'last' });
    subscribe('GROUP_WRAPPER_STARTED', (payload) => {
      this.handleGroupWrapperStarted(payload);
    }, { priority: 'last' });
    subscribe('GROUP_WRAPPER_FINISHED', (payload) => {
      this.handleGroupWrapperFinished(payload);
    }, { priority: 'last' });
    subscribe('GENERATION_AFTER_COMMANDS', () => {
      this.handleGenerationAfterCommands();
    });
    subscribe('CHAT_COMPLETION_SETTINGS_READY', (request) => {
      this.handleChatCompletionSettingsReady(request);
    }, { priority: 'last' });
    subscribe('GENERATE_AFTER_DATA', (request) => {
      return this.handleGenerateAfterData(request);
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
    if (this.groupBatch && next !== this.groupBatch.mode) {
      this.groupBatch.modeChanged = true;
    }
    if (previous !== null && previous !== next) {
      if (!this.turnBlockedKeysExplicit) {
        this.pendingBlockedWorldbookKeys = null;
      }
      if (this.turnMainApi !== null && this.turnMainApi !== next) {
        this.stopGenerationWithNotice(MODE_CHANGE_NOTICE);
      }
    }
  }

  private handleGroupWrapperStarted(payload: unknown): void {
    if (this.disposed) return;
    const rec = isRecord(payload) ? payload : {};
    if (rec['type'] === 'quiet') return;
    const mode = this.resolveEffectiveMainApi();
    if (mode !== 'openai' && mode !== 'textgenerationwebui') return;
    const ctx = readHostContext(this.getWindow());
    this.groupBatch = {
      id: rec['selected_group'] ?? ctx?.['groupId'],
      trigger: typeof rec['type'] === 'string' ? rec['type'] : undefined,
      mode,
      modeChanged: false,
      stopped: false,
      blockedKeys: this.pendingBlockedWorldbookKeys ? new Set(this.pendingBlockedWorldbookKeys) : null,
    };
  }

  private handleGroupWrapperFinished(payload: unknown): void {
    if (this.disposed || !this.groupBatch) return;
    const rec = isRecord(payload) ? payload : {};
    const ctx = readHostContext(this.getWindow());
    const id = rec['selected_group'] ?? ctx?.['groupId'];
    if (id === this.groupBatch.id && rec['type'] === this.groupBatch.trigger) {
      this.groupBatch = null;
    }
  }

  private handleGenerationAfterCommands(): void {
    if (this.disposed) return;
    this.evalContext = new TemplateEvalContext();
    this.turnMainApi = this.resolveEffectiveMainApi();
    this.turnBudget = 0;
    if (!this.turnBlockedKeysExplicit) {
      this.pendingBlockedWorldbookKeys = this.groupBatch?.blockedKeys
        ? new Set(this.groupBatch.blockedKeys)
        : null;
    }
    this.worldbooksFiltered = !this.pendingBlockedWorldbookKeys || this.pendingBlockedWorldbookKeys.size === 0;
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
        if (result instanceof Set || (result !== null && typeof result === 'object' && 'has' in result)) {
          blocked = result as ReadonlySet<string>;
        }
      } catch (error: unknown) {
        this.logger.warn(
          `[CompletionCompat] Failed to resolve blocked worldbook entries: ${errorMessage(error)}`,
        );
        return;
      }
    }
    if (!blocked || blocked.size === 0) {
      this.worldbooksFiltered = true;
      return;
    }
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
    this.worldbooksFiltered = true;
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
        (m) => {
          if (!isRecord(m)) return false;
          const content = m['content'];
          if (typeof content === 'string') return content.includes(injection);
          if (Array.isArray(content)) {
            return content.some(
              part => isRecord(part) && part['type'] === 'text' && typeof part['text'] === 'string' && part['text'].includes(injection),
            );
          }
          return false;
        },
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

    if (!this.isPromptTemplateEnabled()) {
      return;
    }

    for (const msg of messages) {
      if (!isRecord(msg)) continue;
      const content = msg['content'];
      if (typeof content === 'string') {
        if (hasTemplateSyntax(content)) {
          msg['content'] = this.evaluateText(content);
        }
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (!isRecord(part) || part['type'] !== 'text') continue;
          const text = part['text'];
          if (typeof text === 'string' && hasTemplateSyntax(text)) {
            part['text'] = this.evaluateText(text);
          }
        }
      }
    }
  }

  private handleGenerateAfterData(request: unknown): void | Promise<void> {
    if (this.disposed || !isRecord(request)) return;
    if (this.hasTurnModeChanged()) {
      this.stopGenerationWithNotice(MODE_CHANGE_NOTICE);
      return;
    }
    if (this.isAgentModeActive() && !this.worldbooksFiltered) {
      this.stopGenerationWithNotice(WORLDBOOK_CONFIRMATION_NOTICE);
      return;
    }

    const prompt = request['prompt'];
    if (typeof prompt !== 'string') {
      // Array prompts in OpenAI mode are evaluated on `CHAT_COMPLETION_SETTINGS_READY`.
      return;
    }

    let nextPrompt = prompt;
    if (this.pendingTurnPromptInjection) {
      const injection = this.pendingTurnPromptInjection;
      this.pendingTurnPromptInjection = null;
      if (!nextPrompt.includes(injection)) {
        nextPrompt = nextPrompt.length > 0 ? `${nextPrompt}\n\n${injection}` : injection;
      }
    }

    const templateEnabled = this.isPromptTemplateEnabled();
    const expandedPrompt = templateEnabled && hasTemplateSyntax(nextPrompt)
      ? this.evaluateText(nextPrompt)
      : nextPrompt;

    const apiType = typeof request['api_type'] === 'string' ? request['api_type'].trim().toLowerCase() : '';
    const originalNegative = request['negative_prompt'];
    const shouldExpandNegative = templateEnabled
      && typeof originalNegative === 'string'
      && !BACKENDS_WITHOUT_NEGATIVE_PROMPT.has(apiType);
    const expandedNegative = shouldExpandNegative
      ? (originalNegative === prompt
          ? expandedPrompt
          : (hasTemplateSyntax(originalNegative) ? this.evaluateText(originalNegative) : originalNegative))
      : undefined;

    const needsBudgetCheck = templateEnabled
      && this.turnBudget > 0
      && typeof this.host.getTokenCountAsync === 'function'
      && (expandedPrompt !== prompt || (typeof originalNegative === 'string' && typeof expandedNegative === 'string' && expandedNegative !== originalNegative));

    if (!needsBudgetCheck) {
      request['prompt'] = expandedPrompt;
      if (expandedNegative !== undefined) {
        request['negative_prompt'] = expandedNegative;
      }
      return;
    }

    return (async (): Promise<void> => {
      const getTokenCount = this.host.getTokenCountAsync!;
      const pairs: Array<[unknown, unknown]> = [
        [prompt, expandedPrompt],
        [originalNegative, expandedNegative],
      ];
      for (const [original, expanded] of pairs) {
        if (typeof original !== 'string' || typeof expanded !== 'string' || expanded === original) {
          continue;
        }
        try {
          const expandedTokens = await getTokenCount(expanded);
          if (this.disposed) return;
          if (expandedTokens > this.turnBudget) {
            const originalTokens = await getTokenCount(original);
            if (this.disposed) return;
            if (expandedTokens > originalTokens) {
              this.stopGenerationWithNotice(BUDGET_OVERFLOW_NOTICE);
              return;
            }
          }
        } catch (error: unknown) {
          this.logger.warn(`[CompletionCompat] Token budget check failed: ${errorMessage(error)}`);
        }
      }

      request['prompt'] = expandedPrompt;
      if (expandedNegative !== undefined) {
        request['negative_prompt'] = expandedNegative;
      }
    })();
  }

  private evaluateText(text: string): string {
    if (!text) return text;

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
