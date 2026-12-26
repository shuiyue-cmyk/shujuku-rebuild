/**
 * useChatChangedListener — Subscribes to vnext host events and table updates
 * to drive reactive Vue refreshes without touching legacy global state.
 */
import { onBeforeUnmount, ref, watch, type Ref } from 'vue';
import { HOST_EVENT_NAMES } from '../../app/contracts';
import { getCurrentChatId, getUiBridge, getUiLogger } from '../../ui-bridge/runtime-context';
import { useDialogStore } from '../stores/dialog-store';
import { useApiPresetStore } from '../stores/api-preset-store';
import { usePlotPresetStore } from '../stores/plot-preset-store';

/** Reactive counter incremented whenever a chat change/rebuild settles. */
const chatChangedTick = ref(0);

/** Reactive counter incremented when messages inside the active chat are deleted/swiped. */
const chatMutationTick = ref(0);

const CHAT_MUTATION_DEBOUNCE_MS = 300;
/** PR-16: bounded wait for the router's chat-session load to settle. */
const CHAT_SETTLE_POLL_MS = 50;
const CHAT_SETTLE_TIMEOUT_MS = 2_000;

function cleanChatName(raw: string): string {
  return String(raw || '').replace(/\.jsonl$/i, '').trim();
}

export function useChatChangedTick(): Ref<number> {
  return chatChangedTick;
}

/**
 * Guarded watch on `chatChangedTick`: skips duplicate ticks for the same chat ID.
 * First emission always runs; empty chat ID runs once until it changes.
 */
export function watchChatChanged_ACU(cb: () => void): void {
  const lastKey = ref<string | null>(null);
  watch(useChatChangedTick(), () => {
    const key = String(getCurrentChatId() || '').trim();
    if (lastKey.value !== null && key === lastKey.value) return;
    lastKey.value = key;
    cb();
  });
}

export function useChatMutationTick(): Ref<number> {
  return chatMutationTick;
}

