/**
 * Generate interceptor powering `globalThis.unbirthDBPrepareCompletion`
 * (the manifest `generate_interceptor` hook).
 *
 * Two entry points share one implementation:
 *  - `interceptor(payload, options)`: inspects/mutates a completion prompt
 *    payload (`prompt` / `messages` / `chat`) after running plot tasks or
 *    standalone decision recall.
 *  - `prepareCompletion(chat, budget, abort, type)`: exact host 4-arg hook
 *    signature; runs the same planning on the chat array and delegates to the
 *    optional completion-compat port.
 *
 * Every path swallows unexpected errors and reports via `onWarning`, and
 * stop-send paths call the host abort callback with `immediate = true`.
 */

import { normalizeDecisionRecallSettings } from '../../core/defaults/decision';
import type {
  DecisionRecallCandidate,
  DecisionRecallConfig,
  DecisionRecallResult,
  PlotPresetBinding,
  PlotSkipReason,
} from '../../core/types/plot';
import { logWarn } from '../../core/utils';
import {
  buildDecisionRecallFinalMessage,
  describeDecisionRecallWarning,
  runDecisionRecall,
} from './decision-recall';
import type {
  DecisionRecallDeps,
  DecisionRecallRunOptions,
  DecisionRecallSourcePort,
} from './decision-recall';
import { executePlotTasks } from './plot-service';
import type {
  AiCompletionPort,
  ExecutePlotTasksOptions,
  PlotExecutionOutcome,
  PlotPromptContext,
  PlotSettingsLike,
} from './plot-service';

export interface GeneratePromptPayload {
  prompt?: string;
  negative_prompt?: string;
  messages?: Array<Record<string, unknown>>;
  chat?: Array<Record<string, unknown>>;
  type?: string;
  dryRun?: boolean;
  skipPlot?: boolean;
  skipRecall?: boolean;
  [key: string]: unknown;
}

export type GenerateInterceptorSkipReason =
  | PlotSkipReason
  | 'flight_mode'
  | 'dry_run'
  | 'quiet'
  | 'aborted'
  | 'scope_changed'
  | 'decision_recall'
  | 'blocked'
  | 'empty';

export interface GenerateInterceptorOutcome {
  applied: boolean;
  skipped: boolean;
  reason?: GenerateInterceptorSkipReason;
  aborted?: boolean;
  manual?: boolean;
  blocked?: boolean;
  stopSend?: boolean;
  apiRetriesExhausted?: boolean;
  finalMessage?: string | null;
  restoreText?: string;
  errorMessage?: string;
  recallResult?: DecisionRecallResult;
  plotResult?: PlotExecutionOutcome;
}

export interface GenerateInterceptorOptions {
  dryRun?: boolean;
  type?: string;
  skipPlot?: boolean;
  skipRecall?: boolean;
  skip?: boolean;
  signal?: AbortSignal | null;
  isCurrent?: () => boolean;
  userInput?: string;
  chatId?: string;
  isolationKey?: string;
  existingMessageIndex?: number;
  existingPlotTarget?: unknown;
  plotHistoryBoundary?: number;
  hasExistingUserMessage?: boolean;
}

export interface GenerateInterceptorDeps {
  getPlotSettings?: () => PlotSettingsLike | null | undefined;
  getPlotBindings?: () => Record<string, PlotPresetBinding> | null | undefined;
  getDecisionRecallSettings?: () => Partial<DecisionRecallConfig> | null | undefined;
  getChatId?: () => string;
  getIsolationKey?: () => string;
  isFlightModeActive?: (isolationKey: string) => boolean;
  getPlotContext?: () => Partial<PlotPromptContext> | null | undefined;
  getUserInput?: (payload: GeneratePromptPayload) => string | undefined;
  getDecisionRecallSource?: () => DecisionRecallSourcePort | undefined;
  getDecisionRecallCandidates?: () => readonly DecisionRecallCandidate[] | undefined;
  decisionRecallDeps?: DecisionRecallDeps;
  ai?: AiCompletionPort | null;
  onWarning?: (message: string) => void;
  abort?: (immediate?: boolean) => void;
  shouldSkipPlot?: (type: string | undefined, payload: GeneratePromptPayload) => boolean;
  /** Completion-compat port (worldbook approvals / prompt template / token budget). */
  prepareCompletion?: (chat: unknown, budget: number, abort: (immediate: boolean) => void, type: string) => Promise<void> | void;
}

