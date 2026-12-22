/**
 * Chat history, host save scheduling, table-data lookup/cleanup and chat-scoped metadata.
 *
 * Authority rules (mirrors persisted contracts):
 * - `SillyTavern.getContext().chat` is the live message array.
 * - `chatMetadata` is authoritative for scoped config / sheet guide; `chat[0]` only fills missing legacy slots.
 * - Metadata owner fields use `${field}__chatId` to prevent cross-chat container reuse.
 */

import {
  CHAT_IDENTITY_FALLBACK,
  CHAT_SCOPED_CONFIG_KEY,
  CHAT_SCOPED_CONFIG_VERSION,
  CHAT_SHEET_GUIDE_KEY,
  CHAT_SHEET_GUIDE_VERSION,
  LEGACY_FLAT_DATA_KEYS,
  LEGACY_IDENTITY_KEY,
  getChatMetadataOwnerField,
} from '../../core/constants';
import type { ChatMessage, HostContext } from '../../core/types/host';
import type { IsolationTagData } from '../../core/types/storage';
import { deepClone, safeJsonParse } from '../../core/utils/json';
import { logWarn } from '../../core/utils/logger';
import {
  hasAnyTableData,
  listIsolationKeysOnMessage,
  readIsolatedSlot,
  writeIsolatedSlot,
} from './frame-codec';

type MessageRecord = Record<string, unknown>;

interface SillyTavernGlobal {
  getContext?: () => HostContext | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function getHostContext(): HostContext | undefined {
  const global = globalThis as typeof globalThis & { SillyTavern?: SillyTavernGlobal };
  try {
    const context = global.SillyTavern?.getContext?.();
    return context && typeof context === 'object' ? context : undefined;
  } catch {
    return undefined;
  }
}

// ─── Chat array access ────────────────────────────────────────────────────

export function getChatArray(): ChatMessage[] {
  const chat = getHostContext()?.chat;
  return Array.isArray(chat) ? chat : [];
}

export function getChatLength(): number {
  return getChatArray().length;
}

export function getChatMessage(index: number): ChatMessage | null {
  const chat = getChatArray();
  if (!Number.isInteger(index) || index < 0 || index >= chat.length) return null;
  return chat[index] ?? null;
}

export function getLastMessageIndex(): number {
  return Math.max(0, getChatLength() - 1);
}

function hasHostChatIdSource(context: HostContext | undefined): boolean {
  if (!context) return false;
  if (typeof context.getCurrentChatId === 'function') return true;
  return context.chatId !== undefined && context.chatId !== null;
}

export function getActiveChatId(): string {
  const context = getHostContext();
  if (!context) return '';
  try {
    if (typeof context.getCurrentChatId === 'function') {
      const id = String(context.getCurrentChatId() ?? '').trim();
      return id && id !== 'null' ? id : '';
    }
    if (context.chatId !== undefined && context.chatId !== null) {
      const id = String(context.chatId).trim();
      return id && id !== 'null' ? id : '';
    }
  } catch {
    return '';
  }
  return '';
}

/** Returns `''` without a first message; falls back to `__host_without_chat_id__` when no chat id API exists. */
export function getActiveChatStorageIdentity(chat: unknown[] = getChatArray()): string {
  const first = Array.isArray(chat) && chat.length > 0 && isRecord(chat[0]) ? chat[0] : null;
  if (!first) return '';
  if (hasHostChatIdSource(getHostContext())) return getActiveChatId();
  return CHAT_IDENTITY_FALLBACK;
}

export function hasActiveChatContext(chat: unknown[] = getChatArray()): boolean {
  return !!getActiveChatStorageIdentity(chat);
}

export async function setChatMessages(
  messages: ChatMessage[],
  options?: { refresh?: 'none' | 'affected' | 'all' | string },
): Promise<boolean> {
  const context = getHostContext();
  if (typeof context?.setChatMessages !== 'function') return false;
  await context.setChatMessages(messages, options);
  return true;
}

// ─── Chat save scheduler (serialized, debounced or immediate) ─────────────

export const CHAT_SAVE_DEBOUNCE_MS = 300;

let saveChain: Promise<void> = Promise.resolve();
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let changeEpoch = 0;
let savedEpoch = 0;

function clearDebounceTimer(): void {
  if (debounceTimer === null) return;
  clearTimeout(debounceTimer);
  debounceTimer = null;
}

function enqueueHostSave(strict: boolean, onlyIfDirty: boolean): Promise<void> {
  const task = saveChain.then(async () => {
    if (onlyIfDirty && savedEpoch >= changeEpoch) return;
    const targetEpoch = changeEpoch;
    const context = getHostContext();
    if (typeof context?.saveChat !== 'function') {
      if (strict) throw new Error('宿主 saveChat 不可用，无法保存聊天。');
      logWarn('[聊天历史] 宿主 saveChat 不可用，跳过保存。');
      return;
    }
    await context.saveChat();
    if (targetEpoch > savedEpoch) savedEpoch = targetEpoch;
  });
  saveChain = task.catch((): void => undefined);
  return task;
}

/** Marks the chat dirty and coalesces host saves into one call after `delayMs`. */
export function saveChatDebounced(delayMs: number = CHAT_SAVE_DEBOUNCE_MS): void {
  changeEpoch += 1;
  clearDebounceTimer();
  const delay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : CHAT_SAVE_DEBOUNCE_MS;
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void enqueueHostSave(false, true).catch((error) => logWarn('[聊天历史] 延迟保存聊天失败:', error));
  }, delay);
}

