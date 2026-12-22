/**
 * Chat host gateway.
 *
 * Wraps the live SillyTavern/TauriTavern chat surface behind an injectable
 * context getter. Reads degrade to safe defaults when the host or individual
 * fields are unavailable; host mutations report success as a boolean and
 * never throw for missing host capabilities.
 */

import { CHAT_IDENTITY_FALLBACK } from '../../core/constants';
import type { ChatMessage, HostContext } from '../../core/types/host';
import { logWarn } from '../../core/utils/logger';

export type HostContextGetter = () => HostContext | undefined;

export interface ChatGateway {
  /** Live host chat array reference, or an empty array when unavailable. */
  getChatMessages(): ChatMessage[];
  /**
   * Normalized active chat id. Empty string when no chat is loaded; when the
   * host context exposes neither `getCurrentChatId` nor `chatId`, falls back to
   * `CHAT_IDENTITY_FALLBACK` like the legacy storage identity contract.
   */
  getChatId(): string;
  getChatLength(): number;
  /** Returns false when `saveChat` is unavailable, returns false, or rejects. */
  saveChat(): Promise<boolean>;
  /** Shallow-merges `patch` into the message, refreshes the host view, emits `MESSAGE_UPDATED`, then saves. */
  updateMessage(index: number, patch: Partial<ChatMessage>): Promise<boolean>;
  /** Uses the host `deleteMessage` when present; otherwise splices, saves, and emits `MESSAGE_DELETED`. */
  deleteMessage(index: number): Promise<boolean>;
  isGenerating(): boolean;
  /** Returns false when `stopGeneration` is unavailable, reports false, or throws. */
  stopGeneration(): boolean;
  /** Appends a user message, persists it, emits send/render events, and triggers host generation. */
  sendUserMessage(text: string): Promise<boolean>;
}

interface HostChatExtras {
  deleteMessage?: (id: number, swipeDeletionIndex?: number, askConfirmation?: boolean) => unknown;
  updateMessageBlock?: (messageId: number, message: ChatMessage, options?: { rerenderMessage?: boolean }) => unknown;
  addOneMessage?: (message: ChatMessage, options?: Record<string, unknown>) => unknown;
  generate?: (type: string, options?: Record<string, unknown>) => unknown;
  isGenerating?: boolean | (() => unknown);
}

const MESSAGE_EVENT_FALLBACKS = {
  MESSAGE_UPDATED: 'message_updated',
  MESSAGE_DELETED: 'message_deleted',
  MESSAGE_SENT: 'message_sent',
  USER_MESSAGE_RENDERED: 'user_message_rendered',
} as const;

type MessageEventKey = keyof typeof MESSAGE_EVENT_FALLBACKS;

function defaultHostContextGetter(): HostContext | undefined {
  try {
    return (globalThis as { SillyTavern?: { getContext?: () => HostContext | undefined } })
      .SillyTavern?.getContext?.();
  } catch {
    return undefined;
  }
}

function readContext(getContext: HostContextGetter): HostContext | undefined {
  try {
    const context = getContext();
    return context && typeof context === 'object' && !Array.isArray(context) ? context : undefined;
  } catch {
    return undefined;
  }
}

function getChatList(context: HostContext | undefined): ChatMessage[] {
  return context && Array.isArray(context.chat) ? context.chat : [];
}

function normalizeChatId(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return '';
  const id = value.trim();
  if (!id) return '';
  const lower = id.toLowerCase();
  return lower === 'null' || lower === 'undefined' ? '' : id;
}

function resolveChatId(context: HostContext | undefined): string {
  if (!context) return '';
  const hasGetter = typeof context.getCurrentChatId === 'function';
  const hasChatIdProperty = Object.prototype.hasOwnProperty.call(context, 'chatId');
  // Distinguish "host exposes no chat identity API" from "API present but no chat is open".
  if (!hasGetter && !hasChatIdProperty) return CHAT_IDENTITY_FALLBACK;
  if (typeof context.getCurrentChatId === 'function') {
    try {
      const viaGetter = normalizeChatId(context.getCurrentChatId());
      if (viaGetter) return viaGetter;
    } catch {
      // Fall through to the chatId property.
    }
  }
  return normalizeChatId(context.chatId);
}

