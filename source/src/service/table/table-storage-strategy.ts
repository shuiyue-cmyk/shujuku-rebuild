
import type { ITableStorageProvider, StorageMode } from '../../shared/table-storage-provider';
import { getCurrentStorageMode } from './storage-mode';
import { SqlTableService } from './sql-table-service';
import { logDebug_ACU, logError_ACU } from '../../shared/utils';
import { loadOrCreateJsonTableFromChatHistory_ACU } from './table-service';
import { _set_currentJsonTableData_ACU, _set_independentTableStates_ACU, currentChatFileIdentifier_ACU, getCurrentIsolationKey_ACU } from '../runtime/state-manager';
import { invalidateTableRuntimeRevision_ACU, runTableWriteTransaction_ACU } from './table-write-transaction';
import { type CanonicalSnapshotEnvelope_ACU, isCanonicalSnapshotEnvelope_ACU } from './canonical-snapshot-envelope';

let currentProvider: ITableStorageProvider | null = null;

export type StorageRuntimeStatus_ACU = 'idle' | 'loading' | 'ready' | 'degraded' | 'failed' | 'disposed';

export interface StorageRuntimeHealth_ACU {
  status: StorageRuntimeStatus_ACU;
  expectedMode: StorageMode;
  activeMode: StorageMode | null;
  loadToken: number;
  source?: 'merged' | 'initialized' | 'empty';
  failureCode?: 'provider_fallback' | 'provider_load_failed' | 'provider_init_failed' | 'stale_load_discarded';
  error?: string;
}

export interface StorageRuntimeLoadResult_ACU {
  ok: boolean;
  degraded: boolean;
  source?: 'merged' | 'initialized' | 'empty';
  failureCode?: StorageRuntimeHealth_ACU['failureCode'];
  error?: string;
}

let runtimeHealth: StorageRuntimeHealth_ACU = {
  status: 'idle',
  expectedMode: 'sqlite',
  activeMode: null,
  loadToken: 0,
};
let activeInitialization: { mode: StorageMode; promise: Promise<StorageRuntimeLoadResult_ACU> } | null = null;
let initializationEpoch_ACU = 0;
let activeReload_ACU: Promise<StorageRuntimeLoadResult_ACU> | null = null;
let runtimeLifecycleEpoch_ACU = 0;

export function getRuntimeLifecycleEpoch_ACU(): number {
  return runtimeLifecycleEpoch_ACU;
}


