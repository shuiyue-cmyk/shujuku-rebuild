/**
 * app/runtime/plot-pending-disguise.ts — Plot progression / recall pending disguise floors.
 *
 * Host `Generate()` awaits all `GENERATION_AFTER_COMMANDS` listeners before reading
 * `#send_textarea` and appending the user message floor. When enabled (default OFF),
 * this controller renders visual-only pending user + "思考中…" AI floors inside `#chat`,
 * clears `#send_textarea`, blocks duplicate sends with a throttled toast, persists a
 * draft backup in `localStorage`, and restores everything idempotently on `release()`.
 *
 * Strict ES2020 TypeScript, zero `any`, zero `replaceAll`, zero legacy imports.
 */

import type { ChatMessageRecord, Clock, IHostGateway, Logger } from '../../core/contracts';
import { NOOP_LOGGER, SYSTEM_CLOCK } from '../../core/contracts';

export const PENDING_DISGUISE_CLASS = 'acu-plot-pending-mes';
export const PENDING_DISGUISE_STYLE_ID = 'acu-plot-pending-disguise-style';
export const DRAFT_RESTORE_TIMEOUT_MS = 60_000;
export const BLOCK_TOAST_INTERVAL_MS = 2_000;

const PENDING_DISGUISE_STYLE = `
.mes.${PENDING_DISGUISE_CLASS} { pointer-events: none; }
.mes.${PENDING_DISGUISE_CLASS} .mes_buttons,
.mes.${PENDING_DISGUISE_CLASS} .mes_edit_buttons,
.mes.${PENDING_DISGUISE_CLASS} .for_checkbox,
.mes.${PENDING_DISGUISE_CLASS} .del_checkbox,
.mes.${PENDING_DISGUISE_CLASS} .swipe_left,
.mes.${PENDING_DISGUISE_CLASS} .swipe_right,
.mes.${PENDING_DISGUISE_CLASS} .swipeRightBlock,
.mes.${PENDING_DISGUISE_CLASS} .mesIDDisplay,
.mes.${PENDING_DISGUISE_CLASS} .mes_timer,
.mes.${PENDING_DISGUISE_CLASS} .tokenCounterDisplay,
.mes.${PENDING_DISGUISE_CLASS} .mes_ghost,
.mes.${PENDING_DISGUISE_CLASS} .mes_reasoning_details,
.mes.${PENDING_DISGUISE_CLASS} .mes_bias { display: none !important; }
.acu-plot-pending-thinking { animation: acu-plot-pending-pulse 1.4s ease-in-out infinite; }
@keyframes acu-plot-pending-pulse { 0%, 100% { opacity: 0.35; } 50% { opacity: 0.9; } }
@media (prefers-reduced-motion: reduce) { .acu-plot-pending-thinking { animation: none; opacity: 0.7; } }
`;

export interface PendingDisguiseNotice {
  readonly message: string;
  readonly title: string;
}

export const PLOT_PENDING_NOTICE: PendingDisguiseNotice = {
  message: '剧情推进中，完成后会自动发送当前消息。',
  title: '剧情推进',
};

export const SUMMARY_RECALL_PENDING_NOTICE: PendingDisguiseNotice = {
  message: '正在召回相关纪要，完成后会自动发送当前消息。',
  title: '纪要召回',
};

export const DECISION_RECALL_PENDING_NOTICE: PendingDisguiseNotice = {
  message: '正在召回相关纪要，完成后会自动发送当前消息。',
  title: '决策召回',
};

export const LOCAL_RECALL_PENDING_NOTICE: PendingDisguiseNotice = {
  message: '正在本地挑选相关纪要。',
  title: '本地召回',
};

const NON_SENDING_GENERATION_TYPES: ReadonlySet<string> = new Set([
  'regenerate',
  'swipe',
  'continue',
  'impersonate',
  'quiet',
  'agent_resume',
  'automatic_trigger',
]);

