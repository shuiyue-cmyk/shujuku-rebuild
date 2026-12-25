/**
 * ui-bridge/runtime-context.ts — Explicit bridge binding connecting the active
 * `UdbAppRuntime`, `UiLogBuffer`, and `UiSurfaceRegistry` to Vue/Pinia consumers.
 *
 * Provides clean lifecycle binding (`bindUiBridge` / `unbindUiBridge`),
 * fill-run-ended notification listeners, and typed settings section accessors.
 * Zero legacy imports, zero `any`.
 */

import type { UdbAppRuntime } from '../app/contracts';
import type { ChatMessageRecord, Logger } from '../core/contracts';
import { UiApiCallLogStore, type FinishApiCallLogPatch, type StartApiCallLogInput, type ApiCallLogPersistLimit } from './api-call-log-store';
import { UiSurfaceRegistry } from './host-surface';
import { UiLogBuffer, createUiLogger } from './log-buffer';
import type { ApiCallLogEntry } from './v3-extra-facades';

interface PendingSectionEntry {
  readonly seq: number;
  readonly value: unknown;
}

/**
 * Payload handed to the manual content-optimization Diff-review handler when
 * generation ends with auto-apply disabled (`!autoApply && !seamlessMode`).
 * Structurally mirrors `HostEventRouter`'s manual-review event so the app
 * bootstrap can forward it without an `any` shim.
 */
export interface ManualOptimizationReviewEvent {
  /** Index of the freshly generated AI floor awaiting review. */
  readonly floorIndex: number;
  /** The generated message (with concrete `mes` text) awaiting review. */
  readonly message: ChatMessageRecord & { readonly mes: string };
  /** Recent (pre-floor) context text captured for the review UI. */
  readonly recentContext: string;
  /** Whether the content-optimization settings ask to show a Diff. */
  readonly showDiff?: boolean;
  /** Original floor text before optimization (same as `message.mes` normally). */
  readonly originalContent?: string;
  /** Runs optimization for this floor without applying; resolves selected content. */
  readonly runOptimization?: () => Promise<string | null>;
}

/**
 * Strongly typed handler for manual optimization Diff review. Registered on
 * the UI bridge by the presentation layer (usually from the app bootstrap),
 * invoked by `notifyManualOptimizationReview`. May be async — the bridge
 * awaits handlers sequentially and isolates per-handler errors.
 */
export type ManualOptimizationReviewHandler = (
  event: ManualOptimizationReviewEvent,
) => void | Promise<void>;

export interface UiBridgeBinding {
  readonly runtime: UdbAppRuntime;
  readonly logBuffer: UiLogBuffer;
  readonly apiCallLogStore: UiApiCallLogStore;
  readonly surfaceRegistry: UiSurfaceRegistry;
  readonly fillRunEndedListeners: Set<() => void>;
  readonly continuationSessionListeners: Set<() => void>;
  readonly manualOptimizationReviewListeners: Set<ManualOptimizationReviewHandler>;
  readonly pendingSections: Map<string, PendingSectionEntry>;
  nextSectionSeq: number;
}

export interface BindUiBridgeOptions {
  readonly logBuffer?: UiLogBuffer;
  readonly apiCallLogStore?: UiApiCallLogStore;
  readonly surfaceRegistry?: UiSurfaceRegistry;
  /**
   * Manual content-optimization Diff-review handler, registered at bind time.
   * The app bootstrap should pass a forwarder that ultimately opens the
   * review UI, e.g. `(event) => { void notifyManualOptimizationReview(event); }`
   * is NOT needed here — subscribe via `onManualOptimizationReview` instead;
   * this option is sugar for the common single-handler bootstrap wiring.
   */
  readonly manualOptimizationReviewHandler?: ManualOptimizationReviewHandler;
}

let activeBinding: UiBridgeBinding | null = null;
let fallbackLogBuffer: UiLogBuffer | null = null;
let fallbackApiCallLogStore: UiApiCallLogStore | null = null;

/**
 * Binds an active `UdbAppRuntime` for UI components.
 * Replaces any previous binding cleanly without leaking listeners.
 */
export function bindUiBridge(
  runtime: UdbAppRuntime,
  options: BindUiBridgeOptions = {},
): UiBridgeBinding {
  const binding: UiBridgeBinding = {
    runtime,
    logBuffer: options.logBuffer ?? new UiLogBuffer(),
    apiCallLogStore: options.apiCallLogStore ?? new UiApiCallLogStore(),
    surfaceRegistry: options.surfaceRegistry ?? new UiSurfaceRegistry(),
    fillRunEndedListeners: new Set<() => void>(),
    continuationSessionListeners: new Set<() => void>(),
    manualOptimizationReviewListeners: new Set<ManualOptimizationReviewHandler>(
      options.manualOptimizationReviewHandler ? [options.manualOptimizationReviewHandler] : [],
    ),
    pendingSections: new Map<string, PendingSectionEntry>(),
    nextSectionSeq: 0,
  };
  activeBinding = binding;
  return binding;
}

