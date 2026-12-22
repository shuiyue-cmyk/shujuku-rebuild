import { computed, reactive, ref } from 'vue';
import { defineStore } from 'pinia';
import {
  createDefaultContentOptimizationSettings,
  createDefaultVectorMemoryConfig,
} from '../../core/defaults';
import type { PromptSegment } from '../../core/types/ai';
import type {
  ContentOptimizationConfig,
  ContentOptimizationPromptPreset,
  ContentOptimizationResult,
  VectorIndexConfig,
  VectorIndexStatus,
  VectorRerankConfig,
  VectorSearchQuery,
  VectorSearchResult,
} from '../../core/types/vector';
import type { ContentOptimizationSettings, VectorMemoryConfig } from '../../core/types/settings';
import { getUiRuntimeBridge, type UiRuntimeBridge } from './runtime-bridge';

export interface VectorIndexStatusView {
  status: VectorIndexStatus;
  chunkCount: number;
  rowCount: number;
  dimension: number;
  model: string;
  updatedAt: number | string | null;
  scopeKey: string;
}

export interface VectorStatusSnapshot extends Partial<Omit<VectorIndexStatusView, 'status'>> {
  status?: VectorIndexStatus;
}

export type VectorActionKind =
  | 'build'
  | 'incremental'
  | 'clear-cache'
  | 'delete-index'
  | 'config'
  | 'search'
  | 'optimization'
  | 'optimization-undo'
  | 'optimization-config';

export interface VectorLastAction {
  kind: VectorActionKind;
  ok: boolean;
  message: string;
  at: number;
}

export interface VectorStoreBridge {
  getVectorStatus?(): VectorStatusSnapshot | Promise<VectorStatusSnapshot>;
  buildVectorIndexNow?(options?: { mode?: 'full' | 'incremental' }): unknown;
  clearVectorCache?(): unknown;
  deleteVectorIndex?(): unknown;
  readVectorConfig?(): Partial<VectorIndexConfig> | null | Promise<Partial<VectorIndexConfig> | null>;
  writeVectorConfig?(config: VectorIndexConfig): unknown;
  testVectorSearch?(query: string, signal?: AbortSignal): Promise<VectorSearchResult>;
  readContentOptimizationSettings?(): Partial<ContentOptimizationConfig> | null | Promise<Partial<ContentOptimizationConfig> | null>;
  writeContentOptimizationSettings?(config: ContentOptimizationConfig): unknown;
  runContentReplaceTest?(
    content: string,
    options?: { config?: ContentOptimizationConfig; signal?: AbortSignal | null },
  ): Promise<ContentOptimizationResult>;
  undoContentOptimization?(): { ok: boolean; error?: string } | boolean | void | Promise<{ ok: boolean; error?: string } | boolean | void>;
  listContentOptimizationPresets?(): ContentOptimizationPromptPreset[] | Promise<ContentOptimizationPromptPreset[]>;
}

let boundBridge: VectorStoreBridge | null = null;

export function bindVectorBridge(bridge: VectorStoreBridge | null): void {
  boundBridge = bridge;
}

function resolveBridge(): VectorStoreBridge | null {
  if (boundBridge) return boundBridge;
  const runtime = getUiRuntimeBridge();
  return runtime ? adaptRuntimeBridge(runtime) : null;
}

function cloneValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null)) as T;
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误');
}

function isOkResult(value: unknown): boolean {
  if (value === false) return false;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (record.ok === false || record.saved === false) return false;
  }
  return true;
}

function createDefaultVectorConfig(): VectorIndexConfig {
  return cloneValue(createDefaultVectorMemoryConfig()) as VectorIndexConfig;
}

function createDefaultOptimizationConfig(): ContentOptimizationConfig {
  const settings = createDefaultContentOptimizationSettings();
  const config = cloneValue(settings) as unknown as ContentOptimizationConfig;
  config.parallelMode = settings.parallelMode === true;
  config.promptGroup = cloneValue(settings.promptGroup) as unknown as PromptSegment[];
  config.promptPresets = cloneValue(settings.promptPresets ?? []) as unknown as ContentOptimizationPromptPreset[];
  return config;
}