export interface GenerateInterceptor {
  (payload: GeneratePromptPayload, options?: GenerateInterceptorOptions): Promise<GenerateInterceptorOutcome>;
  prepareCompletion(
    chat: unknown,
    budget: number,
    abort: (immediate: boolean) => void,
    type: string,
  ): Promise<void>;
  install(): () => void;
  uninstall(): void;
  readonly installed: boolean;
}

interface PayloadTarget {
  kind: 'chatUser' | 'message' | 'prompt' | 'none';
  record?: Record<string, unknown>;
  userInput: string;
  hasExistingUserMessage: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message ? message : String(error ?? '未知错误');
}

function safeWarn(deps: GenerateInterceptorDeps, message: string): void {
  try {
    deps.onWarning?.(message);
  } catch {
    // Warning delivery must not break interception.
  }
}

function signalHostStop(deps: GenerateInterceptorDeps, extraAbort?: ((immediate: boolean) => void) | null): void {
  try {
    deps.abort?.(true);
  } catch {
    // Host abort callbacks may throw when generation is already idle.
  }
  if (extraAbort) {
    try {
      extraAbort(true);
    } catch {
      // Ignore duplicate abort failures.
    }
  }
}

function messageText(record: Record<string, unknown>): string {
  if (typeof record.content === 'string') return record.content;
  if (typeof record.mes === 'string') return record.mes;
  return '';
}

function isUserMessageRecord(record: Record<string, unknown>): boolean {
  if (record.is_user === true) return true;
  if (record.is_user === false) return false;
  const role = String(record.role ?? '').trim().toLowerCase();
  return role === 'user';
}

function canUseAsUserTargetFallback(record: Record<string, unknown>): boolean {
  if (record.is_user === false) return false;
  const role = String(record.role ?? '').trim().toLowerCase();
  return role !== 'assistant' && role !== 'system' && role !== 'tool';
}

function resolvePayloadTarget(
  payload: GeneratePromptPayload,
  options: GenerateInterceptorOptions,
  deps: GenerateInterceptorDeps,
): PayloadTarget {
  let kind: PayloadTarget['kind'] = 'none';
  let record: Record<string, unknown> | undefined;
  let extracted = '';
  if (Array.isArray(payload.chat) && payload.chat.length > 0) {
    const chat = payload.chat;
    for (let index = chat.length - 1; index >= 0; index -= 1) {
      const candidate = chat[index];
      if (!isRecord(candidate) || !isUserMessageRecord(candidate)) continue;
      record = candidate;
      kind = 'chatUser';
      extracted = messageText(candidate);
      break;
    }
    if (kind === 'none') {
      const last = chat[chat.length - 1];
      if (isRecord(last) && canUseAsUserTargetFallback(last)) {
        kind = 'chatUser';
        record = last;
        extracted = messageText(last);
      }
    }
  } else if (Array.isArray(payload.messages) && payload.messages.length > 0) {
    const messages = payload.messages;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const candidate = messages[index];
      if (!isRecord(candidate) || !isUserMessageRecord(candidate)) continue;
      record = candidate;
      kind = 'message';
      extracted = messageText(candidate);
      break;
    }
    if (kind === 'none') {
      const last = messages[messages.length - 1];
      if (isRecord(last) && canUseAsUserTargetFallback(last)) {
        kind = 'message';
        record = last;
        extracted = messageText(last);
      }
    }
  } else if (typeof payload.prompt === 'string') {
    kind = 'prompt';
    extracted = payload.prompt;
  }

  const override = options.userInput ?? deps.getUserInput?.(payload);
  const userInput = typeof override === 'string' ? override : extracted;
  const hasExistingUserMessage = options.hasExistingUserMessage
    ?? (kind === 'chatUser' || kind === 'message');
  return { kind, record, userInput, hasExistingUserMessage };
}