async function invokeHostSave(context: HostContext): Promise<boolean> {
  const result: unknown = await context.saveChat();
  return result !== false;
}

function resolveEventName(context: HostContext, key: MessageEventKey): string {
  const configured = context.eventTypes?.[key];
  return typeof configured === 'string' && configured ? configured : MESSAGE_EVENT_FALLBACKS[key];
}

async function emitHostEvent(context: HostContext, key: MessageEventKey, ...args: unknown[]): Promise<void> {
  const eventSource = context.eventSource;
  if (!eventSource || typeof eventSource.emit !== 'function') return;
  try {
    await Promise.resolve(eventSource.emit(resolveEventName(context, key), ...args));
  } catch (error) {
    logWarn(`[ChatGateway] 事件 ${resolveEventName(context, key)} 派发失败:`, error);
  }
}

function readGeneratingFlag(context: HostContext | undefined): boolean {
  if (!context) return false;
  const extras = context as HostContext & HostChatExtras;
  if (typeof extras.isGenerating === 'function') {
    try {
      return Boolean(extras.isGenerating());
    } catch {
      return false;
    }
  }
  if (typeof extras.isGenerating === 'boolean') return extras.isGenerating;
  // TauriTavern mirrors generation state onto body[data-generating] via deactivate/activateSendButtons.
  const documentLike = (globalThis as {
    document?: { body?: { dataset?: Record<string, string | undefined> } };
  }).document;
  return documentLike?.body?.dataset?.generating === 'true';
}

function isValidMessageIndex(chat: ChatMessage[], index: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < chat.length;
}

function isMessagePatch(value: unknown): value is Partial<ChatMessage> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function triggerHostGeneration(context: HostContext): void {
  const extras = context as HostContext & HostChatExtras;
  try {
    let pending: unknown;
    if (typeof extras.generate === 'function') {
      pending = extras.generate('normal');
    } else if (typeof context.executeSlashCommandsWithOptions === 'function') {
      pending = context.executeSlashCommandsWithOptions('/trigger');
    } else {
      return;
    }
    if (pending && typeof (pending as PromiseLike<unknown>).then === 'function') {
      Promise.resolve(pending).catch((error: unknown) => {
        logWarn('[ChatGateway] 触发宿主生成失败:', error);
      });
    }
  } catch (error) {
    logWarn('[ChatGateway] 触发宿主生成失败:', error);
  }
}