/**
 * Returns the currently bound `UiBridgeBinding`, or `null` if unbound.
 */
export function getUiBridge(): UiBridgeBinding | null {
  return activeBinding;
}

/**
 * Returns the currently bound `UiBridgeBinding`, throwing when not yet bound.
 */
export function requireUiBridge(): UiBridgeBinding {
  if (!activeBinding) {
    throw new Error('UI bridge is not bound. Call bindUiBridge(runtime) before accessing runtime services.');
  }
  return activeBinding;
}

/**
 * Unbinds the active UI bridge and clears its transient UI listener set.
 */
export function unbindUiBridge(): void {
  if (activeBinding) {
    activeBinding.fillRunEndedListeners.clear();
    activeBinding.continuationSessionListeners.clear();
    activeBinding.manualOptimizationReviewListeners.clear();
    activeBinding.pendingSections.clear();
  }
  activeBinding = null;
}

/**
 * Subscribes a listener invoked when continuation session logs or running state change.
 */
export function onContinuationSessionChanged(listener: () => void): () => void {
  const binding = activeBinding;
  if (!binding) {
    return () => {};
  }
  binding.continuationSessionListeners.add(listener);
  return () => {
    binding.continuationSessionListeners.delete(listener);
  };
}

/**
 * Notifies all registered continuation session listeners.
 */
export function notifyContinuationSessionChanged(): void {
  const binding = activeBinding;
  if (!binding) return;
  for (const listener of [...binding.continuationSessionListeners]) {
    try {
      listener();
    } catch {
      // Isolate listener errors.
    }
  }
}

/**
 * Subscribes a listener invoked when a table-fill run completes
 * (e.g. `OpencodeGoUsage.vue` auto-refresh).
 */
export function onTableFillRunEnded(listener: () => void): () => void {
  const binding = activeBinding;
  if (!binding) {
    return () => {};
  }
  binding.fillRunEndedListeners.add(listener);
  return () => {
    binding.fillRunEndedListeners.delete(listener);
  };
}

/**
 * Notifies all registered table-fill completion listeners.
 * Errors from individual listeners are isolated and do not interrupt others.
 */
export function notifyTableFillRunEnded(): void {
  const binding = activeBinding;
  if (!binding) return;
  for (const listener of [...binding.fillRunEndedListeners]) {
    try {
      listener();
    } catch {
      // Isolate listener errors.
    }
  }
}

/**
 * Subscribes a manual content-optimization Diff-review handler. This is the
 * clean bridge hook for Wave-3 bootstrap / Wave-4 content-replace UI: the
 * app layer forwards generation-end events here instead of reaching for a
 * global mutable singleton. Returns an unsubscribe function.
 */
export function onManualOptimizationReview(
  handler: ManualOptimizationReviewHandler,
): () => void {
  const binding = activeBinding;
  if (!binding) {
    return () => {};
  }
  binding.manualOptimizationReviewListeners.add(handler);
  return () => {
    binding.manualOptimizationReviewListeners.delete(handler);
  };
}

/** True when at least one manual-optimization-review handler is registered. */
export function hasManualOptimizationReviewHandler(): boolean {
  return (activeBinding?.manualOptimizationReviewListeners.size ?? 0) > 0;
}

/**
 * Dispatches a manual-optimization-review event to all registered handlers.
 * Handlers run sequentially; a throwing/rejecting handler is logged and does
 * not prevent later handlers from running. Resolves `true` when at least one
 * handler was registered (the event is "handled" — the caller must NOT also
 * auto-apply), and `false` when nobody is listening so the caller can fall
 * back to a user-visible notice instead of silently doing nothing.
 */
export async function notifyManualOptimizationReview(
  event: ManualOptimizationReviewEvent,
): Promise<boolean> {
  const binding = activeBinding;
  if (!binding || binding.manualOptimizationReviewListeners.size === 0) {
    return false;
  }
  for (const handler of [...binding.manualOptimizationReviewListeners]) {
    try {
      await handler(event);
    } catch (error) {
      getUiLogger().warn('[ui-bridge] manual optimization review handler failed:', error);
    }
  }
  return true;
}

/**
 * Forwards a router-shaped manual-review payload (the exact object
 * `HostEventRouter` passes to its `onManualOptimizationReview` callback) to
 * the bridge handlers. Bootstrap wiring is a one-liner:
 * `onManualOptimizationReview: event => { void notifyManualOptimizationReview(event); }`.
 * Returns `false` when no handler is registered so bootstrap can surface a
 * notice instead of dropping the review request on the floor.
 */
export function dispatchManualOptimizationReview(
  event: ManualOptimizationReviewEvent,
): Promise<boolean> {
  return notifyManualOptimizationReview(event);
}

/**
 * Returns the bound `UiLogBuffer`, or an ephemeral fallback buffer for headless unit tests.
 */
export function getUiLogBuffer(): UiLogBuffer {
  if (activeBinding) {
    return activeBinding.logBuffer;
  }
  if (!fallbackLogBuffer) {
    fallbackLogBuffer = new UiLogBuffer();
  }
  return fallbackLogBuffer;
}