/** Cancels any pending debounce and saves through the host immediately; throws on failure. */
export function saveChatImmediate(): Promise<void> {
  clearDebounceTimer();
  changeEpoch += 1;
  return enqueueHostSave(true, false);
}

export function hasPendingChatSave(): boolean {
  return savedEpoch < changeEpoch;
}

/** Best-effort flush for page-hide/unload paths; never throws and keeps dirty state on failure. */
export async function flushPendingChatSave(): Promise<void> {
  clearDebounceTimer();
  try {
    if (savedEpoch < changeEpoch) await enqueueHostSave(false, true);
    else await saveChain.catch((): void => undefined);
  } catch (error) {
    logWarn('[聊天历史] 刷新待保存聊天失败，改动保留到下一次:', error);
  }
}

export function resetChatSaveSchedulerForTests(): void {
  clearDebounceTimer();
  saveChain = Promise.resolve();
  changeEpoch = 0;
  savedEpoch = 0;
}

// ─── Table-data message lookup ────────────────────────────────────────────

export interface TableMessageLocation {
  index: number;
  /** Number of AI floors in `chat[0..index]` (wide definition, matching legacy floor ordinals). */
  aiFloor: number;
  message: ChatMessage;
  slot: IsolationTagData;
}

export interface FindTableMessageOptions {
  minIndex?: number;
  maxIndex?: number;
  includeUserMessages?: boolean;
}

/** Wide AI-floor definition: excludes user, system-hidden, and tool-role messages. */
export function isAiFloorMessage(message: unknown): boolean {
  if (!isRecord(message)) return false;
  if (message.is_user) return false;
  if (message.is_system) return false;
  if (message.role === 'tool') return false;
  return true;
}

export function countAiFloors(chat: readonly ChatMessage[], upToIndex: number = (chat?.length ?? 0) - 1): number {
  if (!Array.isArray(chat)) return 0;
  const end = Math.min(chat.length - 1, Math.max(-1, Math.trunc(Number(upToIndex))));
  let count = 0;
  for (let index = 0; index <= end; index += 1) {
    if (isAiFloorMessage(chat[index])) count += 1;
  }
  return count;
}

export function getAiFloorForMessageIndex(chat: readonly ChatMessage[], messageIndex: number): number {
  if (!Number.isInteger(messageIndex) || messageIndex < 0) return 0;
  return countAiFloors(chat, messageIndex);
}

/** Lists data-bearing messages for an isolation key in ascending message-index order. */
export function listTableMessages(
  chat: readonly ChatMessage[],
  isolationKey: string,
  options: FindTableMessageOptions = {},
): TableMessageLocation[] {
  if (!Array.isArray(chat) || typeof isolationKey !== 'string') return [];
  const minIndex = Number.isInteger(options.minIndex) ? Math.max(0, Number(options.minIndex)) : 0;
  const requestedMax = Number.isInteger(options.maxIndex) ? Number(options.maxIndex) : chat.length - 1;
  const maxIndex = Math.min(chat.length - 1, requestedMax);
  if (maxIndex < minIndex || maxIndex < 0) return [];

  const includeUser = options.includeUserMessages === true;
  const result: TableMessageLocation[] = [];
  let aiFloor = 0;
  for (let index = 0; index <= maxIndex; index += 1) {
    const message = chat[index];
    if (isAiFloorMessage(message)) aiFloor += 1;
    if (index < minIndex || !isRecord(message)) continue;
    if (!includeUser && message.is_user) continue;
    if (!hasAnyTableData(message, isolationKey)) continue;
    const slot = readIsolatedSlot(message, isolationKey);
    if (!slot) continue;
    result.push({ index, aiFloor, message, slot });
  }
  return result;
}