function mergeVectorConfig(base: VectorIndexConfig, patch: Partial<VectorIndexConfig>): VectorIndexConfig {
  return { ...cloneValue(base), ...cloneValue(patch) };
}

function mergeOptimizationConfig(
  base: ContentOptimizationConfig,
  patch: Partial<ContentOptimizationConfig>,
): ContentOptimizationConfig {
  const merged = { ...cloneValue(base), ...cloneValue(patch) };
  if (patch.decisionGate) merged.decisionGate = { ...cloneValue(base.decisionGate), ...cloneValue(patch.decisionGate) };
  return merged;
}

function readRuntimeVectorConfig(runtime: UiRuntimeBridge): VectorIndexConfig {
  const defaults = createDefaultVectorConfig();
  const settings = runtime.settings.getSettings();
  const raw = (settings.vectorMemoryConfig ?? settings.vectorConfig ?? null) as Partial<VectorIndexConfig> | null;
  return raw ? mergeVectorConfig(defaults, raw) : defaults;
}

function readRuntimeOptimizationConfig(runtime: UiRuntimeBridge): ContentOptimizationConfig {
  const defaults = createDefaultOptimizationConfig();
  const settings = runtime.settings.getSettings();
  const raw = settings.contentOptimizationSettings as unknown as Partial<ContentOptimizationConfig> | null | undefined;
  return raw ? mergeOptimizationConfig(defaults, raw) : defaults;
}

function adaptRuntimeBridge(runtime: UiRuntimeBridge): VectorStoreBridge {
  const optimizationExt = runtime.optimization as unknown as {
    undoContentOptimization?: () =>
      | { ok: boolean; error?: string }
      | boolean
      | void
      | Promise<{ ok: boolean; error?: string } | boolean | void>;
  };
  return {
    getVectorStatus: async () => {
      const snapshot = await runtime.vector.getStatus();
      const record = snapshot as unknown as Record<string, unknown>;
      return {
        status: snapshot.status === 'unknown' ? 'none' : snapshot.status,
        rowCount: snapshot.rowCount ?? 0,
        chunkCount: typeof record.chunkCount === 'number' ? record.chunkCount : undefined,
        dimension: typeof record.dimension === 'number' ? record.dimension : undefined,
        model: typeof record.model === 'string' ? record.model : undefined,
        updatedAt: record.updatedAt as number | string | null | undefined,
        scopeKey: typeof record.scopeKey === 'string' ? record.scopeKey : undefined,
      };
    },
    buildVectorIndexNow: () => runtime.vector.buildIndex(),
    clearVectorCache: () => runtime.vector.clearCache(),
    deleteVectorIndex: () => runtime.vector.deleteIndex(),
    readVectorConfig: () => readRuntimeVectorConfig(runtime),
    writeVectorConfig: (next) =>
      runtime.settings.transactSettings(['vectorMemoryConfig'], (draft) => {
        draft.vectorMemoryConfig = cloneValue(next) as unknown as VectorMemoryConfig;
      }),
    testVectorSearch: (query, signal) => {
      const current = readRuntimeVectorConfig(runtime);
      const searchQuery: VectorSearchQuery = {
        queryText: query,
        topK: current.topK,
        minScore: current.minScore,
        candidateLimit: current.recallCandidateLimit,
        bm25CandidateLimit: current.bm25CandidateLimit,
        rrfK: current.rrfK,
        hybrid: current.hybridRetrievalEnabled,
        recentFixedCount: current.recentFixedInjectCount,
        signal: signal ?? null,
      };
      return runtime.vector.search(searchQuery);
    },
    readContentOptimizationSettings: () => readRuntimeOptimizationConfig(runtime),
    writeContentOptimizationSettings: (next) =>
      runtime.settings.transactSettings(['contentOptimizationSettings'], (draft) => {
        draft.contentOptimizationSettings = cloneValue(next) as unknown as ContentOptimizationSettings;
      }),
    runContentReplaceTest: (content, options) =>
      runtime.optimization.runContentOptimization({
        content,
        config: options?.config,
        apiPreset: options?.config?.apiPreset,
        signal: options?.signal ?? null,
      }),
    ...(typeof optimizationExt.undoContentOptimization === 'function'
      ? { undoContentOptimization: () => optimizationExt.undoContentOptimization!() }
      : {}),
  };
}