/**
 * Returns the bound `UiApiCallLogStore`, or an ephemeral fallback store for headless unit tests.
 */
export function getUiApiCallLogStore(): UiApiCallLogStore {
  if (activeBinding) {
    return activeBinding.apiCallLogStore;
  }
  if (!fallbackApiCallLogStore) {
    fallbackApiCallLogStore = new UiApiCallLogStore();
  }
  return fallbackApiCallLogStore;
}

export function startApiCallLog(input: StartApiCallLogInput): number {
  return getUiApiCallLogStore().start(input);
}

export function finishApiCallLog(id: number, patch: FinishApiCallLogPatch): void {
  getUiApiCallLogStore().finish(id, patch);
}

export function getApiCallLogs(): readonly ApiCallLogEntry[] {
  return getUiApiCallLogStore().getEntries();
}

export function clearApiCallLogs(): void {
  getUiApiCallLogStore().clear();
  activeBinding?.runtime.services.ai.clearCallLogs();
}

export function getApiCallLogPersistLimit(): ApiCallLogPersistLimit {
  return getUiApiCallLogStore().getPersistLimit();
}

export function setApiCallLogPersistLimit(limit: number): ApiCallLogPersistLimit {
  return getUiApiCallLogStore().setPersistLimit(limit);
}

export async function flushApiCallLogPersistence(): Promise<void> {
  getUiApiCallLogStore().flushPersistence();
}

/**
 * Returns a `Logger` backed by the active (or ephemeral fallback) `UiLogBuffer`.
 */
export function getUiLogger(): Logger {
  return createUiLogger(getUiLogBuffer());
}

/**
 * Returns the active chat ID, or `''` when unbound or no chat is open.
 */
export function getCurrentChatId(): string {
  const binding = activeBinding;
  if (!binding) return '';
  return binding.runtime.services.host.getChatId() ?? '';
}

/**
 * Reads a section from the active isolation profile's settings,
 * checking any in-flight optimistic write for that isolation profile first,
 * and returning `fallback` when unbound or when the section is undefined.
 */
export function readSectionFromSettings<T>(sectionKey: string, fallback: T): T {
  const binding = activeBinding;
  if (!binding) return fallback;
  const activeCode = binding.runtime.services.settings.getActiveIsolationCode();
  const cacheKey = `${activeCode}::${sectionKey}`;
  const pending = binding.pendingSections.get(cacheKey);
  if (pending !== undefined) {
    return pending.value === undefined ? fallback : (pending.value as T);
  }
  const sections = binding.runtime.services.settings.getActiveProfile().sections;
  if (!Object.prototype.hasOwnProperty.call(sections, sectionKey)) {
    return fallback;
  }
  const value = sections[sectionKey];
  return value === undefined ? fallback : (value as T);
}

/**
 * Atomically updates a section inside the active isolation profile's settings
 * via `ISettingsDomain.withWrite`. Updates a per-binding optimistic overlay
 * synchronously so immediate reads see the written value, then clears the
 * overlay once persistence resolves (or rolls back on failure).
 * Returns `false` if unbound or persistence fails.
 */
export async function writeSectionToSettings<T>(
  sectionKey: string,
  updater: (current: T) => T,
  fallback: T,
): Promise<boolean> {
  const binding = activeBinding;
  if (!binding) return false;

  const settings = binding.runtime.services.settings;
  const activeCode = settings.getActiveIsolationCode();
  const cacheKey = `${activeCode}::${sectionKey}`;
  const current = readSectionFromSettings<T>(sectionKey, fallback);
  const next = updater(current);
  const seq = ++binding.nextSectionSeq;
  binding.pendingSections.set(cacheKey, { seq, value: next });

  try {
    const result = await settings.withWrite(draft => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;
      const draftCurrent =
        Object.prototype.hasOwnProperty.call(profile.sections, sectionKey) &&
        profile.sections[sectionKey] !== undefined
          ? (profile.sections[sectionKey] as T)
          : fallback;
      profile.sections[sectionKey] = updater(draftCurrent);
    });
    if (!result.ok) {
      // Never swallow a failed write: the optimistic overlay is rolled back
      // in `finally` (reads fall back to the persisted value) and the failure
      // is logged so `void writeSectionToSettings(...)` callers still leave
      // a diagnosable trace instead of an unhandled rejection / silent loss.
      getUiLogger().warn(
        `[ui-bridge] 保存设置分节 "${sectionKey}" 失败（已回滚乐观值）:`,
        result.error ?? 'unknown error',
      );
    }
    return result.ok;
  } catch (error) {
    getUiLogger().warn(`[ui-bridge] 保存设置分节 "${sectionKey}" 异常（已回滚乐观值）:`, error);
    return false;
  } finally {
    const latest = binding.pendingSections.get(cacheKey);
    if (latest && latest.seq === seq) {
      binding.pendingSections.delete(cacheKey);
    }
  }
}