function canonicalRuntimeData_ACU(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalRuntimeData_ACU).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map(key => `${JSON.stringify(key)}:${canonicalRuntimeData_ACU(record[key])}`)
    .join(',')}}`;
}

function captureRuntimeIdentity_ACU(provider: ITableStorageProvider | null): { mode: StorageMode; data: string } | null {
  if (!provider) return null;
  try {
    return {
      mode: provider.mode,
      data: canonicalRuntimeData_ACU(provider.getCurrentData()),
    };
  } catch (_) {
    return null;
  }
}

function runtimeIdentityChanged_ACU(
  before: { mode: StorageMode; data: string } | null,
  after: { mode: StorageMode; data: string } | null,
): boolean {
  return !before || !after || before.mode !== after.mode || before.data !== after.data;
}

function setRuntimeHealth_ACU(next: Omit<StorageRuntimeHealth_ACU, 'loadToken'>): void {
  runtimeHealth = { ...next, loadToken: runtimeHealth.loadToken + 1 };
}

export function getStorageRuntimeHealth_ACU(): StorageRuntimeHealth_ACU {
  return { ...runtimeHealth };
}

export function getPendingStorageRuntimeLoad_ACU(): Promise<StorageRuntimeLoadResult_ACU> | null {
  return activeReload_ACU ?? activeInitialization?.promise ?? null;
}

export function isStorageRuntimeReadyForSyncRead_ACU(): boolean {
  const expectedMode = getCurrentStorageMode();
  return runtimeHealth.status === 'ready'
    && runtimeHealth.expectedMode === expectedMode
    && currentProvider?.mode === expectedMode
    && currentProvider.isReady();
}

export function getStorageProvider(): ITableStorageProvider {
  const mode = getCurrentStorageMode();
  if (!currentProvider || currentProvider.mode !== mode) {
    if (currentProvider) {
      logDebug_ACU(`[StorageStrategy] Provider 模式变化，重建: ${currentProvider.mode} → ${mode}`);
      currentProvider.dispose();
    }
    currentProvider = createProvider(mode);
    logDebug_ACU(`[StorageStrategy] 懒初始化 Provider: ${mode}`);
  }
  return currentProvider;
}

export function getActiveStorageProvider(): ITableStorageProvider | null {
  return currentProvider;
}

function createStorageWaitAbortError_ACU(): Error {
  const error = new Error('Storage runtime readiness wait aborted.');
  error.name = 'AbortError';
  return error;
}

async function awaitStorageFlight_ACU<T>(
  promise: Promise<T>,
  options: { signal?: AbortSignal; timeoutMs?: number },
): Promise<T> {
  const { signal, timeoutMs } = options;
  if (signal?.aborted) throw createStorageWaitAbortError_ACU();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timeout !== null) clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (task: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      task();
    };
    const onAbort = () => finish(() => reject(createStorageWaitAbortError_ACU()));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (Number.isFinite(timeoutMs) && Number(timeoutMs) >= 0) {
      timeout = setTimeout(() => finish(() => reject(new Error('Storage runtime readiness wait timed out.'))), Number(timeoutMs));
    }
    promise.then(
      value => finish(() => resolve(value)),
      error => finish(() => reject(error)),
    );
  });
}

export async function ensureStorageProviderReady_ACU(
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<ITableStorageProvider> {
  const expectedMode = getCurrentStorageMode();
  let activeProvider = getActiveStorageProvider();

  let loadResult: StorageRuntimeLoadResult_ACU;
  if (activeReload_ACU) {
    loadResult = await awaitStorageFlight_ACU(activeReload_ACU, options);
    activeProvider = getActiveStorageProvider();
    if (activeProvider?.mode === expectedMode && activeProvider.isReady() && runtimeHealth.status === 'ready') return activeProvider;
  } else {
    if (activeProvider?.mode === expectedMode && activeProvider.isReady() && runtimeHealth.status === 'ready') return activeProvider;
    loadResult = await awaitStorageFlight_ACU(initStorageProvider(), options);
  }
  const initializedProvider = getActiveStorageProvider();
  if (!initializedProvider || initializedProvider.mode !== expectedMode || !initializedProvider.isReady()) {
    const reason = loadResult.failureCode || runtimeHealth.failureCode || 'unknown';
    throw new Error(`[StorageStrategy] ${expectedMode} 存储运行时未就绪（${reason}），已阻止 SQL 写入。`);
  }
  return initializedProvider;
}

export async function initStorageProvider(options: { forceNewFlight?: boolean } = {}): Promise<StorageRuntimeLoadResult_ACU> {
  const mode = getCurrentStorageMode();
  if (!options.forceNewFlight && activeInitialization?.mode === mode) return activeInitialization.promise;

  const epoch = ++initializationEpoch_ACU;
  const promise = initializeStorageProvider_ACU(mode, epoch);
  activeInitialization = { mode, promise };
  try {
    return await promise;
  } finally {
    if (activeInitialization?.promise === promise) activeInitialization = null;
  }
}

async function initializeStorageProvider_ACU(mode: StorageMode, epoch: number): Promise<StorageRuntimeLoadResult_ACU> {
  setRuntimeHealth_ACU({ status: 'loading', expectedMode: mode, activeMode: currentProvider?.mode ?? null });
  logDebug_ACU(`[StorageStrategy] 初始化 Provider: ${mode}`);

  let result: { loaded: boolean; source: 'merged' | 'initialized' | 'empty'; error?: string };
  let nextProvider: ITableStorageProvider | null = null;
  try {
    nextProvider = createProvider(mode);
    result = await loadProviderForCurrentChat_ACU(nextProvider, mode);
    logDebug_ACU(`[StorageStrategy] 数据加载完成: loaded=${result.loaded}, source=${result.source}`);

    if (epoch !== initializationEpoch_ACU) {
      nextProvider.dispose();
      return { ok: false, degraded: false, source: result.source, failureCode: 'stale_load_discarded' };
    }

    const failure = evaluateProviderPublishFailure_ACU(result, nextProvider, 'provider_not_ready_after_init');
    if (failure) {
      logError_ACU(`[StorageStrategy] SQLite 加载失败: ${failure}`);
      nextProvider.dispose();
      setRuntimeHealth_ACU({
        status: 'failed', expectedMode: mode, activeMode: currentProvider?.mode ?? null,
        failureCode: 'provider_init_failed', error: failure,
      });
      return { ok: false, degraded: false, source: result.source, failureCode: 'provider_init_failed', error: failure };
    }
    replaceActiveProvider_ACU(nextProvider);
    setRuntimeHealth_ACU({ status: 'ready', expectedMode: mode, activeMode: mode, source: result.source });
    return { ok: true, degraded: false, source: result.source };
  } catch (e: any) {
    const error = e?.message || String(e);
    nextProvider?.dispose();
    if (epoch !== initializationEpoch_ACU) {
      return { ok: false, degraded: false, failureCode: 'stale_load_discarded' };
    }
    logError_ACU(`[StorageStrategy] 初始化失败: ${error}`);
    setRuntimeHealth_ACU({ status: 'failed', expectedMode: mode, activeMode: currentProvider?.mode ?? null, failureCode: 'provider_init_failed', error });
    return { ok: false, degraded: false, failureCode: 'provider_init_failed', error };
  }
}

export function disposeStorageProvider(): void {
  invalidateInFlightInitialization_ACU();
  runtimeLifecycleEpoch_ACU += 1;
  activeInitialization = null;
  activeReload_ACU = null;
  if (currentProvider) {
    logDebug_ACU(`[StorageStrategy] 销毁当前 Provider: ${currentProvider.mode}`);
    currentProvider.dispose();
    currentProvider = null;
  }
  setRuntimeHealth_ACU({ status: 'disposed', expectedMode: getCurrentStorageMode(), activeMode: null });
}

export function clearTableRuntimeWithoutReload_ACU(): void {
  _set_currentJsonTableData_ACU(null);
  _set_independentTableStates_ACU({});
  disposeStorageProvider();
  invalidateTableRuntimeRevision_ACU({ reason: 'database_purged' });
  logDebug_ACU('[StorageStrategy] 当前聊天表格运行时已受控清空，未触发 reload。');
}

function invalidateInFlightInitialization_ACU(): void {
  initializationEpoch_ACU += 1;
}

export async function reloadStorageProvider(): Promise<StorageRuntimeLoadResult_ACU> {
  if (activeReload_ACU) return activeReload_ACU;
  const lifecycleEpoch = runtimeLifecycleEpoch_ACU;

  invalidateInFlightInitialization_ACU();
  const promise = runTableWriteTransaction_ACU({
    source: 'system_reload',
    reason: 'reloadStorageProvider',
    writeSet: [{ kind: 'all' }],
    maintenanceMode: 'exclusive',
  }, async () => {
    if (lifecycleEpoch !== runtimeLifecycleEpoch_ACU) {
      return { ok: false, degraded: false, failureCode: 'stale_load_discarded' as const };
    }
    const beforeIdentity = captureRuntimeIdentity_ACU(currentProvider);
    const mode = getCurrentStorageMode();
    logDebug_ACU(`[StorageStrategy] 重新加载数据: ${mode}`);
    const result = await initStorageProvider({ forceNewFlight: true });
    const afterIdentity = captureRuntimeIdentity_ACU(currentProvider);
    if (runtimeIdentityChanged_ACU(beforeIdentity, afterIdentity)) {
      invalidateTableRuntimeRevision_ACU({ reason: 'reloadStorageProvider:data_changed' });
    } else {
      logDebug_ACU('[StorageStrategy] 重载前后运行时数据一致，不推进 RuntimeRevision。');
    }
    return result;
  });
  activeReload_ACU = promise;
  try {
    return await promise;
  } finally {
    if (activeReload_ACU === promise) activeReload_ACU = null;
  }
}

export async function hydrateStorageProviderFromSnapshot_ACU(
  envelope: CanonicalSnapshotEnvelope_ACU,
): Promise<StorageRuntimeLoadResult_ACU> {
  if (!isCanonicalSnapshotEnvelope_ACU(envelope)) {
    return { ok: false, degraded: false, failureCode: 'provider_load_failed', error: '[StorageStrategy] 非法 canonical snapshot envelope。' };
  }
  const lifecycleEpoch = runtimeLifecycleEpoch_ACU;
  const mode = getCurrentStorageMode();
  const chatIdentity = String(currentChatFileIdentifier_ACU || '');
  const isolationKey = getCurrentIsolationKey_ACU();

  if (mode !== envelope.storageMode
    || lifecycleEpoch !== envelope.lifecycleEpoch
    || chatIdentity !== envelope.chatIdentity
    || isolationKey !== envelope.isolationKey) {
    logDebug_ACU('[StorageStrategy] snapshot hydrate 身份预检失败，丢弃候选（stale_load_discarded）。');
    return { ok: false, degraded: false, failureCode: 'stale_load_discarded' };
  }

  const nextProvider = createProvider('sqlite');
  try {
    const result = await nextProvider.loadFromData(envelope.data);
    const failure = evaluateProviderPublishFailure_ACU(result, nextProvider, 'provider_not_ready_after_hydrate');
    if (failure) {
      nextProvider.dispose();
      logError_ACU(`[StorageStrategy] snapshot hydrate 失败: ${failure}`);
      setRuntimeHealth_ACU({
        status: 'failed', expectedMode: 'sqlite', activeMode: currentProvider?.mode ?? null,
        failureCode: 'provider_init_failed', error: failure,
      });
      return { ok: false, degraded: false, source: result.source, failureCode: 'provider_init_failed', error: failure };
    }

    if (lifecycleEpoch !== runtimeLifecycleEpoch_ACU
      || getCurrentStorageMode() !== mode
      || String(currentChatFileIdentifier_ACU || '') !== chatIdentity
      || getCurrentIsolationKey_ACU() !== isolationKey) {
      nextProvider.dispose();
      logDebug_ACU('[StorageStrategy] snapshot hydrate 复检失败（stale_load_discarded），候选已销毁。');
      return { ok: false, degraded: false, source: result.source, failureCode: 'stale_load_discarded' };
    }

    replaceActiveProvider_ACU(nextProvider);
    setRuntimeHealth_ACU({ status: 'ready', expectedMode: 'sqlite', activeMode: 'sqlite', source: result.source });
    if (result.source === 'empty') {
      logDebug_ACU('[StorageStrategy] SQLite 空 schema 已就绪（normal empty snapshot），无降级。');
    }
    return { ok: true, degraded: false, source: result.source };
  } catch (error: any) {
    const message = error?.message || String(error);
    nextProvider.dispose();
    if (lifecycleEpoch !== runtimeLifecycleEpoch_ACU) {
      return { ok: false, degraded: false, failureCode: 'stale_load_discarded' };
    }
    logError_ACU(`[StorageStrategy] snapshot hydrate 异常: ${message}`);
    setRuntimeHealth_ACU({ status: 'failed', expectedMode: 'sqlite', activeMode: currentProvider?.mode ?? null, failureCode: 'provider_init_failed', error: message });
    return { ok: false, degraded: false, failureCode: 'provider_init_failed', error: message };
  }
}


export function getCurrentProviderMode(): StorageMode | null {
  return currentProvider?.mode ?? null;
}

export function didSqliteFallbackAfterReload_ACU(_expectedModeBeforeReload: StorageMode): boolean {
  return false;
}


export function createDetachedSqlTableService_ACU(): SqlTableService {
  return new SqlTableService({ isolatedRuntime: true });
}

function createProvider(_mode: StorageMode): ITableStorageProvider {
  return new SqlTableService();
}

async function loadProviderForCurrentChat_ACU(
  provider: ITableStorageProvider,
  _mode: StorageMode,
): Promise<{ loaded: boolean; source: 'merged' | 'initialized' | 'empty'; error?: string }> {
  const replay = await loadOrCreateJsonTableFromChatHistory_ACU();
  if (typeof provider.loadFromData !== 'function') {
    throw new Error('[StorageStrategy] SQLite provider 未实现 canonical snapshot hydrate。');
  }
  return provider.loadFromData(replay.data || null);
}

function evaluateProviderPublishFailure_ACU(
  result: { loaded: boolean; source: 'merged' | 'initialized' | 'empty'; error?: string },
  provider: ITableStorageProvider,
  notReadyCode: string,
): string | null {
  if (result.error) return result.error;
  if (!provider.isReady()) return notReadyCode;
  return null;
}

function replaceActiveProvider_ACU(nextProvider: ITableStorageProvider): void {
  const previousProvider = currentProvider;
  currentProvider = nextProvider;
  previousProvider?.dispose();
}
