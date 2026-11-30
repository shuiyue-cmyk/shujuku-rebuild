import { jQuery_API_ACU, SillyTavern_API_ACU } from '../../shared/host-api';
import { getSendTextareaValue_ACU, setSendTextareaValue_ACU } from '../../shared/host-input';
import { logDebug_ACU, logWarn_ACU } from '../../shared/utils';
import { showToastr_ACU } from '../theme/toast';

const PENDING_CLASS_ACU = 'acu-plot-pending-mes';
const STYLE_ID_ACU = 'acu-plot-pending-disguise-style';
const DRAFT_RESTORE_TIMEOUT_MS_ACU = 60_000;
const BLOCK_TOAST_INTERVAL_MS_ACU = 2_000;

const PENDING_STYLE_ACU = `
.mes.${PENDING_CLASS_ACU} { pointer-events: none; }
.mes.${PENDING_CLASS_ACU} .mes_buttons,
.mes.${PENDING_CLASS_ACU} .mes_edit_buttons,
.mes.${PENDING_CLASS_ACU} .for_checkbox,
.mes.${PENDING_CLASS_ACU} .del_checkbox,
.mes.${PENDING_CLASS_ACU} .swipe_left,
.mes.${PENDING_CLASS_ACU} .swipe_right,
.mes.${PENDING_CLASS_ACU} .swipeRightBlock,
.mes.${PENDING_CLASS_ACU} .mesIDDisplay,
.mes.${PENDING_CLASS_ACU} .mes_timer,
.mes.${PENDING_CLASS_ACU} .tokenCounterDisplay,
.mes.${PENDING_CLASS_ACU} .mes_ghost,
.mes.${PENDING_CLASS_ACU} .mes_reasoning_details,
.mes.${PENDING_CLASS_ACU} .mes_bias { display: none !important; }
.acu-plot-pending-thinking { animation: acu-plot-pending-pulse 1.4s ease-in-out infinite; }
@keyframes acu-plot-pending-pulse { 0%, 100% { opacity: 0.35; } 50% { opacity: 0.9; } }
@media (prefers-reduced-motion: reduce) { .acu-plot-pending-thinking { animation: none; opacity: 0.7; } }
`;

export interface PendingDisguiseNotice_ACU {
  message: string;
  title: string;
}

export const PLOT_PENDING_NOTICE_ACU: PendingDisguiseNotice_ACU = {
  message: '剧情推进中，完成后会自动发送当前消息。',
  title: '剧情推进',
};

export const SUMMARY_RECALL_PENDING_NOTICE_ACU: PendingDisguiseNotice_ACU = {
  message: '正在召回相关纪要，完成后会自动发送当前消息。',
  title: '纪要召回',
};

const NON_SENDING_GENERATION_TYPES_ACU = new Set(['regenerate', 'swipe', 'impersonate', 'quiet']);

export function isPendingDisguiseGenerationType_ACU(type: unknown): boolean {
  return !NON_SENDING_GENERATION_TYPES_ACU.has(String(type ?? ''));
}

export interface PlotPendingDisguiseGate_ACU {
  disguiseEnabled: boolean;
  generationType: unknown;
  lastIsUserFloor: boolean;
  text: unknown;
}

export function shouldBeginPlotPendingDisguise_ACU(gate: PlotPendingDisguiseGate_ACU): boolean {
  if (!gate || gate.disguiseEnabled !== true) return false;
  if (!isPendingDisguiseGenerationType_ACU(gate.generationType)) return false;
  if (gate.lastIsUserFloor) return false;
  return String(gate.text || '').trim().length > 0;
}

export interface PlotPendingDisguiseHandle_ACU {
  readonly originalText: string;
  setNotice(notice: PendingDisguiseNotice_ACU): void;
  release(textForHost: string): boolean;
}

let activeDisguise_ACU: PlotPendingDisguiseHandle_ACU | null = null;

function getHostContext_ACU(): any {
  const api: any = SillyTavern_API_ACU;
  try {
    return typeof api?.getContext === 'function' ? api.getContext() : api;
  } catch {
    return api;
  }
}