export function findLatestTableMessage(
  chat: readonly ChatMessage[],
  isolationKey: string,
  options: FindTableMessageOptions = {},
): TableMessageLocation | null {
  const locations = listTableMessages(chat, isolationKey, options);
  return locations.length > 0 ? locations[locations.length - 1] : null;
}

export function findLatestTableMessageIndex(
  chat: readonly ChatMessage[],
  isolationKey: string,
  options: FindTableMessageOptions = {},
): number {
  return findLatestTableMessage(chat, isolationKey, options)?.index ?? -1;
}

// ─── Isolation key cleanup ────────────────────────────────────────────────

export interface RemoveIsolationKeyOptions {
  /** Also remove legacy flat fields whose identity matches the key (default true). */
  includeLegacyFields?: boolean;
  includeUserMessages?: boolean;
}

export interface IsolationCleanupResult {
  removedKeys: string[];
  changedMessages: number;
}

function legacyMessageMatchesIsolation(message: MessageRecord, isolationKey: string): boolean {
  const identity = message[LEGACY_IDENTITY_KEY];
  if (isolationKey === '') return !identity;
  return identity === isolationKey;
}

function hasLegacyFlatFields(message: MessageRecord): boolean {
  return LEGACY_FLAT_DATA_KEYS.some((field) => hasOwn(message, field));
}

function removeIsolationKeyFromMessage(
  message: MessageRecord,
  isolationKey: string,
  includeLegacyFields: boolean,
): boolean {
  let changed = false;
  try {
    if (writeIsolatedSlot(message as ChatMessage, isolationKey, null)) changed = true;
  } catch (error) {
    logWarn(`[聊天历史] 跳过无法解析的隔离容器，未删除隔离键 ${isolationKey}:`, error);
  }
  if (includeLegacyFields && legacyMessageMatchesIsolation(message, isolationKey) && hasLegacyFlatFields(message)) {
    for (const field of LEGACY_FLAT_DATA_KEYS) {
      if (!hasOwn(message, field)) continue;
      delete message[field];
      changed = true;
    }
  }
  return changed;
}