function applyFinalMessageToPayload(
  payload: GeneratePromptPayload,
  target: PayloadTarget,
  finalMessage: string,
): boolean {
  let mutated = false;
  if (typeof payload.prompt === 'string') {
    payload.prompt = finalMessage;
    mutated = true;
  }
  if (target.kind === 'message' && target.record) {
    target.record.content = finalMessage;
    mutated = true;
  }
  if (target.kind === 'chatUser' && target.record) {
    target.record.mes = finalMessage;
    mutated = true;
  }
  if (target.kind === 'prompt') {
    payload.prompt = finalMessage;
    mutated = true;
  }
  if (!mutated && payload.prompt === undefined && !Array.isArray(payload.messages) && !Array.isArray(payload.chat)) {
    payload.prompt = finalMessage;
    mutated = true;
  }
  return mutated;
}

function abortOutcome(
  deps: GenerateInterceptorDeps,
  userInput: string,
  errorMessage?: string,
  extra?: Partial<GenerateInterceptorOutcome>,
): GenerateInterceptorOutcome {
  signalHostStop(deps);
  return {
    applied: false,
    skipped: true,
    aborted: true,
    manual: true,
    stopSend: true,
    restoreText: userInput,
    reason: 'aborted',
    ...(errorMessage ? { errorMessage } : {}),
    ...extra,
  };
}

async function runStandaloneRecall(
  payload: GeneratePromptPayload,
  target: PayloadTarget,
  options: GenerateInterceptorOptions,
  deps: GenerateInterceptorDeps,
  settings: ReturnType<typeof normalizeDecisionRecallSettings>,
  userInput: string,
): Promise<GenerateInterceptorOutcome> {
  if (options.skip || options.skipRecall || payload.skipRecall === true) {
    return { applied: false, skipped: true, reason: 'decision_recall' };
  }
  const candidates = deps.getDecisionRecallCandidates?.();
  const source = deps.getDecisionRecallSource?.();
  const runOptions: DecisionRecallRunOptions = {
    userInput,
    settings,
    signal: options.signal ?? null,
    ...(Array.isArray(candidates) ? { candidates } : {}),
    ...(source ? { source } : {}),
  };
  const result = await runDecisionRecall(runOptions, deps.decisionRecallDeps ?? {});
  if (result.status === 'aborted' || options.signal?.aborted) {
    return abortOutcome(deps, userInput, undefined, { recallResult: result });
  }
  if (result.status === 'skipped') {
    safeWarn(deps, result.message);
    return {
      applied: false,
      skipped: true,
      reason: 'no_match',
      errorMessage: result.message,
      recallResult: result,
    };
  }
  const warning = describeDecisionRecallWarning(result);
  if (warning) safeWarn(deps, warning);
  const codes = result.selected.map((row) => row.indexCode);
  if (codes.length === 0) {
    return { applied: false, skipped: true, reason: 'no_match', recallResult: result };
  }
  if (options.isCurrent && options.isCurrent() === false) {
    return { applied: false, skipped: true, reason: 'scope_changed', recallResult: result };
  }
  const finalMessage = buildDecisionRecallFinalMessage(settings.directive, userInput, codes);
  const applied = applyFinalMessageToPayload(payload, target, finalMessage);
  if (!applied) {
    return { applied: false, skipped: true, reason: 'no_match', finalMessage, recallResult: result };
  }
  return {
    applied,
    skipped: false,
    reason: 'decision_recall',
    finalMessage,
    recallResult: result,
  };
}

