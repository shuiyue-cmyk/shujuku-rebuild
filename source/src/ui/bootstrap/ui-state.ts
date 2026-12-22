/**
 * Persistence for UI-local state at `localStorage['acu_v2_ui_state']`.
 * Unknown top-level sections are preserved on write; no schema version key is
 * added. When storage access throws, writes stay authoritative in memory for
 * the rest of the session.
 */
import { UI_STATE_STORAGE_KEY, type UiStatePersisted } from '@core/types/ui';
import { getHostWindow } from './host-document';
import { logWarn } from '@core/utils/logger';

export { UI_STATE_STORAGE_KEY };

type UiStateRecord = Record<string, unknown>;

let memoryFallback: UiStateRecord = {};
let memoryAuthoritative = false;
let warned = false;

function warnOnce(message: string, error: unknown): void {
  if (warned) return;
  warned = true;
  logWarn(message, error);
}

function getStorage(): Storage | null {
  try {
    const win = getHostWindow();
    return (win as unknown as { localStorage?: Storage }).localStorage ?? null;
  } catch (error) {
    memoryAuthoritative = true;
    warnOnce('[UiState] localStorage 不可用，回退到内存存储。', error);
    return null;
  }
}

function readAll(): UiStateRecord {
  if (memoryAuthoritative) return { ...memoryFallback };
  const storage = getStorage();
  if (!storage) return { ...memoryFallback };
  let raw: string | null;
  try {
    raw = storage.getItem(UI_STATE_STORAGE_KEY);
  } catch (error) {
    memoryAuthoritative = true;
    warnOnce('[UiState] 读取 localStorage 失败，回退到内存存储。', error);
    return { ...memoryFallback };
  }
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as UiStateRecord)
      : {};
  } catch {
    return {};
  }
}

function writeAll(next: UiStateRecord): void {
  if (memoryAuthoritative) {
    memoryFallback = { ...next };
    return;
  }
  const storage = getStorage();
  if (!storage) {
    memoryFallback = { ...next };
    return;
  }
  try {
    storage.setItem(UI_STATE_STORAGE_KEY, JSON.stringify(next));
  } catch (error) {
    memoryAuthoritative = true;
    memoryFallback = { ...next };
    warnOnce('[UiState] 写入 localStorage 失败，回退到内存存储。', error);
  }
}

export function readUiSection<T>(section: string): T | undefined {
  const all = readAll();
  return all[section] as T | undefined;
}

export function writeUiSection(section: string, value: unknown): void {
  const all = readAll();
  all[section] = value;
  writeAll(all);
}

export function updateUiSection<T>(section: string, update: (current: T | undefined) => T): void {
  const current = readUiSection<T>(section);
  writeUiSection(section, update(current));
}

export function readWarnLogEnabled(): boolean {
  const devOptions = readUiSection<{ warnLogEnabled?: unknown }>('devOptions');
  return devOptions?.warnLogEnabled === true;
}

export function resetUiStateForTests(): void {
  memoryFallback = {};
  memoryAuthoritative = false;
  warned = false;
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(UI_STATE_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export const readSection = readUiSection;
export const writeSection = writeUiSection;

export type { UiStatePersisted };