export const useVectorStore = defineStore('ub-vector', () => {
  const status = reactive<VectorIndexStatusView>({
    status: 'none',
    chunkCount: 0,
    rowCount: 0,
    dimension: 0,
    model: '',
    updatedAt: null,
    scopeKey: '',
  });
  const config = ref<VectorIndexConfig>(createDefaultVectorConfig());
  const configBusy = ref(false);
  const buildBusy = ref(false);
  const maintenanceBusy = ref(false);
  const lastAction = ref<VectorLastAction | null>(null);

  const searchQuery = ref('');
  const searchResult = ref<VectorSearchResult | null>(null);
  const searchBusy = ref(false);
  const searchError = ref<string | null>(null);

  const optimizationConfig = ref<ContentOptimizationConfig>(createDefaultOptimizationConfig());
  const optimizationTestText = ref('');
  const optimizationTestBusy = ref(false);
  const optimizationLastResult = ref<ContentOptimizationResult | null>(null);
  const optimizationError = ref<string | null>(null);
  const optimizationUndoBusy = ref(false);
  const subscriptionConnected = ref(false);

  let searchController: AbortController | null = null;
  let optimizationController: AbortController | null = null;
  let unsubscribeStatus: (() => void) | null = null;

  const optimizationPresets = computed(() => optimizationConfig.value.promptPresets ?? []);
  const embeddingConfig = computed(() => ({
    embeddingEndpoint: config.value.embeddingEndpoint,
    embeddingApiKey: config.value.embeddingApiKey,
    embeddingModel: config.value.embeddingModel,
    summaryIndexArchiveMaxConcurrency: config.value.summaryIndexArchiveMaxConcurrency,
    summaryIndexArchiveMaxInputChars: config.value.summaryIndexArchiveMaxInputChars,
    summaryIndexArchiveEmbeddingConcurrency: config.value.summaryIndexArchiveEmbeddingConcurrency,
  }));
  const rerankConfig = computed<VectorRerankConfig>(() => ({
    rerankEndpoint: config.value.rerankEndpoint,
    rerankApiKey: config.value.rerankApiKey,
    rerankModel: config.value.rerankModel,
    rerankInstruction: config.value.rerankInstruction,
    rerankBatchSize: config.value.rerankBatchSize,
  }));

  function recordAction(kind: VectorActionKind, ok: boolean, message: string): void {
    lastAction.value = { kind, ok, message, at: Date.now() };
  }

  function applyStatusSnapshot(snapshot: VectorStatusSnapshot): void {
    if (snapshot.status) status.status = snapshot.status;
    if (typeof snapshot.chunkCount === 'number') status.chunkCount = snapshot.chunkCount;
    if (typeof snapshot.rowCount === 'number') status.rowCount = snapshot.rowCount;
    if (typeof snapshot.dimension === 'number') status.dimension = snapshot.dimension;
    if (typeof snapshot.model === 'string') status.model = snapshot.model;
    if (snapshot.updatedAt !== undefined) status.updatedAt = snapshot.updatedAt;
    if (typeof snapshot.scopeKey === 'string') status.scopeKey = snapshot.scopeKey;
  }

  function connectSubscription(): void {
    if (unsubscribeStatus) return;
    const runtime = getUiRuntimeBridge();
    if (!runtime) return;
    unsubscribeStatus = runtime.vector.subscribeStatus((snapshot) => {
      applyStatusSnapshot({
        status: snapshot.status === 'unknown' ? 'none' : snapshot.status,
        rowCount: snapshot.rowCount ?? 0,
      });
    });
    subscriptionConnected.value = true;
  }

  function disconnectSubscription(): void {
    unsubscribeStatus?.();
    unsubscribeStatus = null;
    subscriptionConnected.value = false;
  }

  async function refresh(): Promise<void> {
    const bridge = resolveBridge();
    connectSubscription();
    try {
      const snapshot = await bridge?.getVectorStatus?.();
      if (snapshot) applyStatusSnapshot(snapshot);
      const loadedConfig = await bridge?.readVectorConfig?.();
      if (loadedConfig) config.value = mergeVectorConfig(config.value, loadedConfig);
      const loadedOptimization = await bridge?.readContentOptimizationSettings?.();
      if (loadedOptimization) {
        optimizationConfig.value = mergeOptimizationConfig(optimizationConfig.value, loadedOptimization);
      }
      const loadedPresets = await bridge?.listContentOptimizationPresets?.();
      if (Array.isArray(loadedPresets) && loadedPresets.length > 0) {
        optimizationConfig.value = {
          ...optimizationConfig.value,
          promptPresets: cloneValue(loadedPresets),
        };
      }
    } catch (error) {
      recordAction('config', false, `读取向量配置失败：${toMessage(error)}`);
    }
  }

  async function updateConfig(patch: Partial<VectorIndexConfig>): Promise<boolean> {
    if (configBusy.value) return false;
    configBusy.value = true;
    const previous = cloneValue(config.value);
    const next = mergeVectorConfig(previous, patch);
    config.value = next;
    try {
      const bridge = resolveBridge();
      if (bridge?.writeVectorConfig && !isOkResult(await bridge.writeVectorConfig(cloneValue(next)))) {
        config.value = previous;
        recordAction('config', false, '保存向量配置失败。');
        return false;
      }
      recordAction('config', true, '向量配置已保存。');
      return true;
    } catch (error) {
      config.value = previous;
      recordAction('config', false, `保存向量配置失败：${toMessage(error)}`);
      return false;
    } finally {
      configBusy.value = false;
    }
  }

  function updateEmbeddingConfig(patch: Partial<VectorIndexConfig>): Promise<boolean> {
    return updateConfig(patch);
  }

  function updateRerankConfig(patch: Partial<VectorRerankConfig>): Promise<boolean> {
    return updateConfig(patch);
  }

  async function runBuild(mode: 'full' | 'incremental'): Promise<boolean> {
    if (buildBusy.value) return false;
    const bridge = resolveBridge();
    const kind: VectorActionKind = mode === 'incremental' ? 'incremental' : 'build';
    if (!bridge?.buildVectorIndexNow) {
      recordAction(kind, false, '向量索引服务尚未接入。');
      return false;
    }
    buildBusy.value = true;
    try {
      const result = await bridge.buildVectorIndexNow({ mode });
      if (!isOkResult(result)) {
        recordAction(kind, false, mode === 'incremental' ? '增量同步失败。' : '重建索引失败。');
        return false;
      }
      recordAction(kind, true, mode === 'incremental' ? '增量同步已完成。' : '索引重建已完成。');
      const snapshot = await bridge.getVectorStatus?.();
      if (snapshot) applyStatusSnapshot(snapshot);
      return true;
    } catch (error) {
      recordAction(kind, false, `${mode === 'incremental' ? '增量同步' : '重建索引'}失败：${toMessage(error)}`);
      return false;
    } finally {
      buildBusy.value = false;
    }
  }

  const buildNow = (): Promise<boolean> => runBuild('full');
  const syncIncremental = (): Promise<boolean> => runBuild('incremental');

  async function clearCache(): Promise<boolean> {
    if (maintenanceBusy.value) return false;
    const bridge = resolveBridge();
    if (!bridge?.clearVectorCache) {
      recordAction('clear-cache', false, '向量缓存服务尚未接入。');
      return false;
    }
    maintenanceBusy.value = true;
    try {
      const result = await bridge.clearVectorCache();
      if (!isOkResult(result)) {
        recordAction('clear-cache', false, '清理向量缓存失败。');
        return false;
      }
      recordAction('clear-cache', true, '向量缓存已清理。');
      return true;
    } catch (error) {
      recordAction('clear-cache', false, `清理向量缓存失败：${toMessage(error)}`);
      return false;
    } finally {
      maintenanceBusy.value = false;
    }
  }

  async function deleteIndex(): Promise<boolean> {
    if (maintenanceBusy.value) return false;
    const bridge = resolveBridge();
    if (!bridge?.deleteVectorIndex) {
      recordAction('delete-index', false, '向量索引服务尚未接入。');
      return false;
    }
    maintenanceBusy.value = true;
    try {
      const result = await bridge.deleteVectorIndex();
      if (!isOkResult(result)) {
        recordAction('delete-index', false, '删除向量索引失败。');
        return false;
      }
      status.status = 'none';
      status.chunkCount = 0;
      status.rowCount = 0;
      recordAction('delete-index', true, '向量索引已删除。');
      return true;
    } catch (error) {
      recordAction('delete-index', false, `删除向量索引失败：${toMessage(error)}`);
      return false;
    } finally {
      maintenanceBusy.value = false;
    }
  }

  function setSearchQuery(value: string): void {
    searchQuery.value = String(value ?? '');
  }

  async function runSearch(query?: string, signal?: AbortSignal): Promise<VectorSearchResult | null> {
    if (searchBusy.value) return null;
    const text = String(query ?? searchQuery.value).trim();
    if (!text) {
      searchError.value = '请先输入检索内容。';
      return null;
    }
    const bridge = resolveBridge();
    if (!bridge?.testVectorSearch) {
      searchError.value = '语义搜索测试需要运行时服务接入后才能执行。';
      recordAction('search', false, searchError.value);
      return null;
    }
    const controller = new AbortController();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    searchController = controller;
    searchBusy.value = true;
    searchError.value = null;
    try {
      const result = await bridge.testVectorSearch(text, controller.signal);
      searchResult.value = result;
      recordAction('search', true, `语义搜索返回 ${result.hits.length} 条结果。`);
      return result;
    } catch (error) {
      searchError.value = controller.signal.aborted ? '搜索测试已取消。' : `语义搜索失败：${toMessage(error)}`;
      recordAction('search', false, searchError.value);
      return null;
    } finally {
      if (searchController === controller) searchController = null;
      searchBusy.value = false;
    }
  }

  function cancelSearch(): void {
    searchController?.abort();
    searchController = null;
    searchBusy.value = false;
    searchError.value = '搜索测试已取消。';
  }

  function clearSearchResult(): void {
    searchResult.value = null;
    searchError.value = null;
  }

  async function updateOptimizationConfig(patch: Partial<ContentOptimizationConfig>): Promise<boolean> {
    const previous = cloneValue(optimizationConfig.value);
    const next = mergeOptimizationConfig(previous, patch);
    optimizationConfig.value = next;
    try {
      const bridge = resolveBridge();
      if (bridge?.writeContentOptimizationSettings && !isOkResult(await bridge.writeContentOptimizationSettings(cloneValue(next)))) {
        optimizationConfig.value = previous;
        recordAction('optimization-config', false, '保存正文优化配置失败。');
        return false;
      }
      recordAction('optimization-config', true, '正文优化配置已保存。');
      return true;
    } catch (error) {
      optimizationConfig.value = previous;
      recordAction('optimization-config', false, `保存正文优化配置失败：${toMessage(error)}`);
      return false;
    }
  }

  async function saveOptimizationPreset(preset: ContentOptimizationPromptPreset): Promise<boolean> {
    const name = String(preset?.name ?? '').trim();
    if (!name) {
      optimizationError.value = '预设名称不能为空。';
      return false;
    }
    const next: ContentOptimizationPromptPreset = cloneValue({ ...preset, name });
    const presets = [...optimizationPresets.value];
    const index = presets.findIndex((item) => item.name === name);
    if (index >= 0) presets.splice(index, 1, next);
    else presets.push(next);
    return updateOptimizationConfig({ promptPresets: presets });
  }

  async function deleteOptimizationPreset(name: string): Promise<boolean> {
    const target = String(name ?? '').trim();
    if (!target) return false;
    const presets = optimizationPresets.value.filter((item) => item.name !== target);
    if (presets.length === optimizationPresets.value.length) return false;
    return updateOptimizationConfig({ promptPresets: presets });
  }

  async function applyOptimizationPreset(name: string): Promise<boolean> {
    const preset = optimizationPresets.value.find((item) => item.name === name);
    if (!preset) return false;
    return updateOptimizationConfig({ promptGroup: cloneValue(preset.promptGroup) });
  }

  async function runOptimizationTest(content?: string, signal?: AbortSignal): Promise<ContentOptimizationResult | null> {
    if (optimizationTestBusy.value) return null;
    const text = String(content ?? optimizationTestText.value).trim();
    if (!text) {
      optimizationError.value = '请先输入测试正文。';
      return null;
    }
    const bridge = resolveBridge();
    if (!bridge?.runContentReplaceTest) {
      optimizationError.value = '正文优化服务尚未接入。';
      recordAction('optimization', false, optimizationError.value);
      return null;
    }
    const controller = new AbortController();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    optimizationController = controller;
    optimizationTestBusy.value = true;
    optimizationError.value = null;
    try {
      const result = await bridge.runContentReplaceTest(text, {
        config: cloneValue(optimizationConfig.value),
        signal: controller.signal,
      });
      optimizationLastResult.value = result;
      const message = result.success
        ? `正文优化完成，应用 ${result.appliedCount ?? 0} 项。`
        : result.cancelled
          ? '正文优化已取消。'
          : result.error || '正文优化未产生可用结果。';
      recordAction('optimization', result.success, message);
      return result;
    } catch (error) {
      const message = controller.signal.aborted ? '正文优化已取消。' : `正文优化失败：${toMessage(error)}`;
      optimizationError.value = message;
      recordAction('optimization', false, message);
      return null;
    } finally {
      if (optimizationController === controller) optimizationController = null;
      optimizationTestBusy.value = false;
    }
  }

  function cancelOptimization(): void {
    optimizationController?.abort();
    optimizationController = null;
    optimizationTestBusy.value = false;
    optimizationError.value = '正文优化已取消。';
  }

  async function undoOptimization(): Promise<boolean> {
    if (optimizationUndoBusy.value) return false;
    const bridge = resolveBridge();
    if (!bridge?.undoContentOptimization) {
      optimizationError.value = '撤销正文优化需要运行时服务接入。';
      return false;
    }
    optimizationUndoBusy.value = true;
    try {
      const result = await bridge.undoContentOptimization();
      const ok = typeof result === 'boolean' ? result : result ? result.ok !== false : true;
      if (!ok) {
        const message =
          result && typeof result === 'object' && 'error' in result && result.error
            ? result.error
            : '撤销正文优化失败。';
        optimizationError.value = message;
        recordAction('optimization-undo', false, message);
        return false;
      }
      optimizationLastResult.value = null;
      optimizationError.value = null;
      recordAction('optimization-undo', true, '已撤销上次正文优化。');
      return true;
    } catch (error) {
      const message = `撤销正文优化失败：${toMessage(error)}`;
      optimizationError.value = message;
      recordAction('optimization-undo', false, message);
      return false;
    } finally {
      optimizationUndoBusy.value = false;
    }
  }

  function clearOptimizationResult(): void {
    optimizationLastResult.value = null;
    optimizationError.value = null;
  }

  return {
    status,
    config,
    configBusy,
    buildBusy,
    maintenanceBusy,
    lastAction,
    searchQuery,
    searchResult,
    searchBusy,
    searchError,
    optimizationConfig,
    optimizationPresets,
    optimizationTestText,
    optimizationTestBusy,
    optimizationLastResult,
    optimizationError,
    optimizationUndoBusy,
    subscriptionConnected,
    embeddingConfig,
    rerankConfig,
    connectSubscription,
    disconnectSubscription,
    refresh,
    updateConfig,
    updateEmbeddingConfig,
    updateRerankConfig,
    buildNow,
    syncIncremental,
    clearCache,
    deleteIndex,
    setSearchQuery,
    runSearch,
    cancelSearch,
    clearSearchResult,
    updateOptimizationConfig,
    saveOptimizationPreset,
    deleteOptimizationPreset,
    applyOptimizationPreset,
    runOptimizationTest,
    cancelOptimization,
    undoOptimization,
    clearOptimizationResult,
  };
});