async function runPlotFlow(
  payload: GeneratePromptPayload,
  target: PayloadTarget,
  options: GenerateInterceptorOptions,
  deps: GenerateInterceptorDeps,
  userInput: string,
  decisionRecallSettings: Partial<DecisionRecallConfig> | null,
): Promise<GenerateInterceptorOutcome> {
  if (options.skip || options.skipPlot || payload.skipPlot === true) {
    return { applied: false, skipped: true, reason: 'disabled' };
  }
  const type = options.type ?? payload.type;
  if (deps.shouldSkipPlot?.(type, payload)) {
    return { applied: false, skipped: true, reason: 'disabled' };
  }
  const plotSettings = deps.getPlotSettings?.();
  if (!plotSettings || plotSettings.enabled === false) {
    return { applied: false, skipped: true, reason: 'disabled' };
  }
  const plotContext = deps.getPlotContext?.() ?? {};
  const candidates = deps.getDecisionRecallCandidates?.();
  const executeOptions: ExecutePlotTasksOptions = {
    plotSettings,
    chatId: options.chatId ?? deps.getChatId?.(),
    bindings: deps.getPlotBindings?.(),
    userInput,
    context: { ...plotContext, userMessage: userInput },
    hasExistingUserMessage: target.hasExistingUserMessage,
    isCurrent: options.isCurrent,
    signal: options.signal ?? null,
    ai: deps.ai ?? null,
    decisionRecallSettings,
    decisionRecallDeps: deps.decisionRecallDeps,
    decisionRecallSource: deps.getDecisionRecallSource?.(),
    ...(Array.isArray(candidates) ? { decisionRecallOptions: { candidates } } : {}),
    reportWarning: deps.onWarning,
  };

  let plotResult: PlotExecutionOutcome;
  try {
    plotResult = await executePlotTasks(executeOptions);
  } catch (error) {
    const message = errorMessageOf(error);
    logWarn('[剧情推进] 发送拦截器执行异常:', error);
    safeWarn(deps, message);
    return {
      applied: false,
      skipped: true,
      blocked: true,
      stopSend: true,
      reason: 'blocked',
      errorMessage: message,
    };
  }

  if (plotResult.aborted) {
    return abortOutcome(deps, plotResult.restoreText ?? userInput, plotResult.errorMessage, { plotResult });
  }
  if (plotResult.errorType === 'scope_changed' || plotResult.scopeChanged) {
    return { applied: false, skipped: true, reason: 'scope_changed', plotResult };
  }
  if (plotResult.skipped && (plotResult.reason === 'no_tasks' || plotResult.reason === 'disabled')) {
    return { applied: false, skipped: true, reason: plotResult.reason, plotResult };
  }
  if (!plotResult.success) {
    if (plotResult.reason === 'no_tasks' || plotResult.errorType === 'no_tasks') {
      return { applied: false, skipped: true, reason: 'no_tasks', plotResult };
    }
    const message = plotResult.errorMessage || '剧情规划失败，已停止本轮发送。';
    safeWarn(deps, message);
    signalHostStop(deps);
    return {
      applied: false,
      skipped: true,
      blocked: true,
      stopSend: true,
      apiRetriesExhausted: plotResult.apiRetriesExhausted === true,
      reason: 'blocked',
      errorMessage: message,
      plotResult,
    };
  }
  if (plotResult.finalMessage == null || !plotResult.finalMessage.trim()) {
    return { applied: false, skipped: true, reason: 'no_match', plotResult };
  }
  if (options.signal?.aborted) {
    return abortOutcome(deps, plotResult.restoreText ?? userInput, undefined, { plotResult });
  }
  if (options.isCurrent && options.isCurrent() === false) {
    return { applied: false, skipped: true, reason: 'scope_changed', plotResult };
  }
  const applied = applyFinalMessageToPayload(payload, target, plotResult.finalMessage);
  if (!applied) {
    return { applied: false, skipped: true, reason: 'no_match', finalMessage: plotResult.finalMessage, plotResult };
  }
  return { applied, skipped: false, finalMessage: plotResult.finalMessage, plotResult };
}

