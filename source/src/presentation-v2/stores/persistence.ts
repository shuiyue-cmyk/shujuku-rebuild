import { ACU_V2_STORAGE_KEY } from '../../shared/v2-ui-state';
import { logWarn_ACU } from '../../shared/utils';

type UiState = Record<string, unknown>;

let memoryFallback: UiState = {};
let warned = false;

function getStorage(): Storage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch (err) {
    if (!warned) {
      logWarn_ACU('[ACU-V2] localStorage unavailable; falling back to memory.', err);
      warned = true;
    }
    return null;
  }
}

function readAll(): UiState {
  const storage = getStorage();
  if (!storage) return { ...memoryFallback };
  const raw = storage.getItem(ACU_V2_STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as UiState) : {};
  } catch {
    return {};
  }
}

function writeAll(next: UiState): void {
  const storage = getStorage();
  if (!storage) {
    memoryFallback = { ...next };
    return;
  }
  try {
    storage.setItem(ACU_V2_STORAGE_KEY, JSON.stringify(next));
  } catch (err) {
    if (!warned) {
      logWarn_ACU('[ACU-V2] localStorage write failed; falling back to memory.', err);
      warned = true;
    }
    memoryFallback = { ...next };
  }
}

export function readSection<T>(sectionKey: string): T | undefined {
  const all = readAll();
  return all[sectionKey] as T | undefined;
}

export function writeSection(sectionKey: string, value: unknown): void {
  const all = readAll();
  all[sectionKey] = value;
  writeAll(all);
}

export function __resetPersistenceForTests(): void {
  memoryFallback = {};
  warned = false;
  const storage = getStorage();
  if (storage) {
    try {
      storage.removeItem(ACU_V2_STORAGE_KEY);
    } catch {
    }
  }
}