export function isPendingDisguiseGenerationType(type: unknown): boolean {
  return !NON_SENDING_GENERATION_TYPES.has(String(type ?? '').trim().toLowerCase());
}

export interface PlotPendingDisguiseGate {
  readonly disguiseEnabled: boolean;
  readonly generationType: unknown;
  readonly lastIsUserFloor: boolean;
  readonly text: unknown;
}

/**
 * Pure admissibility check: all 4 conditions are strictly required.
 */
export function shouldBeginPlotPendingDisguise(gate: PlotPendingDisguiseGate): boolean {
  if (!gate || gate.disguiseEnabled !== true) return false;
  if (!isPendingDisguiseGenerationType(gate.generationType)) return false;
  if (gate.lastIsUserFloor) return false;
  return String(gate.text ?? '').trim().length > 0;
}

export interface PlotDraftStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PlotDraftRecord {
  readonly original: string;
  readonly expected: string;
  readonly fromIndex: number;
}

export interface PlotDraftContext {
  readonly host: IHostGateway;
  readonly chatId?: string | null;
  readonly isolationKey?: string;
  readonly storage?: PlotDraftStorageLike | null;
}

export function buildPlotDraftKey(chatId: string | null | undefined, isolationKey = ''): string {
  const normalizedChat = typeof chatId === 'string' ? chatId.trim() : '';
  if (!normalizedChat) return '';
  return `unbirthdb.plot-draft.${JSON.stringify([normalizedChat, isolationKey])}`;
}

function resolveDefaultStorage(): PlotDraftStorageLike | null {
  try {
    const g = globalThis as unknown as { localStorage?: PlotDraftStorageLike };
    return g.localStorage ?? null;
  } catch {
    return null;
  }
}

function readPlotDraft(
  storage: PlotDraftStorageLike | null,
  key: string,
): PlotDraftRecord | null {
  if (!storage || !key) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec['original'] === 'string' &&
      typeof rec['expected'] === 'string' &&
      typeof rec['fromIndex'] === 'number' &&
      Number.isInteger(rec['fromIndex']) &&
      rec['fromIndex'] >= 0
    ) {
      return {
        original: rec['original'],
        expected: rec['expected'],
        fromIndex: rec['fromIndex'],
      };
    }
    return null;
  } catch {
    return null;
  }
}

function hasSettledDraftMessage(
  chat: readonly ChatMessageRecord[],
  draft: PlotDraftRecord,
): boolean {
  const slice = chat.slice(draft.fromIndex);
  return slice.some(
    message =>
      message?.is_user === true &&
      (message.mes === draft.expected || message.mes === draft.original),
  );
}

/**
 * Removes persisted plot draft once the user message has entered the chat array.
 */
