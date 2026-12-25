/**
 * core/ai-floor.ts — Canonical TauriTavern 2.3+ AI floor classification helpers.
 *
 * Handles first-class `{ role: 'tool' }` floors (even after `/unhide` flips
 * `is_system = false`) and distinguishes narrator floors from model output floors.
 *
 * Pure O(1)/O(n) functions with zero allocations and zero dependencies outside core.
 */

import type { ChatMessageRecord } from './contracts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Returns `true` iff `message` is a non-null object representing an AI floor:
 * `!message.is_user && !message.is_system && message.role !== 'tool'`.
 *
 * Correctly excludes TauriTavern 2.3+ `{ role: 'tool' }` floors even when
 * `/unhide` resets `is_system` to `false`.
 */
export function isAiFloor(message: unknown): message is ChatMessageRecord {
  if (!isRecord(message)) return false;
  return !message['is_user'] && !message['is_system'] && message['role'] !== 'tool';
}

/**
 * Counts AI floors in `chat` with a single O(n) loop and zero array copying.
 */
export function countAiFloors(chat: readonly unknown[] | null | undefined): number {
  if (!Array.isArray(chat)) return 0;
  let count = 0;
  for (let i = 0; i < chat.length; i += 1) {
    if (isAiFloor(chat[i])) {
      count += 1;
    }
  }
  return count;
}

/**
 * Returns `true` iff `message` is an AI floor produced by model output
 * (excludes narrator messages where `extra.type === 'narrator'`).
 */
export function isAiModelOutputFloor(message: unknown): message is ChatMessageRecord {
  if (!isAiFloor(message)) return false;
  const extra = message['extra'];
  if (isRecord(extra) && extra['type'] === 'narrator') {
    return false;
  }
  return true;
}

/**
 * Counts AI model-output floors in `chat` with a single O(n) loop and zero array copying.
 */
export function countAiModelOutputFloors(chat: readonly unknown[] | null | undefined): number {
  if (!Array.isArray(chat)) return 0;
  let count = 0;
  for (let i = 0; i < chat.length; i += 1) {
    if (isAiModelOutputFloor(chat[i])) {
      count += 1;
    }
  }
  return count;
}

/**
 * Returns `true` iff `message` is a non-null non-user message that may carry
 * persisted extension data (includes hidden, tool, and narrator floors for
 * safe migration, purge, and snapshot handling).
 */
export function isDataBearingMessage(message: unknown): message is ChatMessageRecord {
  if (!isRecord(message)) return false;
  return !message['is_user'];
}