export function createChatGateway(getContext: HostContextGetter = defaultHostContextGetter): ChatGateway {
  const read = (): HostContext | undefined => readContext(getContext);

  return {
    getChatMessages(): ChatMessage[] {
      return getChatList(read());
    },

    getChatId(): string {
      return resolveChatId(read());
    },

    getChatLength(): number {
      return getChatList(read()).length;
    },

    async saveChat(): Promise<boolean> {
      const context = read();
      if (!context || typeof context.saveChat !== 'function') return false;
      try {
        return await invokeHostSave(context);
      } catch (error) {
        logWarn('[ChatGateway] 宿主 saveChat 调用失败:', error);
        return false;
      }
    },

    async updateMessage(index: number, patch: Partial<ChatMessage>): Promise<boolean> {
      const context = read();
      if (!context) return false;
      const chat = getChatList(context);
      if (!isValidMessageIndex(chat, index) || !isMessagePatch(patch)) return false;
      const message = chat[index];
      if (!message || typeof message !== 'object' || Array.isArray(message)) return false;

      Object.assign(message, patch);

      const extras = context as HostContext & HostChatExtras;
      if (typeof extras.updateMessageBlock === 'function') {
        try {
          extras.updateMessageBlock(index, message, { rerenderMessage: true });
        } catch (error) {
          logWarn('[ChatGateway] 刷新楼层显示失败:', error);
        }
      }
      await emitHostEvent(context, 'MESSAGE_UPDATED', index);

      if (typeof context.saveChat === 'function') {
        try {
          if (!(await invokeHostSave(context))) return false;
        } catch (error) {
          logWarn('[ChatGateway] 更新消息后保存失败:', error);
          return false;
        }
      }
      return true;
    },

    async deleteMessage(index: number): Promise<boolean> {
      const context = read();
      if (!context) return false;
      const chat = getChatList(context);
      if (!isValidMessageIndex(chat, index)) return false;

      const extras = context as HostContext & HostChatExtras;
      if (typeof extras.deleteMessage === 'function') {
        try {
          await Promise.resolve(extras.deleteMessage(index));
          return true;
        } catch (error) {
          logWarn('[ChatGateway] 宿主 deleteMessage 调用失败:', error);
          return false;
        }
      }

      const [removed] = chat.splice(index, 1);
      if (typeof context.saveChat === 'function') {
        try {
          if (!(await invokeHostSave(context))) {
            chat.splice(index, 0, removed);
            return false;
          }
        } catch (error) {
          chat.splice(index, 0, removed);
          logWarn('[ChatGateway] 删除消息后保存失败:', error);
          return false;
        }
      }
      await emitHostEvent(context, 'MESSAGE_DELETED', chat.length);
      return true;
    },

    isGenerating(): boolean {
      return readGeneratingFlag(read());
    },

    stopGeneration(): boolean {
      const context = read();
      if (!context || typeof context.stopGeneration !== 'function') return false;
      try {
        const result: unknown = context.stopGeneration();
        return result !== false;
      } catch (error) {
        logWarn('[ChatGateway] 宿主 stopGeneration 调用失败:', error);
        return false;
      }
    },

    async sendUserMessage(text: string): Promise<boolean> {
      const context = read();
      if (!context || !Array.isArray(context.chat)) return false;
      const chat = context.chat;
      const content = typeof text === 'string' ? text : text == null ? '' : String(text);
      if (!content.trim()) return false;

      const userName = typeof context.name1 === 'string' && context.name1.trim() ? context.name1 : '用户';
      const message: ChatMessage = {
        name: userName,
        is_user: true,
        is_system: false,
        send_date: new Date().toISOString(),
        mes: content,
        extra: {},
      };
      chat.push(message);
      const index = chat.length - 1;
      if (context.chatMetadata && typeof context.chatMetadata === 'object' && !Array.isArray(context.chatMetadata)) {
        context.chatMetadata.tainted = true;
      }

      if (typeof context.saveChat === 'function') {
        try {
          if (!(await invokeHostSave(context))) {
            chat.splice(index, 1);
            return false;
          }
        } catch (error) {
          chat.splice(index, 1);
          logWarn('[ChatGateway] 发送用户消息后保存失败:', error);
          return false;
        }
      }

      await emitHostEvent(context, 'MESSAGE_SENT', index);
      const extras = context as HostContext & HostChatExtras;
      if (typeof extras.addOneMessage === 'function') {
        try {
          extras.addOneMessage(message);
        } catch (error) {
          logWarn('[ChatGateway] 渲染用户消息失败:', error);
        }
      }
      await emitHostEvent(context, 'USER_MESSAGE_RENDERED', index);
      triggerHostGeneration(context);
      return true;
    },
  };
}

const defaultChatGateway = createChatGateway();

export function getChatMessages(): ChatMessage[] {
  return defaultChatGateway.getChatMessages();
}

export function getChatId(): string {
  return defaultChatGateway.getChatId();
}

export function getChatLength(): number {
  return defaultChatGateway.getChatLength();
}

export function saveChat(): Promise<boolean> {
  return defaultChatGateway.saveChat();
}

export function updateMessage(index: number, patch: Partial<ChatMessage>): Promise<boolean> {
  return defaultChatGateway.updateMessage(index, patch);
}

export function deleteMessage(index: number): Promise<boolean> {
  return defaultChatGateway.deleteMessage(index);
}

export function isGenerating(): boolean {
  return defaultChatGateway.isGenerating();
}

export function stopGeneration(): boolean {
  return defaultChatGateway.stopGeneration();
}

export function sendUserMessage(text: string): Promise<boolean> {
  return defaultChatGateway.sendUserMessage(text);
}
