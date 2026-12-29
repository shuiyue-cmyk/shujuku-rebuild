import { ACU_V2_STORAGE_KEY } from '../../shared/v2-ui-state';

type JsonRecord = Record<string, unknown>;

let memoryState: JsonRecord = {};

function getStorage(): Storage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readAllUiState(): JsonRecord {
  const storage = getStorage();
  if (!storage) return { ...memoryState };
  const raw = storage.getItem(ACU_V2_STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as JsonRecord)
      : {};
  } catch {
    return {};
  }
}

function writeAllUiState(next: JsonRecord): void {
  const storage = getStorage();
  if (!storage) {
    memoryState = { ...next };
    return;
  }
  try {
    storage.setItem(ACU_V2_STORAGE_KEY, JSON.stringify(next));
  } catch {
    memoryState = { ...next };
  }
}

export function readUiSection<T>(sectionKey: string): T | undefined {
  return readAllUiState()[sectionKey] as T | undefined;
}

/**
 * 合并写入指定 section，严禁丢失旧版或其他未映射字段（如 railCollapsed、claudeStyleSuggested、router）。
 */
export function patchUiSection(sectionKey: string, patch: JsonRecord): void {
  const all = readAllUiState();
  const prev = all[sectionKey];
  const merged = prev && typeof prev === 'object' && !Array.isArray(prev)
    ? { ...(prev as JsonRecord), ...patch }
    : { ...patch };
  all[sectionKey] = merged;
  writeAllUiState(all);
}

export function resetFrontendStorageForTests(): void {
  memoryState = {};
  const storage = getStorage();
  if (storage) {
    try {
      storage.removeItem(ACU_V2_STORAGE_KEY);
    } catch {
      /* ignore */
    }
  }
}
