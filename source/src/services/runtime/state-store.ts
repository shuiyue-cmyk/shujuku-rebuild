/**
 * Reactive runtime snapshot store and typed event emitter.
 *
 * Headless by design: no Vue/Pinia/DOM. UI layers subscribe to snapshots and
 * runtime UI events, and services emit domain events through the same emitter.
 */

import type { AutoLoopState, FlightModeState } from '../../core/types/plot';
import type { TableDatabase } from '../../core/types/table';
import { logWarn } from '../../core/utils/logger';

export type RuntimeUiEvent =
  | { type: 'chat-changed'; chatId: string }
  | { type: 'chat-rebuild-settled'; chatId: string }
  | { type: 'chat-mutated'; chatId: string }
  | { type: 'template-runtime-changed' }
  | { type: 'settings-changed'; source: string };

export interface RuntimeUpdateProgress {
  running: boolean;
  action: string;
  message: string;
  progress: number | null;
  runId: string | null;
  mode: string | null;
}

export interface RuntimeSnapshot {
  currentChatId: string;
  isolationKey: string;
  currentDb: TableDatabase | null;
  activeTemplate: TableDatabase | null;
  isUpdating: boolean;
  updateProgress: RuntimeUpdateProgress;
  autoLoopState: AutoLoopState;
  flightMode: FlightModeState | null;
  lastError: string | null;
  chatChangeEpoch: number;
  stopEpoch: number;
}

export type RuntimeStatePatch = Partial<RuntimeSnapshot>;
export type RuntimeStateListener = (state: RuntimeSnapshot, previous: RuntimeSnapshot) => void;

export interface RuntimeEventMap {
  'state-changed': { state: RuntimeSnapshot; previous: RuntimeSnapshot; changedKeys: string[] };
  'ui-event': RuntimeUiEvent;
  'settings-changed': { source: string };
  'table-updated': { persisted: boolean; data: TableDatabase | null };
  error: { message: string; error?: unknown };
}

export type RuntimeEventName = keyof RuntimeEventMap;
export type RuntimeEventListener<K extends RuntimeEventName> = (payload: RuntimeEventMap[K]) => void;

export function createInitialAutoLoopState(): AutoLoopState {
  return {
    enabled: false,
    active: false,
    currentIteration: 0,
    retryCount: 0,
    startedAt: null,
    deadlineAt: null,
    lastRunAt: null,
    stopReason: null,
    lastError: null,
  };
}

export function createInitialUpdateProgress(): RuntimeUpdateProgress {
  return {
    running: false,
    action: '',
    message: '',
    progress: null,
    runId: null,
    mode: null,
  };
}

export function createInitialRuntimeState(): RuntimeSnapshot {
  return {
    currentChatId: '',
    isolationKey: '',
    currentDb: null,
    activeTemplate: null,
    isUpdating: false,
    updateProgress: createInitialUpdateProgress(),
    autoLoopState: createInitialAutoLoopState(),
    flightMode: null,
    lastError: null,
    chatChangeEpoch: 0,
    stopEpoch: 0,
  };
}

function reportListenerError(label: string, error: unknown): void {
  try {
    logWarn(`[RuntimeStore] ${label} 监听器执行失败:`, error);
  } catch {
    // Logging must never break state propagation.
  }
}

export class RuntimeStateStore {
  private state: RuntimeSnapshot = createInitialRuntimeState();
  private readonly listeners = new Set<RuntimeStateListener>();
  private readonly eventListeners = new Map<RuntimeEventName, Set<(payload: unknown) => void>>();
  private disposed = false;

  getState(): RuntimeSnapshot {
    return this.state;
  }

  setState(patch: RuntimeStatePatch | ((state: RuntimeSnapshot) => RuntimeStatePatch)): void {
    if (this.disposed) return;
    const previous = this.state;
    const resolved = typeof patch === 'function' ? patch(previous) : patch;
    if (!resolved || typeof resolved !== 'object') return;

    const changedKeys: string[] = [];
    const next: RuntimeSnapshot = { ...previous };
    for (const key of Object.keys(resolved) as Array<keyof RuntimeSnapshot>) {
      const value = resolved[key];
      if (value === undefined) continue;
      if (Object.is(previous[key], value)) continue;
      changedKeys.push(key);
      (next as unknown as Record<string, unknown>)[key] = value;
    }
    if (changedKeys.length === 0) return;

    this.state = next;
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(next, previous);
      } catch (error) {
        reportListenerError('state', error);
      }
    }
    this.emit('state-changed', { state: next, previous, changedKeys });
  }

  subscribe(listener: RuntimeStateListener): () => void {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  on<K extends RuntimeEventName>(event: K, listener: RuntimeEventListener<K>): () => void {
    if (this.disposed) return () => undefined;
    let bucket = this.eventListeners.get(event);
    if (!bucket) {
      bucket = new Set();
      this.eventListeners.set(event, bucket);
    }
    const entry = listener as (payload: unknown) => void;
    bucket.add(entry);
    return () => {
      this.eventListeners.get(event)?.delete(entry);
    };
  }

  emit<K extends RuntimeEventName>(event: K, payload: RuntimeEventMap[K]): void {
    if (this.disposed) return;
    const bucket = this.eventListeners.get(event);
    if (!bucket || bucket.size === 0) return;
    for (const listener of Array.from(bucket)) {
      try {
        listener(payload);
      } catch (error) {
        reportListenerError(event, error);
      }
    }
  }

  emitUiEvent(event: RuntimeUiEvent): void {
    this.emit('ui-event', event);
  }

  bumpChatChangeEpoch(): number {
    const next = this.state.chatChangeEpoch + 1;
    this.setState({ chatChangeEpoch: next });
    return next;
  }

  bumpStopEpoch(): number {
    const next = this.state.stopEpoch + 1;
    this.setState({ stopEpoch: next });
    return next;
  }

  setError(message: string | null, error?: unknown): void {
    this.setState({ lastError: message });
    if (message) this.emit('error', { message, error });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    this.eventListeners.clear();
  }
}