export function listIsolationKeysInChat(
  chat: readonly ChatMessage[],
  options: Pick<RemoveIsolationKeyOptions, 'includeUserMessages'> = {},
): string[] {
  if (!Array.isArray(chat)) return [];
  const includeUser = options.includeUserMessages === true;
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const message of chat) {
    if (!isRecord(message)) continue;
    if (!includeUser && message.is_user) continue;
    for (const key of listIsolationKeysOnMessage(message)) {
      if (seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

export function removeIsolationKeyFromChat(
  chat: readonly ChatMessage[],
  isolationKey: string,
  options: RemoveIsolationKeyOptions = {},
): IsolationCleanupResult {
  if (!Array.isArray(chat) || typeof isolationKey !== 'string') return { removedKeys: [], changedMessages: 0 };
  const includeLegacyFields = options.includeLegacyFields !== false;
  const includeUser = options.includeUserMessages === true;
  const changedIndices = new Set<number>();
  for (let index = 0; index < chat.length; index += 1) {
    const message = chat[index];
    if (!isRecord(message)) continue;
    if (!includeUser && message.is_user) continue;
    if (removeIsolationKeyFromMessage(message, isolationKey, includeLegacyFields)) changedIndices.add(index);
  }
  return {
    removedKeys: changedIndices.size > 0 ? [isolationKey] : [],
    changedMessages: changedIndices.size,
  };
}

/** Removes every isolation key in the chat that is not present in `keepKeys`. */
export function cleanupDormantIsolationKeys(
  chat: readonly ChatMessage[],
  keepKeys: Iterable<string>,
  options: RemoveIsolationKeyOptions = {},
): IsolationCleanupResult {
  if (!Array.isArray(chat)) return { removedKeys: [], changedMessages: 0 };
  const keep = new Set<string>();
  for (const key of keepKeys) {
    if (typeof key === 'string') keep.add(key);
  }
  const dormantKeys = listIsolationKeysInChat(chat, options).filter((key) => !keep.has(key));
  if (dormantKeys.length === 0) return { removedKeys: [], changedMessages: 0 };

  const includeLegacyFields = options.includeLegacyFields !== false;
  const includeUser = options.includeUserMessages === true;
  const changedIndices = new Set<number>();
  const removedKeys: string[] = [];

  for (const key of dormantKeys) {
    let removedAny = false;
    for (let index = 0; index < chat.length; index += 1) {
      const message = chat[index];
      if (!isRecord(message)) continue;
      if (!includeUser && message.is_user) continue;
      if (removeIsolationKeyFromMessage(message, key, includeLegacyFields)) {
        removedAny = true;
        changedIndices.add(index);
      }
    }
    if (removedAny) removedKeys.push(key);
  }
  return { removedKeys, changedMessages: changedIndices.size };
}

// ─── Chat-scoped metadata containers (scoped config + sheet guide) ────────

export interface ChatMetadataFieldSnapshot {
  field: string;
  ownerField: string;
  fieldExisted: boolean;
  fieldValue: unknown;
  ownerExisted: boolean;
  ownerValue: unknown;
}

export interface ChatMetadataFieldsSnapshot {
  metadata: Record<string, unknown> | null;
  fields: ChatMetadataFieldSnapshot[];
}

function getChatMetadata(): Record<string, unknown> | null {
  const metadata = getHostContext()?.chatMetadata;
  return isRecord(metadata) ? metadata : null;
}

function getFirstMessage(chat: unknown[]): Record<string, unknown> | null {
  return Array.isArray(chat) && chat.length > 0 && isRecord(chat[0]) ? chat[0] : null;
}

function readContainer(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  const value = typeof raw === 'string' ? safeJsonParse<unknown>(raw, null) : raw;
  return isRecord(value) ? value : null;
}

function getMetadataOwner(field: string): string {
  const metadata = getChatMetadata();
  return String(metadata?.[getChatMetadataOwnerField(field)] ?? '').trim();
}

function shouldUseChatMetadataContainer(field: string, metadataContainer: Record<string, unknown> | null): boolean {
  if (!metadataContainer) return false;
  const activeChatId = getActiveChatId();
  if (!activeChatId) return true;
  const owner = getMetadataOwner(field);
  if (owner) return owner === activeChatId;
  return true;
}

function cloneContainer(container: Record<string, unknown>): Record<string, unknown> {
  return deepClone(container);
}

function writeChatMetadataField(field: string, value: Record<string, unknown> | null): void {
  const metadata = getChatMetadata();
  if (!metadata) return;
  const ownerField = getChatMetadataOwnerField(field);
  const activeChatId = getActiveChatId();
  const hasContent = !!value && Object.keys(value).length > 0;
  const ownerValue = hasContent && activeChatId ? activeChatId : undefined;
  if (hasContent && value) {
    metadata[field] = value;
    if (ownerValue) metadata[ownerField] = ownerValue;
    else delete metadata[ownerField];
  } else {
    delete metadata[field];
    delete metadata[ownerField];
  }
  try {
    const updater = getHostContext()?.updateChatMetadata;
    if (typeof updater === 'function') {
      updater({ [field]: value || undefined, [ownerField]: ownerValue }, false);
    }
  } catch {
    // Host cache sync failures do not invalidate the local metadata mutation.
  }
}

function mergeObjectSlots(target: Record<string, unknown>, fallback: Record<string, unknown>): boolean {
  let changed = false;
  for (const [key, value] of Object.entries(fallback)) {
    if (hasOwn(target, key)) continue;
    target[key] = deepClone(value);
    changed = true;
  }
  return changed;
}

function mergeLegacyScopedConfigIntoMetadata(
  metadataContainer: Record<string, unknown> | null,
  legacyContainer: Record<string, unknown> | null,
): { container: Record<string, unknown> | null; changed: boolean } {
  if (!metadataContainer && !legacyContainer) return { container: null, changed: false };
  if (!metadataContainer) return { container: cloneContainer(legacyContainer as Record<string, unknown>), changed: true };
  if (!legacyContainer) return { container: cloneContainer(metadataContainer), changed: false };

  const merged = cloneContainer(metadataContainer);
  let changed = false;
  for (const [key, value] of Object.entries(legacyContainer)) {
    if (key === 'version') continue;
    const targetValue = merged[key];
    if (isRecord(value) && isRecord(targetValue)) {
      changed = mergeObjectSlots(targetValue, value) || changed;
    } else if (!hasOwn(merged, key)) {
      merged[key] = deepClone(value);
      changed = true;
    }
  }
  return { container: merged, changed };
}

function mergeLegacyGuideIntoMetadata(
  metadataContainer: Record<string, unknown> | null,
  legacyContainer: Record<string, unknown> | null,
): { container: Record<string, unknown> | null; changed: boolean } {
  if (!metadataContainer && !legacyContainer) return { container: null, changed: false };
  if (!metadataContainer) return { container: cloneContainer(legacyContainer as Record<string, unknown>), changed: true };
  if (!legacyContainer) return { container: cloneContainer(metadataContainer), changed: false };

  const merged = cloneContainer(metadataContainer);
  const legacyTags = legacyContainer.tags;
  if (isRecord(legacyTags)) {
    if (!isRecord(merged.tags)) merged.tags = {};
    const changed = mergeObjectSlots(merged.tags as Record<string, unknown>, legacyTags);
    return { container: merged, changed };
  }
  return { container: merged, changed: false };
}

function readChatFieldSources(
  chat: unknown[],
  field: string,
): { metadataContainer: Record<string, unknown> | null; legacyContainer: Record<string, unknown> | null } | null {
  if (!hasActiveChatContext(chat)) return null;
  const rawMetadataContainer = readContainer(getChatMetadata()?.[field]);
  const first = getFirstMessage(chat);
  const legacyContainer = first ? readContainer(first[field]) : null;
  const metadataContainer = shouldUseChatMetadataContainer(field, rawMetadataContainer) ? rawMetadataContainer : null;
  return { metadataContainer, legacyContainer };
}

export function snapshotChatMetadataFields(fields: readonly string[]): ChatMetadataFieldsSnapshot {
  const metadata = getChatMetadata();
  return {
    metadata,
    fields: fields.map((field) => {
      const ownerField = getChatMetadataOwnerField(field);
      return {
        field,
        ownerField,
        fieldExisted: !!metadata && hasOwn(metadata, field),
        fieldValue: metadata?.[field],
        ownerExisted: !!metadata && hasOwn(metadata, ownerField),
        ownerValue: metadata?.[ownerField],
      };
    }),
  };
}

/** Restores a metadata snapshot and syncs the host metadata cache; safe for rollback only. */
export function restoreChatMetadataFields(snapshot: ChatMetadataFieldsSnapshot, sameChat = true): void {
  const metadata = snapshot.metadata;
  const activeMetadata = getChatMetadata();
  if (!metadata || (!sameChat && metadata === activeMetadata)) return;
  const hostPayload: Record<string, unknown> = {};
  for (const entry of snapshot.fields) {
    if (entry.fieldExisted) metadata[entry.field] = entry.fieldValue;
    else delete metadata[entry.field];
    if (entry.ownerExisted) metadata[entry.ownerField] = entry.ownerValue;
    else delete metadata[entry.ownerField];
    hostPayload[entry.field] = entry.fieldExisted ? entry.fieldValue : undefined;
    hostPayload[entry.ownerField] = entry.ownerExisted ? entry.ownerValue : undefined;
  }
  if (!sameChat || metadata !== activeMetadata) return;
  try {
    const updater = getHostContext()?.updateChatMetadata;
    if (typeof updater === 'function') updater(hostPayload, false);
  } catch {
    // Rollback best effort for host cache sync.
  }
}

function readChatScopedConfigContainer(chat: unknown[], persistLegacyMerge: boolean): Record<string, unknown> | null {
  const sources = readChatFieldSources(chat, CHAT_SCOPED_CONFIG_KEY);
  if (!sources) return null;
  const merged = mergeLegacyScopedConfigIntoMetadata(sources.metadataContainer, sources.legacyContainer);
  if (persistLegacyMerge && merged.changed && merged.container) {
    writeChatMetadataField(CHAT_SCOPED_CONFIG_KEY, merged.container);
  }
  return merged.container;
}

export function getChatScopedConfigContainer(chat: unknown[]): Record<string, unknown> | null {
  return readChatScopedConfigContainer(chat, true);
}

/** Pure transactional read: merges legacy slots without writing back to chatMetadata. */
export function peekChatScopedConfigContainer(chat: unknown[]): Record<string, unknown> | null {
  return readChatScopedConfigContainer(chat, false);
}

function hasLegacyScopedConfigAdditions(
  metadata: Record<string, unknown> | null,
  legacy: Record<string, unknown> | null,
): boolean {
  if (!legacy) return false;
  if (!metadata) return true;
  return Object.keys(legacy).some((key) => {
    if (key === 'version') return false;
    if (!hasOwn(metadata, key)) return true;
    const target = metadata[key];
    const fallback = legacy[key];
    return isRecord(target)
      && isRecord(fallback)
      && Object.keys(fallback).some((slot) => !hasOwn(target, slot));
  });
}

/** Reads a single scoped-config field without cloning multi-MB template archives when possible. */
export function getChatScopedConfigField(chat: unknown[], field: string): unknown {
  const sources = readChatFieldSources(chat, CHAT_SCOPED_CONFIG_KEY);
  if (!sources) return undefined;
  const { metadataContainer, legacyContainer } = sources;
  if (hasLegacyScopedConfigAdditions(metadataContainer, legacyContainer)) {
    const merged = mergeLegacyScopedConfigIntoMetadata(metadataContainer, legacyContainer);
    if (merged.changed && merged.container) writeChatMetadataField(CHAT_SCOPED_CONFIG_KEY, merged.container);
    return merged.container?.[field];
  }
  const project = (container: Record<string, unknown> | null): Record<string, unknown> | null =>
    container ? { [field]: container[field] } : null;
  return mergeLegacyScopedConfigIntoMetadata(project(metadataContainer), project(legacyContainer)).container?.[field];
}

export function normalizeChatScopedConfigContainer(container: unknown): Record<string, unknown> {
  const cloned = deepClone(container);
  const normalized: Record<string, unknown> = isRecord(cloned) ? cloned : {};
  const version = normalized.version as number;
  normalized.version = Number.isFinite(version)
    ? Math.max(CHAT_SCOPED_CONFIG_VERSION, Math.trunc(version))
    : CHAT_SCOPED_CONFIG_VERSION;
  return normalized;
}

export function setChatScopedConfigContainer(chat: unknown[], container: Record<string, unknown> | null): void {
  if (!hasActiveChatContext(chat)) return;
  const first = getFirstMessage(chat);
  if (!first) return;
  writeChatMetadataField(CHAT_SCOPED_CONFIG_KEY, container);
  if (container && Object.keys(container).length > 0) first[CHAT_SCOPED_CONFIG_KEY] = container;
  else delete first[CHAT_SCOPED_CONFIG_KEY];
}

function readChatSheetGuideContainer(chat: unknown[], persistLegacyMerge: boolean): Record<string, unknown> | null {
  const sources = readChatFieldSources(chat, CHAT_SHEET_GUIDE_KEY);
  if (!sources) return null;
  const merged = mergeLegacyGuideIntoMetadata(sources.metadataContainer, sources.legacyContainer);
  if (persistLegacyMerge && merged.changed && merged.container) {
    writeChatMetadataField(CHAT_SHEET_GUIDE_KEY, merged.container);
  }
  return merged.container;
}

export function getChatSheetGuideContainer(chat: unknown[]): Record<string, unknown> | null {
  return readChatSheetGuideContainer(chat, true);
}

/** Pure transactional read: merges legacy slots without writing back to chatMetadata. */
export function peekChatSheetGuideContainer(chat: unknown[]): Record<string, unknown> | null {
  return readChatSheetGuideContainer(chat, false);
}

export function setChatSheetGuideContainer(chat: unknown[], container: Record<string, unknown> | null): void {
  if (!hasActiveChatContext(chat)) return;
  const first = getFirstMessage(chat);
  if (!first) return;
  writeChatMetadataField(CHAT_SHEET_GUIDE_KEY, container);
  if (container && Object.keys(container).length > 0) first[CHAT_SHEET_GUIDE_KEY] = container;
  else delete first[CHAT_SHEET_GUIDE_KEY];
}

/** Applies the persisted sheet-guide version floor without discarding unknown slots. */
export function normalizeChatSheetGuideContainer(container: unknown): Record<string, unknown> {
  const cloned = deepClone(container);
  const normalized: Record<string, unknown> = isRecord(cloned) ? cloned : {};
  const version = normalized.version as number;
  normalized.version = Number.isFinite(version)
    ? Math.max(CHAT_SHEET_GUIDE_VERSION, Math.trunc(version))
    : CHAT_SHEET_GUIDE_VERSION;
  return normalized;
}