export function settlePlotDraft(context: PlotDraftContext): boolean {
  const storage = context.storage !== undefined ? context.storage : resolveDefaultStorage();
  const chatId = context.chatId !== undefined ? context.chatId : context.host.getChatId();
  const key = buildPlotDraftKey(chatId, context.isolationKey ?? '');
  const draft = readPlotDraft(storage, key);
  if (!draft || !storage) return false;

  const chat = context.host.getChat();
  if (hasSettledDraftMessage(chat, draft)) {
    try {
      storage.removeItem(key);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** Removes any persisted plot draft for a chat (used when the chat is deleted). */
export function clearPlotDraft(context: PlotDraftContext): boolean {
  const storage = context.storage !== undefined ? context.storage : resolveDefaultStorage();
  const chatId = context.chatId !== undefined ? context.chatId : context.host.getChatId();
  const key = buildPlotDraftKey(chatId, context.isolationKey ?? '');
  if (!storage || !key) return false;
  try {
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/**
 * Settles any delivered draft and restores an undelivered draft into an empty send textarea.
 */
export function restorePlotDraft(context: PlotDraftContext): boolean {
  settlePlotDraft(context);
  const storage = context.storage !== undefined ? context.storage : resolveDefaultStorage();
  const chatId = context.chatId !== undefined ? context.chatId : context.host.getChatId();
  const key = buildPlotDraftKey(chatId, context.isolationKey ?? '');
  const draft = readPlotDraft(storage, key);
  if (!draft) return false;

  const currentValue = context.host.getSendTextareaValue?.() ?? '';
  if (!currentValue && typeof context.host.setSendTextareaValue === 'function') {
    return context.host.setSendTextareaValue(draft.original);
  }
  return false;
}

export interface PlotPendingDisguiseHandle {
  readonly originalText: string;
  setNotice(notice: PendingDisguiseNotice): void;
  release(textForHost: string): boolean;
}

export interface BeginPlotPendingDisguiseOptions {
  readonly notice?: PendingDisguiseNotice;
  readonly host: IHostGateway;
  readonly documentRef?: Document | null;
  readonly isolationKey?: string;
  readonly getIsolationKey?: () => string;
  readonly getWindow?: () => Record<string, unknown> | null;
  readonly onNotice?: (level: 'info' | 'warning' | 'error', message: string, title: string) => void;
  readonly storage?: PlotDraftStorageLike | null;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly scheduleTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly cancelTimeout?: (handle: ReturnType<typeof setTimeout>) => void;
}

// Per-document active disguise map so isolated documents/tests never collide
// while preventing double-disguise on the same DOM document.
const activeDisguiseByDoc = new WeakMap<Document, PlotPendingDisguiseHandle>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveHostContext(getWindow?: () => Record<string, unknown> | null): Record<string, unknown> | null {
  try {
    const win = getWindow ? getWindow() : (typeof globalThis !== 'undefined' ? (globalThis as unknown as Record<string, unknown>) : null);
    if (!win) return null;
    const st = isRecord(win['SillyTavern']) ? win['SillyTavern'] : null;
    if (st && typeof st['getContext'] === 'function') {
      const ctx: unknown = (st['getContext'] as () => unknown).call(st);
      if (isRecord(ctx)) return ctx;
    }
    if (typeof win['getContext'] === 'function') {
      const ctx: unknown = (win['getContext'] as () => unknown).call(win);
      if (isRecord(ctx)) return ctx;
    }
    return st ?? win;
  } catch {
    return null;
  }
}

function ensureStyle(doc: Document): void {
  if (typeof doc.getElementById === 'function' && doc.getElementById(PENDING_DISGUISE_STYLE_ID)) {
    return;
  }
  const head = doc.head ?? doc.documentElement;
  if (!head || typeof doc.createElement !== 'function') return;
  const style = doc.createElement('style');
  style.id = PENDING_DISGUISE_STYLE_ID;
  style.textContent = PENDING_DISGUISE_STYLE;
  head.appendChild(style);
}

function formatMessageHtml(
  ctx: Record<string, unknown> | null,
  text: string,
  name: string,
  logger: Logger,
): string | null {
  try {
    if (ctx && typeof ctx['messageFormatting'] === 'function') {
      const result: unknown = (ctx['messageFormatting'] as (
        mes: string,
        chName: string,
        isSystem: boolean,
        isUser: boolean,
        messageId: number,
      ) => unknown).call(ctx, text, name, false, true, -1);
      return result !== undefined && result !== null ? String(result) : null;
    }
  } catch (error: unknown) {
    logger.warn('[PlotPendingDisguise] messageFormatting failed, falling back to textContent:', error);
  }
  return null;
}

function findLastAvatarSrc(chatEl: Element, isUser: boolean): string {
  const selector = isUser ? '.mes[is_user="true"]' : '.mes[is_user="false"][is_system="false"]';
  const nodes = chatEl.querySelectorAll(selector);
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const node = nodes[i];
    if (!node || node.classList?.contains(PENDING_DISGUISE_CLASS)) continue;
    const img = node.querySelector('.avatar img');
    const src = img?.getAttribute('src');
    if (src) return src;
  }
  return '';
}

function resolveCharacterAvatarSrc(
  ctx: Record<string, unknown> | null,
  chatEl: Element,
): string {
  const fromChat = findLastAvatarSrc(chatEl, false);
  if (fromChat) return fromChat;
  try {
    if (!ctx) return '';
    const chars = ctx['characters'];
    const charId = ctx['characterId'];
    const character =
      isRecord(chars) && (typeof charId === 'string' || typeof charId === 'number')
        ? chars[String(charId)]
        : Array.isArray(chars) && typeof charId === 'number'
          ? chars[charId]
          : null;
    if (
      isRecord(character) &&
      typeof character['avatar'] === 'string' &&
      character['avatar'] !== 'none' &&
      typeof ctx['getThumbnailUrl'] === 'function'
    ) {
      const url: unknown = (ctx['getThumbnailUrl'] as (type: string, file: string) => unknown).call(
        ctx,
        'avatar',
        character['avatar'],
      );
      return url ? String(url) : '';
    }
  } catch {
    // Missing avatar does not block rendering.
  }
  return '';
}

function buildPendingMessageNode(
  doc: Document,
  template: Element,
  opts: {
    readonly isUser: boolean;
    readonly name: string;
    readonly avatarSrc: string;
    readonly html?: string | null;
    readonly text?: string;
  },
): Element {
  const mes = template.cloneNode(true) as Element;
  mes.classList.add(PENDING_DISGUISE_CLASS);
  mes.setAttribute('mesid', 'acu-plot-pending');
  mes.setAttribute('ch_name', opts.name);
  mes.setAttribute('is_user', String(opts.isUser));
  mes.setAttribute('is_system', 'false');

  const nameEl = mes.querySelector('.name_text');
  if (nameEl) nameEl.textContent = opts.name;

  const imgEl = mes.querySelector('.avatar img') as HTMLElement | null;
  if (imgEl) {
    if (opts.avatarSrc) {
      imgEl.setAttribute('src', opts.avatarSrc);
    } else if (imgEl.style) {
      imgEl.style.visibility = 'hidden';
    }
  }

  const textEl = mes.querySelector('.mes_text');
  if (textEl) {
    textEl.textContent = '';
    if (opts.isUser) {
      if (opts.html !== undefined && opts.html !== null) {
        textEl.innerHTML = opts.html;
      } else {
        textEl.textContent = opts.text ?? '';
      }
    } else {
      const thinking = doc.createElement('span');
      thinking.className = 'acu-plot-pending-thinking';
      thinking.setAttribute('role', 'status');
      thinking.setAttribute('aria-live', 'polite');
      thinking.textContent = '思考中…';
      textEl.appendChild(thinking);
    }
  }

  return mes;
}

function isClosestMatch(target: EventTarget | null, selector: string): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { closest?: (sel: string) => Element | null; id?: string };
  if (typeof el.closest === 'function') {
    return Boolean(el.closest(selector));
  }
  if (selector.startsWith('#')) {
    return el.id === selector.slice(1);
  }
  return false;
}

function installSendBlock(
  doc: Document,
  getNotice: () => PendingDisguiseNotice,
  clock: Clock,
  onNotice?: BeginPlotPendingDisguiseOptions['onNotice'],
): () => void {
  let lastToastAt = 0;

  const notify = (): void => {
    const now = clock.now();
    if (lastToastAt > 0 && now - lastToastAt < BLOCK_TOAST_INTERVAL_MS) {
      return;
    }
    lastToastAt = now;
    const notice = getNotice();
    onNotice?.('info', notice.message, notice.title);
  };

  const onClick = (event: Event): void => {
    if (!isClosestMatch(event.target, '#send_but')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    notify();
  };

  const onKeydown = (event: Event): void => {
    const keyEvent = event as KeyboardEvent;
    const target = event.target as { id?: string } | null;
    if (!target || target.id !== 'send_textarea') return;
    if (keyEvent.key !== 'Enter' && keyEvent.key !== 'NumpadEnter') return;
    if (keyEvent.shiftKey || keyEvent.isComposing || keyEvent.keyCode === 229) return;
    keyEvent.preventDefault();
    keyEvent.stopImmediatePropagation();
    notify();
  };

  doc.addEventListener('click', onClick, true);
  doc.addEventListener('keydown', onKeydown, true);

  return () => {
    doc.removeEventListener('click', onClick, true);
    doc.removeEventListener('keydown', onKeydown, true);
  };
}

function scheduleDraftRestore(params: {
  readonly doc: Document;
  readonly host: IHostGateway;
  readonly draft: string;
  readonly draftKey: string;
  readonly getCurrentDraftKey: () => string;
  readonly logger: Logger;
  readonly scheduleTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly cancelTimeout: (handle: ReturnType<typeof setTimeout>) => void;
}): void {
  const textarea = params.doc.getElementById('send_textarea');
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onInput = (): void => {
    if ((params.host.getSendTextareaValue?.() ?? '') === '') {
      finish(true);
    }
  };

  const finish = (restore: boolean): void => {
    if (done) return;
    done = true;
    textarea?.removeEventListener('input', onInput);
    if (timer !== undefined) {
      params.cancelTimeout(timer);
      timer = undefined;
    }
    if (!restore) {
      params.logger.warn('[PlotPendingDisguise] Host did not consume send textarea; draft typed during planning was not restored.');
      return;
    }
    params.scheduleTimeout(() => {
      const sameKey = !params.draftKey || params.draftKey === params.getCurrentDraftKey();
      const emptyNow = (params.host.getSendTextareaValue?.() ?? '') === '';
      if (sameKey && emptyNow) {
        params.host.setSendTextareaValue?.(params.draft);
      }
    }, 0);
  };

  textarea?.addEventListener('input', onInput);
  timer = params.scheduleTimeout(() => {
    finish((params.host.getSendTextareaValue?.() ?? '') === '');
  }, DRAFT_RESTORE_TIMEOUT_MS);
}

/**
 * Starts the pending disguise floor on `documentRef`: renders cloned user + AI
 * thinking nodes at the end of `#chat`, clears `#send_textarea`, persists the
 * draft backup, and intercepts duplicate sends in document capture phase.
 *
 * Returns `null` if any prerequisite is missing so callers gracefully keep
 * normal generation flow.
 */
export function beginPlotPendingDisguise(
  originalText: string,
  options: BeginPlotPendingDisguiseOptions,
): PlotPendingDisguiseHandle | null {
  const logger = options.logger ?? NOOP_LOGGER;
  const clock = options.clock ?? SYSTEM_CLOCK;
  const doc = options.documentRef ?? (typeof document !== 'undefined' ? document : null);
  if (!doc || !String(originalText ?? '').trim()) {
    return null;
  }
  if (activeDisguiseByDoc.has(doc)) {
    return null;
  }
  if (typeof options.host.setSendTextareaValue !== 'function') {
    return null;
  }

  const chatEl = typeof doc.getElementById === 'function'
    ? doc.getElementById('chat')
    : doc.querySelector?.('#chat') ?? null;
  const templateEl = doc.querySelector?.('#message_template .mes') ?? null;
  if (!chatEl || !templateEl) {
    logger.debug('[PlotPendingDisguise] Missing #chat or #message_template .mes; skipping disguise floors.');
    return null;
  }

  const scheduleTimeout = options.scheduleTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const cancelTimeout = options.cancelTimeout ?? ((handle) => globalThis.clearTimeout(handle));
  const storage = options.storage !== undefined ? options.storage : resolveDefaultStorage();
  const getCurrentIsolationKey = (): string => options.getIsolationKey ? options.getIsolationKey() : (options.isolationKey ?? '');
  const getCurrentDraftKey = (): string => buildPlotDraftKey(options.host.getChatId(), getCurrentIsolationKey());

  let currentNotice: PendingDisguiseNotice = options.notice ?? PLOT_PENDING_NOTICE;
  let userNode: Element | null = null;
  let aiNode: Element | null = null;
  let removeBlock: (() => void) | null = null;
  let textareaCleared = false;

  try {
    ensureStyle(doc);

    const ctx = resolveHostContext(options.getWindow);
    const userName = String(ctx?.['name1'] ?? options.host.getUserName() ?? '');
    const charName = String(ctx?.['name2'] ?? options.host.getCurrentCharacter()?.name ?? '');

    userNode = buildPendingMessageNode(doc, templateEl, {
      isUser: true,
      name: userName,
      avatarSrc: findLastAvatarSrc(chatEl, true),
      html: formatMessageHtml(ctx, originalText, userName, logger),
      text: originalText,
    });
    aiNode = buildPendingMessageNode(doc, templateEl, {
      isUser: false,
      name: charName,
      avatarSrc: resolveCharacterAvatarSrc(ctx, chatEl),
    });

    chatEl.appendChild(userNode);
    chatEl.appendChild(aiNode);
    const chatHtmlEl = chatEl as HTMLElement;
    if (typeof chatHtmlEl.scrollHeight === 'number') {
      chatHtmlEl.scrollTop = chatHtmlEl.scrollHeight;
    }

    const draftKey = getCurrentDraftKey();
    const pendingDraft: PlotDraftRecord = {
      original: originalText,
      expected: originalText,
      fromIndex: options.host.getChatLength(),
    };
    if (draftKey && storage) {
      try {
        storage.setItem(draftKey, JSON.stringify(pendingDraft));
      } catch {
        // Non-fatal storage quota / privacy error.
      }
    }

    if (!options.host.setSendTextareaValue('')) {
      userNode.remove();
      aiNode.remove();
      return null;
    }
    textareaCleared = true;

    removeBlock = installSendBlock(doc, () => currentNotice, clock, options.onNotice);

    const createdUser = userNode;
    const createdAi = aiNode;
    const unblock = removeBlock;
    let released = false;
    let writeOk = true;

    const handle: PlotPendingDisguiseHandle = {
      originalText,
      setNotice(notice: PendingDisguiseNotice): void {
        if (notice && typeof notice.message === 'string' && typeof notice.title === 'string') {
          currentNotice = notice;
        }
      },
      release(textForHost: string): boolean {
        if (released) return writeOk;
        released = true;
        if (activeDisguiseByDoc.get(doc) === handle) {
          activeDisguiseByDoc.delete(doc);
        }
        unblock();
        createdUser.remove();
        createdAi.remove();

        if (draftKey && draftKey !== getCurrentDraftKey()) {
          writeOk = false;
          return false;
        }

        const draft = options.host.getSendTextareaValue?.() ?? '';
        if (draftKey && storage && textForHost) {
          try {
            storage.setItem(
              draftKey,
              JSON.stringify({ ...pendingDraft, expected: textForHost }),
            );
          } catch {
            // Keep original draft record.
          }
        }

        writeOk = options.host.setSendTextareaValue?.(textForHost) ?? false;
        if (!writeOk) {
          logger.warn('[PlotPendingDisguise] Failed to write textForHost back to #send_textarea on release.');
        } else if (draft && draft !== textForHost) {
          scheduleDraftRestore({
            doc,
            host: options.host,
            draft,
            draftKey,
            getCurrentDraftKey,
            logger,
            scheduleTimeout,
            cancelTimeout,
          });
        }
        return writeOk;
      },
    };

    activeDisguiseByDoc.set(doc, handle);
    return handle;
  } catch (error: unknown) {
    logger.warn('[PlotPendingDisguise] Failed to create disguise floors; restoring original send flow:', error);
    try { removeBlock?.(); } catch { /* ignore */ }
    try { userNode?.remove(); } catch { /* ignore */ }
    try { aiNode?.remove(); } catch { /* ignore */ }
    if (textareaCleared) {
      options.host.setSendTextareaValue?.(originalText);
    }
    return null;
  }
}