function ensureStyle_ACU(doc: Document): void {
  if (doc.getElementById(STYLE_ID_ACU)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID_ACU;
  style.textContent = PENDING_STYLE_ACU;
  (doc.head || doc.documentElement).appendChild(style);
}

function formatMessageHtml_ACU(ctx: any, text: string, name: string): string | null {
  try {
    if (typeof ctx?.messageFormatting === 'function') {
      return String(ctx.messageFormatting(text, name, false, true, -1));
    }
  } catch (error) {
    logWarn_ACU('[剧情推进] 伪装楼层格式化失败，改用纯文本显示:', error);
  }
  return null;
}

function findLastAvatarSrc_ACU($chat: JQuery<HTMLElement>, isUser: boolean): string {
  const selector = isUser ? '.mes[is_user="true"]' : '.mes[is_user="false"][is_system="false"]';
  return String($chat.children(selector).not(`.${PENDING_CLASS_ACU}`).last().find('.avatar img').attr('src') || '');
}

function buildPendingMessage_ACU(
  jq: JQueryStatic,
  $template: JQuery<HTMLElement>,
  opts: { isUser: boolean; name: string; avatarSrc: string; html?: string | null; text?: string },
): JQuery<HTMLElement> {
  const $mes = $template.clone();
  $mes.addClass(PENDING_CLASS_ACU);
  $mes.attr({ mesid: 'acu-plot-pending', ch_name: opts.name, is_user: String(opts.isUser), is_system: 'false' });
  $mes.find('.name_text').text(opts.name);
  const $img = $mes.find('.avatar img');
  if (opts.avatarSrc) $img.attr('src', opts.avatarSrc);
  else $img.css('visibility', 'hidden');
  const $text = $mes.find('.mes_text').empty();
  if (opts.isUser) {
    if (opts.html != null) $text.html(opts.html);
    else $text.text(opts.text || '');
  } else {
    $text.append(jq('<span>', {
      class: 'acu-plot-pending-thinking',
      role: 'status',
      'aria-live': 'polite',
      text: '思考中…',
    }));
  }
  return $mes;
}

function scheduleDraftRestore_ACU(jq: JQueryStatic, draft: string): void {
  const ns = '.acuPlotPendingDraft';
  const $textarea = jq('#send_textarea');
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (restore: boolean) => {
    if (done) return;
    done = true;
    $textarea.off(ns);
    if (timer) clearTimeout(timer);
    if (!restore) {
      logWarn_ACU('[剧情推进] 宿主未读取发送框，伪装期间输入的草稿未还原。');
      return;
    }
    setTimeout(() => {
      if (!getSendTextareaValue_ACU()) setSendTextareaValue_ACU(draft);
    }, 0);
  };
  $textarea.on(`input${ns}`, () => {
    if (getSendTextareaValue_ACU() === '') finish(true);
  });
  timer = setTimeout(() => finish(getSendTextareaValue_ACU() === ''), DRAFT_RESTORE_TIMEOUT_MS_ACU);
}

function resolveCharacterAvatarSrc_ACU(ctx: any, $chat: JQuery<HTMLElement>): string {
  const fromChat = findLastAvatarSrc_ACU($chat, false);
  if (fromChat) return fromChat;
  try {
    const character = ctx?.characters?.[ctx?.characterId];
    if (character?.avatar && character.avatar !== 'none' && typeof ctx?.getThumbnailUrl === 'function') {
      return String(ctx.getThumbnailUrl('avatar', character.avatar));
    }
  } catch {  }
  return '';
}

function installSendBlock_ACU(doc: Document, getNotice: () => PendingDisguiseNotice_ACU): () => void {
  let lastToastAt = 0;
  const notify = () => {
    const now = Date.now();
    if (now - lastToastAt < BLOCK_TOAST_INTERVAL_MS_ACU) return;
    lastToastAt = now;
    const notice = getNotice();
    showToastr_ACU('info', notice.message, notice.title);
  };
  const onClick = (e: Event) => {
    const target = e.target as Element | null;
    if (!target || typeof target.closest !== 'function' || !target.closest('#send_but')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    notify();
  };
  const onKeydown = (e: KeyboardEvent) => {
    const target = e.target as Element | null;
    if (!target || target.id !== 'send_textarea') return;
    if ((e.key !== 'Enter' && e.key !== 'NumpadEnter') || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    notify();
  };
  doc.addEventListener('click', onClick, true);
  doc.addEventListener('keydown', onKeydown, true);
  return () => {
    doc.removeEventListener('click', onClick, true);
    doc.removeEventListener('keydown', onKeydown, true);
  };
}

export function beginPlotPendingDisguise_ACU(
  originalText: string,
  options: { notice?: PendingDisguiseNotice_ACU } = {},
): PlotPendingDisguiseHandle_ACU | null {
  const jq = jQuery_API_ACU;
  if (activeDisguise_ACU || !jq || !String(originalText || '').trim()) return null;

  let currentNotice: PendingDisguiseNotice_ACU = options.notice || PLOT_PENDING_NOTICE_ACU;
  let $nodes: JQuery<HTMLElement> | null = null;
  let removeBlock: (() => void) | null = null;
  let textareaCleared = false;
  try {
    const $chat = jq('#chat');
    const $template = jq('#message_template .mes').first() as JQuery<HTMLElement>;
    if (!$chat.length || !$template.length) {
      logDebug_ACU('[剧情推进] 未找到 #chat 或消息模板，跳过伪装楼层。');
      return null;
    }
    const doc = $chat[0].ownerDocument || document;
    ensureStyle_ACU(doc);

    const ctx = getHostContext_ACU();
    const userName = String(ctx?.name1 || '');
    const charName = String(ctx?.name2 || '');
    const $user = buildPendingMessage_ACU(jq, $template, {
      isUser: true,
      name: userName,
      avatarSrc: findLastAvatarSrc_ACU($chat, true),
      html: formatMessageHtml_ACU(ctx, originalText, userName),
      text: originalText,
    });
    const $ai = buildPendingMessage_ACU(jq, $template, {
      isUser: false,
      name: charName,
      avatarSrc: resolveCharacterAvatarSrc_ACU(ctx, $chat),
    });
    $nodes = $user.add($ai);
    $chat.append($nodes);
    $chat.scrollTop($chat[0].scrollHeight);

    if (!setSendTextareaValue_ACU('')) {
      $nodes.remove();
      return null;
    }
    textareaCleared = true;
    removeBlock = installSendBlock_ACU(doc, () => currentNotice);

    const nodes = $nodes;
    const unblock = removeBlock;
    let released = false;
    let writeOk = true;
    const handle: PlotPendingDisguiseHandle_ACU = {
      originalText,
      setNotice(notice: PendingDisguiseNotice_ACU): void {
        if (notice && typeof notice.message === 'string' && typeof notice.title === 'string') {
          currentNotice = notice;
        }
      },
      release(textForHost: string): boolean {
        if (released) return writeOk;
        released = true;
        if (activeDisguise_ACU === handle) activeDisguise_ACU = null;
        unblock();
        nodes.remove();
        const draft = getSendTextareaValue_ACU();
        writeOk = setSendTextareaValue_ACU(textForHost);
        if (!writeOk) {
          logWarn_ACU('[剧情推进] 伪装结束时写回发送框失败，宿主将读取到当前发送框内容。');
        } else if (draft && draft !== textForHost) {
          scheduleDraftRestore_ACU(jq, draft);
        }
        return writeOk;
      },
    };
    activeDisguise_ACU = handle;
    return handle;
  } catch (error) {
    logWarn_ACU('[剧情推进] 伪装楼层创建失败，恢复原有发送流程:', error);
    try { removeBlock?.(); } catch {  }
    try { $nodes?.remove(); } catch {  }
    if (textareaCleared) setSendTextareaValue_ACU(originalText);
    return null;
  }
}