async function runInterceptor(
  payload: GeneratePromptPayload,
  options: GenerateInterceptorOptions,
  deps: GenerateInterceptorDeps,
): Promise<GenerateInterceptorOutcome> {
  const safePayload: GeneratePromptPayload = isRecord(payload) ? payload : {};
  const type = String(options.type ?? safePayload.type ?? '').trim();
  const dryRun = options.dryRun === true || safePayload.dryRun === true;
  if (dryRun) return { applied: false, skipped: true, reason: 'dry_run' };
  if (type.toLowerCase() === 'quiet') return { applied: false, skipped: true, reason: 'quiet' };

  const target = resolvePayloadTarget(safePayload, options, deps);
  const userInput = target.userInput;
  if (options.signal?.aborted) return abortOutcome(deps, userInput, '本轮已停止。');
  if (options.isCurrent && options.isCurrent() === false) {
    return { applied: false, skipped: true, reason: 'scope_changed' };
  }

  const isolationKey = options.isolationKey
    ?? deps.getIsolationKey?.()
    ?? '';
  if (deps.isFlightModeActive?.(isolationKey)) {
    return { applied: false, skipped: true, reason: 'flight_mode' };
  }

  const rawRecall = deps.getDecisionRecallSettings?.() ?? null;
  const recallSettings = rawRecall ? normalizeDecisionRecallSettings(rawRecall) : null;
  const standaloneActive = recallSettings?.enabled === true && recallSettings.mode === 'standalone';
  if (standaloneActive && recallSettings) {
    return runStandaloneRecall(safePayload, target, options, deps, recallSettings, userInput);
  }
  return runPlotFlow(safePayload, target, options, deps, userInput, rawRecall);
}

export function createGenerateInterceptor(deps: GenerateInterceptorDeps = {}): GenerateInterceptor {
  let installed = false;
  let previousGlobal: unknown;
  const globalObject = globalThis as Record<string, unknown>;

  const interceptor = (async (
    payload: GeneratePromptPayload,
    options: GenerateInterceptorOptions = {},
  ): Promise<GenerateInterceptorOutcome> => {
    try {
      return await runInterceptor(payload, options, deps);
    } catch (error) {
      const message = errorMessageOf(error);
      logWarn('[发送拦截] 处理异常，继续宿主发送:', error);
      safeWarn(deps, message);
      return { applied: false, skipped: true, errorMessage: message };
    }
  }) as GenerateInterceptor;

  const prepareCompletion = async (
    chat: unknown,
    budget: number,
    abort: (immediate: boolean) => void,
    type: string,
  ): Promise<void> => {
    try {
      const payload: GeneratePromptPayload = {
        ...(Array.isArray(chat) ? { chat: chat as Array<Record<string, unknown>> } : {}),
        type,
      };
      const outcome = await interceptor(payload, {
        type,
        isCurrent: () => true,
        hasExistingUserMessage: true,
      });
      if (outcome.stopSend) {
        signalHostStop(deps, abort);
        return;
      }
      await deps.prepareCompletion?.(chat, budget, abort, type);
    } catch (error) {
      safeWarn(deps, errorMessageOf(error));
      logWarn('[发送拦截] 宿主补全钩子处理异常:', error);
    }
  };

  let uninstallFn: (() => void) | null = null;
  Object.assign(interceptor, {
    prepareCompletion,
    install(): () => void {
      if (installed) return uninstallFn ?? (() => undefined);
      previousGlobal = globalObject.unbirthDBPrepareCompletion;
      globalObject.unbirthDBPrepareCompletion = prepareCompletion;
      installed = true;
      uninstallFn = () => { interceptor.uninstall(); };
      return uninstallFn;
    },
    uninstall(): void {
      if (!installed) return;
      if (globalObject.unbirthDBPrepareCompletion === prepareCompletion) {
        if (previousGlobal === undefined) delete globalObject.unbirthDBPrepareCompletion;
        else globalObject.unbirthDBPrepareCompletion = previousGlobal;
      }
      installed = false;
      uninstallFn = null;
      previousGlobal = undefined;
    },
  });
  Object.defineProperty(interceptor, 'installed', {
    get: () => installed,
    enumerable: true,
  });
  return interceptor;
}

/** Installs the interceptor as `globalThis.unbirthDBPrepareCompletion` and returns an uninstaller. */
export function installGenerateInterceptor(deps: GenerateInterceptorDeps = {}): () => void {
  return createGenerateInterceptor(deps).install();
}
