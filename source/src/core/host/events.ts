/**
 * Typed event bus over the host `eventSource` / `eventTypes` ABI.
 *
 * Every subscription is tracked together with the exact source it was attached to, so
 * unsubscribe/dispose detaches from the original emitter and never leaks listeners.
 */

import type {
  HostContext,
  HostEventHandler,
  HostEventMap,
  HostEventListener,
  HostEventSource,
  HostEventType,
  HostEventTypes,
  HostListenerPlacement,
} from '../types/host';
import { getSillyTavernContext } from './bridge';

export type HostEventUnsubscribe = () => void;
export type HostEventContextSource = HostContext | (() => HostContext | undefined);

type AnyHostListener = (...args: unknown[]) => unknown;

const NOOP: HostEventUnsubscribe = () => {};

/** Event names with host-specific legacy spellings when `eventTypes` lacks the key. */
const FALLBACK_EVENT_NAMES: Partial<Record<HostEventType, string>> = {
  MESSAGE_UPDATED: 'message_updated',
  GROUP_CHAT_DELETED: 'group_chat_deleted',
  APP_READY: 'app_ready',
  MVU_ANALYSIS_STARTED: 'mag_variable_update_started',
  MVU_ANALYSIS_ENDED: 'mag_variable_update_ended',
};

export function resolveHostEventName(event: string, eventTypes?: HostEventTypes): string {
  const mapped = eventTypes?.[event];
  if (typeof mapped === 'string' && mapped) return mapped;
  const fallback = FALLBACK_EVENT_NAMES[event as HostEventType];
  if (fallback) return fallback;
  // SillyTavern event names are lowercase versions of their eventTypes keys.
  if (event && event === event.toUpperCase()) return event.toLowerCase();
  return event;
}

interface HostEventSubscription {
  source: HostEventSource;
  eventName: string;
  event: string;
  listener: AnyHostListener;
  attached: HostEventListener;
  active: boolean;
}

export class HostEventBus {
  private readonly getContext: () => HostContext | undefined;
  private readonly subscriptions = new Set<HostEventSubscription>();
  private disposed = false;

  constructor(source: HostEventContextSource = getSillyTavernContext) {
    this.getContext = typeof source === 'function'
      ? (source as () => HostContext | undefined)
      : () => source;
  }

  get size(): number {
    return this.subscriptions.size;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  resolveEventName(event: HostEventType | string): string {
    return resolveHostEventName(event, this.safeContext()?.eventTypes);
  }

  on<K extends HostEventType>(
    event: K,
    listener: HostEventHandler<K>,
    placement: HostListenerPlacement = 'on',
  ): HostEventUnsubscribe {
    if (this.disposed) return NOOP;
    const context = this.safeContext();
    const source = context?.eventSource;
    if (!source || typeof source.on !== 'function') return NOOP;

    const eventName = resolveHostEventName(event, context?.eventTypes);
    const original = listener as unknown as AnyHostListener;
    let attached = original as unknown as HostEventListener;
    const record: HostEventSubscription = {
      source,
      eventName,
      event: event as string,
      listener: original,
      attached,
      active: true,
    };
    const unsubscribe: HostEventUnsubscribe = () => {
      this.removeSubscription(record);
    };

    if (placement === 'once') {
      const onceListener: AnyHostListener = (...args) => {
        if (!record.active) return;
        unsubscribe();
        original(...args);
      };
      attached = onceListener as unknown as HostEventListener;
      record.attached = attached;
    }

    this.subscriptions.add(record);
    try {
      if (placement === 'once') {
        if (typeof source.once === 'function') source.once(eventName, attached);
        else source.on(eventName, attached);
      } else if (placement === 'first') {
        if (typeof source.makeFirst === 'function') source.makeFirst(eventName, attached);
        else source.on(eventName, attached);
      } else if (placement === 'last') {
        if (typeof source.makeLast === 'function') source.makeLast(eventName, attached);
        else source.on(eventName, attached);
      } else {
        source.on(eventName, attached);
      }
    } catch {
      this.removeSubscription(record);
      return NOOP;
    }
    return unsubscribe;
  }

  subscribe<K extends HostEventType>(
    event: K,
    listener: HostEventHandler<K>,
    placement: HostListenerPlacement = 'on',
  ): HostEventUnsubscribe {
    return this.on(event, listener, placement);
  }

  once<K extends HostEventType>(event: K, listener: HostEventHandler<K>): HostEventUnsubscribe {
    return this.on(event, listener, 'once');
  }

  off<K extends HostEventType>(event: K, listener?: HostEventHandler<K>): void {
    const target = listener as unknown as AnyHostListener | undefined;
    for (const record of Array.from(this.subscriptions)) {
      if (record.event !== (event as string)) continue;
      if (target && record.listener !== target) continue;
      this.removeSubscription(record);
    }
  }

  unsubscribe<K extends HostEventType>(event: K, listener?: HostEventHandler<K>): void {
    this.off(event, listener);
  }

  emit<K extends HostEventType>(event: K, ...args: HostEventMap[K]): boolean;
  emit(event: string, ...args: unknown[]): boolean;
  emit(event: string, ...args: unknown[]): boolean {
    if (this.disposed) return false;
    const context = this.safeContext();
    const source = context?.eventSource;
    if (!source || typeof source.emit !== 'function') return false;
    const eventName = resolveHostEventName(event, context?.eventTypes);
    try {
      source.emit(eventName, ...args);
      return true;
    } catch {
      return false;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const record of Array.from(this.subscriptions)) {
      this.removeSubscription(record);
    }
    this.subscriptions.clear();
  }

  private safeContext(): HostContext | undefined {
    try {
      return this.getContext();
    } catch {
      return undefined;
    }
  }

  private removeSubscription(record: HostEventSubscription): void {
    if (!record.active) return;
    record.active = false;
    this.subscriptions.delete(record);
    try {
      if (typeof record.source.removeListener === 'function') {
        record.source.removeListener(record.eventName, record.attached);
        return;
      }
      if (typeof record.source.off === 'function') {
        record.source.off(record.eventName, record.attached);
      }
    } catch {
      // Host detach failures must not keep our tracking entry alive or escape to callers.
    }
  }
}

export function createHostEventBus(source?: HostEventContextSource): HostEventBus {
  return new HostEventBus(source);
}