export function useChatChangedListener(): void {
  const bridge = getUiBridge();
  const logger = getUiLogger();

  if (!bridge) {
    logger.warn('[ACU-V2] useChatChangedListener: UI bridge not bound, skipping subscription');
    return;
  }

  const host = bridge.runtime.services.host;
  const table = bridge.runtime.services.table;
  let mutationTimer: ReturnType<typeof setTimeout> | null = null;
  let rebuildTimer: ReturnType<typeof setTimeout> | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let awaitingChatSettle = false;
  let settleChatName = '';
  let settleStartedAt = 0;
  const unsubscribers: Array<() => void> = [];

  function scheduleRebuildRefresh(): void {
    if (rebuildTimer) clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(() => {
      rebuildTimer = null;
      try {
        usePlotPresetStore().refreshFromSettings();
      } catch (e) {
        logger.warn('[ACU-V2] CHAT_CHANGED refresh stores failed', e);
      }
      const finishRefresh = (): void => {
        try {
          useApiPresetStore().refreshFromSettings();
        } catch (e) {
          logger.warn('[ACU-V2] CHAT_CHANGED refresh api preset store failed', e);
        }
        chatChangedTick.value += 1;
      };
      try {
        // Project the new chat's bound preset (or star default) into the runtime
        // settings so fill/plot/optimization execute what the API page displays.
        void useApiPresetStore()
          .projectBoundPresetForCurrentChat()
          .catch(e => {
            logger.warn('[ACU-V2] CHAT_CHANGED project bound api preset failed', e);
          })
          .finally(finishRefresh);
      } catch (e) {
        logger.warn('[ACU-V2] CHAT_CHANGED project bound api preset failed', e);
        finishRefresh();
      }
    }, 0);
  }

  /**
   * PR-16 (master `notifyChatRebuildSettled` parity): after CHAT_CHANGED,
   * panels must refresh only once the router has finished loading the new
   * chat session — ticking immediately (the old `setTimeout(0)`) made open
   * Dashboard/DataMgmt panels read the previous chat's stale/empty catalog.
   * Settlement is signalled by the router's post-load `tableUpdated`
   * (fast path in `onTableUpdated` below) or by the table session becoming
   * ready for the new chat (bounded poll); the timeout fallback guarantees
   * a refresh even when the load fails or no session signal exists.
   */
  function isChatSessionSettled(): boolean {
    try {
      const maybeStateful = table as unknown as {
        getSessionState?: () => { ready?: unknown; chatId?: unknown } | null;
      };
      if (typeof maybeStateful.getSessionState !== 'function') return true;
      const state = maybeStateful.getSessionState();
      if (!state) return true;
      if (state.ready !== true) return false;
      if (!settleChatName) return true;
      const sessionChat = cleanChatName(String(state.chatId ?? ''));
      if (sessionChat === settleChatName) return true;
      return sessionChat === cleanChatName(String(getCurrentChatId() || ''));
    } catch {
      return true;
    }
  }

  function finishChatSettle(): void {
    if (!awaitingChatSettle) return;
    awaitingChatSettle = false;
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    scheduleRebuildRefresh();
  }

  function pollChatSettle(): void {
    if (!awaitingChatSettle) return;
    if (isChatSessionSettled() || Date.now() - settleStartedAt >= CHAT_SETTLE_TIMEOUT_MS) {
      finishChatSettle();
      return;
    }
    settleTimer = setTimeout(pollChatSettle, CHAT_SETTLE_POLL_MS);
  }

  function beginAwaitingChatSettle(chatFileName: unknown): void {
    awaitingChatSettle = true;
    settleChatName = cleanChatName(typeof chatFileName === 'string' ? chatFileName : String(chatFileName ?? ''));
    settleStartedAt = Date.now();
    if (settleTimer) clearTimeout(settleTimer);
    pollChatSettle();
  }

  function onChatMutated(): void {
    if (mutationTimer) clearTimeout(mutationTimer);
    mutationTimer = setTimeout(() => {
      mutationTimer = null;
      chatMutationTick.value += 1;
    }, CHAT_MUTATION_DEBOUNCE_MS);
  }

  function onChatChanged(chatFileName: unknown): void {
    const name = typeof chatFileName === 'string' ? chatFileName : String(chatFileName ?? '');
    logger.debug(`[ACU-V2] CHAT_CHANGED received: "${name}"`);
    try {
      useDialogStore().cancelForChatChange(cleanChatName(name));
    } catch (e) {
      logger.warn('[ACU-V2] CHAT_CHANGED cancelForChatChange failed', e);
    }
    // PR-16: defer the rebuild refresh until the new chat session settles
    // (post-load tableUpdated / ready session), instead of racing ahead
    // of `loadChatSession()` with a `setTimeout(0)` tick.
    beginAwaitingChatSettle(name);
  }

  unsubscribers.push(host.onHostEvent(HOST_EVENT_NAMES.CHAT_CHANGED, onChatChanged));
  unsubscribers.push(host.onHostEvent(HOST_EVENT_NAMES.MESSAGE_DELETED, onChatMutated));
  unsubscribers.push(host.onHostEvent(HOST_EVENT_NAMES.MESSAGE_SWIPED, onChatMutated));
  unsubscribers.push(table.onTableUpdated(() => {
    if (awaitingChatSettle) {
      // The router emits this after the new chat's session load — the
      // settle signal. The rebuild refresh itself increments the tick.
      finishChatSettle();
      return;
    }
    chatChangedTick.value += 1;
  }));

  onBeforeUnmount(() => {
    for (const unsub of unsubscribers) {
      try {
        unsub();
      } catch {
        // Ignore cleanup errors.
      }
    }
    if (mutationTimer) clearTimeout(mutationTimer);
    if (rebuildTimer) clearTimeout(rebuildTimer);
    if (settleTimer) clearTimeout(settleTimer);
    awaitingChatSettle = false;
  });
}
