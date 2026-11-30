
export type RuntimeOnlyPendingScope_ACU = {
  chatKey?: string | null;
  isolationKey?: string | null;
};

export type RuntimeOnlyPendingSnapshot_ACU = {
  all: boolean;
  sheetKeys: string[];
  deletedSheetKeys?: string[];
};

type PendingState_ACU = {
  all: boolean;
  sheetKeys: Set<string>;
  deletedSheetKeys: Set<string>;
};

type PendingFlusher_ACU = (reason: string) => Promise<RuntimeOnlyPendingFlushResult_ACU>;

export type RuntimeOnlyPendingFlushResult_ACU = {
  flushed: boolean;
  sheetKeys: string[];
  messageIndex?: number;
  error?: string;
};

const pendingByScope_ACU = new Map<string, PendingState_ACU>();
let pendingMarkSeq_ACU = 0;

export function getRuntimeOnlyPendingMarkSeq_ACU(): number {
  return pendingMarkSeq_ACU;
}
let registeredFlusher_ACU: PendingFlusher_ACU | null = null;

function normalizeScopePart_ACU(value: string | null | undefined, fallback: string): string {
  const normalized = String(value || fallback).trim();
  return normalized || fallback;
}

export function buildRuntimeOnlyPendingScopeKey_ACU(scope: RuntimeOnlyPendingScope_ACU): string {
  return [
    normalizeScopePart_ACU(scope.chatKey, 'current-chat'),
    normalizeScopePart_ACU(scope.isolationKey, 'default'),
  ].join('::');
}

export function extractPendingSheetKeysFromWriteSet_ACU(
  writeSet: ReadonlyArray<{ kind: string; sheetKey?: string } | null | undefined> | null | undefined,
): { all: boolean; sheetKeys: string[] } {
  if (!Array.isArray(writeSet) || writeSet.length === 0) return { all: true, sheetKeys: [] };
  const sheetKeys = new Set<string>();
  for (const unit of writeSet) {
    if (!unit || unit.kind === 'all') return { all: true, sheetKeys: [] };
    const sheetKey = String(unit.sheetKey || '').trim();
    if (!sheetKey.startsWith('sheet_')) return { all: true, sheetKeys: [] };
    sheetKeys.add(sheetKey);
  }
  return { all: false, sheetKeys: [...sheetKeys].sort() };
}

export function markRuntimeOnlyPendingSheets_ACU(
  scope: RuntimeOnlyPendingScope_ACU,
  pending: { all: boolean; sheetKeys: readonly string[]; deletedSheetKeys?: readonly string[] },
): void {
  pendingMarkSeq_ACU += 1;
  const scopeKey = buildRuntimeOnlyPendingScopeKey_ACU(scope);
  const state = pendingByScope_ACU.get(scopeKey) || {
    all: false,
    sheetKeys: new Set<string>(),
    deletedSheetKeys: new Set<string>(),
  };
  if (pending.all) state.all = true;
  for (const sheetKey of pending.sheetKeys) {
    if (typeof sheetKey === 'string' && sheetKey.startsWith('sheet_')) state.sheetKeys.add(sheetKey);
  }
  for (const sheetKey of pending.deletedSheetKeys || []) {
    if (typeof sheetKey === 'string' && sheetKey.startsWith('sheet_')) {
      state.deletedSheetKeys.add(sheetKey);
      state.sheetKeys.delete(sheetKey);
    }
  }
  pendingByScope_ACU.set(scopeKey, state);
}

export function readRuntimeOnlyPendingSheets_ACU(scope: RuntimeOnlyPendingScope_ACU): RuntimeOnlyPendingSnapshot_ACU | null {
  const state = pendingByScope_ACU.get(buildRuntimeOnlyPendingScopeKey_ACU(scope));
  if (!state || (!state.all && state.sheetKeys.size === 0 && state.deletedSheetKeys.size === 0)) return null;
  const deletedSheetKeys = [...state.deletedSheetKeys].sort();
  return {
    all: state.all,
    sheetKeys: [...state.sheetKeys].sort(),
    ...(deletedSheetKeys.length > 0 ? { deletedSheetKeys } : {}),
  };
}

export function hasRuntimeOnlyPendingSheets_ACU(scope: RuntimeOnlyPendingScope_ACU): boolean {
  return readRuntimeOnlyPendingSheets_ACU(scope) !== null;
}

export function clearRuntimeOnlyPendingSheets_ACU(scope?: RuntimeOnlyPendingScope_ACU): void {
  if (!scope) {
    pendingByScope_ACU.clear();
    return;
  }
  pendingByScope_ACU.delete(buildRuntimeOnlyPendingScopeKey_ACU(scope));
}

export function clearRuntimeOnlyPendingSheetKeys_ACU(
  scope: RuntimeOnlyPendingScope_ACU,
  sheetKeys: readonly string[],
  options?: { dropAllFlag?: boolean },
): void {
  const scopeKey = buildRuntimeOnlyPendingScopeKey_ACU(scope);
  const state = pendingByScope_ACU.get(scopeKey);
  if (!state) return;
  for (const sheetKey of sheetKeys) {
    if (typeof sheetKey === 'string') {
      state.sheetKeys.delete(sheetKey);
      state.deletedSheetKeys.delete(sheetKey);
    }
  }
  if (options?.dropAllFlag) state.all = false;
  if (!state.all && state.sheetKeys.size === 0 && state.deletedSheetKeys.size === 0) {
    pendingByScope_ACU.delete(scopeKey);
  }
}

export function registerRuntimeOnlyPendingFlusher_ACU(flusher: PendingFlusher_ACU | null): void {
  registeredFlusher_ACU = flusher;
}

export async function runRegisteredRuntimeOnlyPendingFlush_ACU(
  scope: RuntimeOnlyPendingScope_ACU,
  reason: string,
): Promise<RuntimeOnlyPendingFlushResult_ACU> {
  if (!registeredFlusher_ACU || !hasRuntimeOnlyPendingSheets_ACU(scope)) {
    return { flushed: false, sheetKeys: [] };
  }
  return registeredFlusher_ACU(reason);
}
