/**
 * useVectorIndexConfig — 交火模式（向量混合增强）页配置 + buildNow 编排。
 *
 * Backed by `src/` (`services.vector`, `services.recall`, `services.settings`, `vector-config`).
 * Zero legacy imports. Safe when `getUiBridge() === null`.
 */
import { computed, reactive, ref } from 'vue';
import {
  createDefaultVectorMemoryConfig,
  normalizeVectorMemoryConfig,
} from '../../domain/vector/vector-config';
import {
  getCurrentChatId,
  getUiBridge,
} from '../../ui-bridge/runtime-context';
import { useToastStore } from '../stores/toast-store';
import { readPendingVectorConfigOverlay } from './useVectorApiConfig';

type MessageKind = 'info' | 'success' | 'warning' | 'error';
type BadgeVariant = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';

export interface VectorMemoryKeywordPromptSegment_ACU {
  role: string;
  content: string;
  deletable?: boolean;
}

export interface VectorIndexMessage {
  kind: MessageKind;
  text: string;
}

export interface VectorChatActionScope {
  chatIdentity: string;
  isolationKey: string;
}

export interface VectorIndexStatsSnapshot {
  indexId: string;
  backend: string;
  status: string;
  rowCount: number;
  chunkCount: number;
  baseShardCount: number;
  deltaShardCount: number;
  tombstoneRowCount: number;
  tombstoneChunkCount: number;
  externalTotalBytes: number;
  cacheTotalBytes: number;
  flushTaskDirtyCount: number;
  flushTaskQueuedCount: number;
  flushTaskFlushingCount: number;
  flushTaskFailedCount: number;
  updatedAt: string;
}

export interface VectorIndexHealthSnapshot {
  status: string;
  legacyManifestCount: number;
  identityMismatchCount: number;
  pathIdentityCollisionCount: number;
  checksumMismatchCount: number;
}

export interface VectorIndexForm {
  embeddingEndpoint: string;
  embeddingModel: string;
  embeddingApiKey: string;
  rerankEndpoint: string;
  rerankModel: string;
  rerankApiKey: string;
  summaryIndexKeywordMinRows: number;
  topK: number;
  minScore: number;
  recallCandidateLimit: number;
  recentFixedInjectCount: number;
  vectorNamespace: string;
  summaryChunkSentenceCount: number;
  summaryIndexChunkChronicleBySentence: boolean;
  hybridRetrievalEnabled: boolean;
  summaryIndexArchiveMaxConcurrency: number;
  summaryIndexArchiveMaxInputChars: number;
  summaryIndexArchiveEmbeddingConcurrency: number;
  summaryIndexRollingDeltaEnabled: boolean;
  summaryIndexRollingDeltaFoldThreshold: number;
  summaryIndexV2WriteEnabled: boolean;
  summaryIndexV2WriteScopeAllowlistText: string;
  summaryIndexContentPackWriteEnabled: boolean;
  summaryIndexContentPackWriteScopeAllowlistText: string;
  keywordGenerationEnabled: boolean;
  keywordApiPreset: string;
  keywordContextPairCount: number;
  keywordGenerationMaxAttempts: number;
}

export interface VectorIndexStatsItem {
  label: string;
  value: string | number;
  key?: string;
  wide?: boolean;
}

const STATUS_LABELS: Record<string, string> = {
  none: '未加载',
  building: '构建中',
  uploading: '上传中',
  ready: '可用',
  paused_by_recall: '被决策召回暂停',
  missing: '外置文件缺失',
  corrupt: '索引损坏',
  incompatible: '版本不兼容',
  upload_failed: '上传失败',
  rebuild_required: '需要重建',
  delete_pending: '等待删除',
  delete_failed: '删除失败',
  superseded: '已被新索引替代',
};

const STATUS_VARIANTS: Record<string, BadgeVariant> = {
  none: 'neutral',
  building: 'accent',
  uploading: 'accent',
  ready: 'success',
  paused_by_recall: 'warning',
  missing: 'danger',
  corrupt: 'danger',
  incompatible: 'danger',
  upload_failed: 'danger',
  rebuild_required: 'warning',
  delete_pending: 'warning',
  delete_failed: 'danger',
  superseded: 'neutral',
};

const DEFAULT_RECENT_FIXED_INJECT_COUNT = 50;
const DEFAULT_ROLLING_DELTA_FOLD_THRESHOLD = 15;
const CHAT_ACTION_SCOPE_CHANGED_MESSAGE = '确认期间当前聊天或隔离标识已切换，本次操作未执行；请在当前聊天重新操作。';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function defaultKeywordPromptGroup(): VectorMemoryKeywordPromptSegment_ACU[] {
  return [
    {
      role: 'system',
      content: '你是纪要索引关键词提取助手。请根据当前纪要内容提炼用于混合检索的高区分度关键词。',
      deletable: false,
    },
  ];
}

function createEmptyForm(): VectorIndexForm {
  const defaults = createDefaultVectorMemoryConfig();
  return {
    embeddingEndpoint: defaults.embeddingEndpoint,
    embeddingModel: defaults.embeddingModel,
    embeddingApiKey: defaults.embeddingApiKey,
    rerankEndpoint: defaults.rerankEndpoint,
    rerankModel: defaults.rerankModel,
    rerankApiKey: defaults.rerankApiKey,
    summaryIndexKeywordMinRows: 5,
    topK: defaults.topK,
    minScore: defaults.minScore,
    recallCandidateLimit: Math.max(defaults.topK * 3, 20),
    recentFixedInjectCount: DEFAULT_RECENT_FIXED_INJECT_COUNT,
    vectorNamespace: 'chat',
    summaryChunkSentenceCount: 3,
    summaryIndexChunkChronicleBySentence: false,
    hybridRetrievalEnabled: true,
    summaryIndexArchiveMaxConcurrency: 30,
    summaryIndexArchiveMaxInputChars: 24000,
    summaryIndexArchiveEmbeddingConcurrency: 3,
    summaryIndexRollingDeltaEnabled: false,
    summaryIndexRollingDeltaFoldThreshold: DEFAULT_ROLLING_DELTA_FOLD_THRESHOLD,
    summaryIndexV2WriteEnabled: false,
    summaryIndexV2WriteScopeAllowlistText: '',
    summaryIndexContentPackWriteEnabled: false,
    summaryIndexContentPackWriteScopeAllowlistText: '',
    keywordApiPreset: '',
    keywordGenerationEnabled: false,
    keywordContextPairCount: 3,
    keywordGenerationMaxAttempts: 2,
  };
}

function cloneSegments(
  segments: readonly VectorMemoryKeywordPromptSegment_ACU[] | null | undefined,
): VectorMemoryKeywordPromptSegment_ACU[] {
  if (!Array.isArray(segments)) return [];
  return segments.map((seg) => ({
    role: typeof seg?.role === 'string' ? seg.role : 'system',
    content: typeof seg?.content === 'string' ? seg.content : '',
    deletable: seg?.deletable !== false,
  }));
}

function prepareKeywordPromptGroup(
  segments: readonly VectorMemoryKeywordPromptSegment_ACU[],
): VectorMemoryKeywordPromptSegment_ACU[] {
  return segments
    .map((seg) => ({
      role: typeof seg.role === 'string' && seg.role.trim() ? seg.role.trim().toLowerCase() : 'system',
      content: typeof seg.content === 'string' ? seg.content : '',
      deletable: seg.deletable !== false,
    }))
    .filter((seg) => seg.content.trim().length > 0);
}

function promptFingerprint(segments: readonly VectorMemoryKeywordPromptSegment_ACU[]): string {
  return JSON.stringify(prepareKeywordPromptGroup(segments).map((seg) => ({
    ...seg,
    content: seg.content.trim(),
  })));
}

function isScopeCurrent(scope?: VectorChatActionScope | null): boolean {
  if (!scope) return true;
  const bridge = getUiBridge();
  const chatIdentity = getCurrentChatId();
  const isolationKey = bridge?.runtime.services.settings.getActiveIsolationCode() ?? '';
  return chatIdentity === scope.chatIdentity && isolationKey === scope.isolationKey;
}

function readRawGlobalVectorConfig(): Record<string, unknown> {
  const bridge = getUiBridge();
  if (!bridge) return {};
  const pending = readPendingVectorConfigOverlay(bridge.runtime);
  if (pending) return pending;
  const raw = bridge.runtime.services.settings.getSnapshot().globalMeta.vectorMemoryConfigGlobal;
  return isPlainRecord(raw) ? { ...raw } : {};
}

type VectorServiceWithScopeChunks = {
  getScopeChunks?: (chatId: string, isolationKey: string) => readonly unknown[];
};

function readLiveRowCount(chatId: string, isolationKey: string): number {
  const bridge = getUiBridge();
  if (!bridge || !chatId) return 0;
  const vectorService = bridge.runtime.services.vector as unknown as VectorServiceWithScopeChunks;
  if (typeof vectorService.getScopeChunks === 'function') {
    return vectorService.getScopeChunks(chatId, isolationKey).length;
  }
  const packRefs = bridge.runtime.services.vector.getPackRefs(chatId, isolationKey);
  return packRefs.reduce((sum, refItem) => sum + (refItem.chunkCount || 0), 0);
}

async function patchGlobalVectorConfig(
  patch: Record<string, unknown>,
): Promise<{ ok: boolean; message?: string }> {
  const bridge = getUiBridge();
  if (!bridge) {
    return { ok: true };
  }
  const result = await bridge.runtime.services.settings.withWrite((draft) => {
    const current = isPlainRecord(draft.globalMeta.vectorMemoryConfigGlobal)
      ? { ...draft.globalMeta.vectorMemoryConfigGlobal }
      : {};
    draft.globalMeta.vectorMemoryConfigGlobal = { ...current, ...patch };
  });
  return result.ok ? { ok: true } : { ok: false, message: result.error || '保存失败。' };
}

function validateConfig(form: VectorIndexForm): string[] {
  const errors: string[] = [];
  if (form.embeddingEndpoint && !/^https?:\/\//i.test(form.embeddingEndpoint) && !form.embeddingEndpoint.startsWith('/')) {
    errors.push('Embedding 端点必须是以 http://、https:// 或 / 开头的有效 URL。');
  }
  if (form.rerankEndpoint && !/^https?:\/\//i.test(form.rerankEndpoint) && !form.rerankEndpoint.startsWith('/')) {
    errors.push('Rerank 端点必须是以 http://、https:// 或 / 开头的有效 URL。');
  }
  if (form.topK < 1) {
    errors.push('topK 必须大于等于 1。');
  }
  if (form.minScore < 0 || form.minScore > 1) {
    errors.push('minScore 必须在 0 到 1 之间。');
  }
  return errors;
}

export function useVectorIndexConfig() {
  const toast = useToastStore();
  const form = reactive<VectorIndexForm>(createEmptyForm());
  const promptSegments = ref<VectorMemoryKeywordPromptSegment_ACU[]>(defaultKeywordPromptGroup());
  const promptDirty = ref(false);
  const message = ref<VectorIndexMessage | null>(null);
  const validationErrors = ref<string[]>([]);
  const buildBusy = ref(false);
  const maintenanceBusy = ref(false);
  const statusLoading = ref(false);
  const indexStats = ref<VectorIndexStatsSnapshot | null>(null);
  const healthReport = ref<VectorIndexHealthSnapshot | null>(null);
  const displayRowCount = ref(0);
  const displayChunkCount = ref(0);
  let progressToastId: string | null = null;

  function notify(kind: MessageKind, text: string, options: { durationMs?: number; muteable?: boolean } = {}): void {
    if (progressToastId) {
      if (toast.update(progressToastId, kind, text, options)) {
        if (options.durationMs !== 0) progressToastId = null;
        return;
      }
      progressToastId = null;
    }
    toast[kind](text, options);
  }

  function notifyProgress(text: string): void {
    if (progressToastId && toast.update(progressToastId, 'info', text, { durationMs: 0, muteable: false })) {
      return;
    }
    progressToastId = toast.info(text, { durationMs: 0, muteable: false });
  }

  function readFromConfig(): void {
    const bridge = getUiBridge();
    const pending = bridge ? readPendingVectorConfigOverlay(bridge.runtime) : null;
    const raw = pending ?? readRawGlobalVectorConfig();
    const normalized = bridge && !pending
      ? bridge.runtime.services.vector.getConfig()
      : normalizeVectorMemoryConfig(raw);

    form.embeddingEndpoint = normalized.embeddingEndpoint || '';
    form.embeddingModel = normalized.embeddingModel || '';
    form.embeddingApiKey = normalized.embeddingApiKey || '';
    form.rerankEndpoint = normalized.rerankEndpoint || '';
    form.rerankModel = normalized.rerankModel || '';
    form.rerankApiKey = normalized.rerankApiKey || '';
    form.topK = normalized.topK;
    form.minScore = normalized.minScore;

    if (typeof raw.summaryIndexKeywordMinRows === 'number') form.summaryIndexKeywordMinRows = raw.summaryIndexKeywordMinRows;
    if (typeof raw.recallCandidateLimit === 'number') form.recallCandidateLimit = raw.recallCandidateLimit;
    if (typeof raw.recentFixedInjectCount === 'number') form.recentFixedInjectCount = raw.recentFixedInjectCount;
    if (typeof raw.vectorNamespace === 'string' && raw.vectorNamespace.trim()) form.vectorNamespace = raw.vectorNamespace.trim();
    if (typeof raw.summaryChunkSentenceCount === 'number') form.summaryChunkSentenceCount = raw.summaryChunkSentenceCount;
    form.summaryIndexChunkChronicleBySentence = raw.summaryIndexChunkChronicleBySentence === true;
    form.hybridRetrievalEnabled = raw.hybridRetrievalEnabled !== false;
    if (typeof raw.summaryIndexArchiveMaxConcurrency === 'number') form.summaryIndexArchiveMaxConcurrency = raw.summaryIndexArchiveMaxConcurrency;
    if (typeof raw.summaryIndexArchiveMaxInputChars === 'number') form.summaryIndexArchiveMaxInputChars = raw.summaryIndexArchiveMaxInputChars;
    if (typeof raw.summaryIndexArchiveEmbeddingConcurrency === 'number') form.summaryIndexArchiveEmbeddingConcurrency = raw.summaryIndexArchiveEmbeddingConcurrency;
    form.summaryIndexRollingDeltaEnabled = raw.summaryIndexRollingDeltaEnabled === true;
    if (typeof raw.summaryIndexRollingDeltaFoldThreshold === 'number') form.summaryIndexRollingDeltaFoldThreshold = raw.summaryIndexRollingDeltaFoldThreshold;
    form.summaryIndexV2WriteEnabled = raw.summaryIndexV2WriteEnabled === true;
    form.summaryIndexV2WriteScopeAllowlistText = Array.isArray(raw.summaryIndexV2WriteScopeAllowlist)
      ? raw.summaryIndexV2WriteScopeAllowlist.map(item => String(item ?? '').trim()).filter(Boolean).join('\n')
      : '';
    form.summaryIndexContentPackWriteEnabled = raw.summaryIndexContentPackWriteEnabled === true;
    form.summaryIndexContentPackWriteScopeAllowlistText = Array.isArray(raw.summaryIndexContentPackWriteScopeAllowlist)
      ? raw.summaryIndexContentPackWriteScopeAllowlist.map(item => String(item ?? '').trim()).filter(Boolean).join('\n')
      : '';
    form.keywordApiPreset = typeof raw.keywordApiPreset === 'string' ? raw.keywordApiPreset : '';
    form.keywordGenerationEnabled = raw.keywordGenerationEnabled === true;
    if (typeof raw.keywordContextPairCount === 'number') form.keywordContextPairCount = raw.keywordContextPairCount;
    if (typeof raw.keywordGenerationMaxAttempts === 'number') form.keywordGenerationMaxAttempts = raw.keywordGenerationMaxAttempts;

    if (!promptDirty.value) {
      const rawSegs = Array.isArray(raw.keywordPromptGroup)
        ? (raw.keywordPromptGroup as VectorMemoryKeywordPromptSegment_ACU[])
        : defaultKeywordPromptGroup();
      promptSegments.value = cloneSegments(rawSegs);
    }
  }

  function runValidation(): boolean {
    const errors = validateConfig(form);
    validationErrors.value = errors;
    return errors.length === 0;
  }

  function refresh(): void {
    readFromConfig();
    const bridge = getUiBridge();
    const chatId = getCurrentChatId();
    const isolationKey = bridge?.runtime.services.settings.getActiveIsolationCode() ?? '';
    if (bridge && chatId) {
      displayRowCount.value = readLiveRowCount(chatId, isolationKey);
      displayChunkCount.value = bridge.runtime.services.vector.getPackRefs(chatId, isolationKey).length;
    }
    runValidation();
  }

  function setApiField<
    K extends 'vectorNamespace' | 'keywordApiPreset',
  >(key: K, raw: string | number): void {
    const value = typeof raw === 'string' ? raw : String(raw ?? '');
    const next = value.trim();
    form[key] = next;
    void patchGlobalVectorConfig({ [key]: next }).then((result) => {
      if (!result.ok) toast.error(result.message || '保存失败。');
    });
    runValidation();
  }

  function setNumberField<
    K extends 'summaryIndexKeywordMinRows' | 'topK' | 'recallCandidateLimit'
      | 'recentFixedInjectCount' | 'summaryChunkSentenceCount'
      | 'summaryIndexArchiveMaxConcurrency' | 'summaryIndexArchiveMaxInputChars'
      | 'summaryIndexArchiveEmbeddingConcurrency' | 'keywordContextPairCount'
      | 'keywordGenerationMaxAttempts'
      | 'summaryIndexRollingDeltaFoldThreshold',
  >(key: K, raw: number | string): void {
    if (key === 'recentFixedInjectCount') {
      const value = Number(raw);
      if (!Number.isFinite(value) || value <= 0) {
        form.recentFixedInjectCount = DEFAULT_RECENT_FIXED_INJECT_COUNT;
        toast.warning(`固定写入必须是正整数，已重置为默认值 ${DEFAULT_RECENT_FIXED_INJECT_COUNT}。`);
        void patchGlobalVectorConfig({ recentFixedInjectCount: DEFAULT_RECENT_FIXED_INJECT_COUNT });
        runValidation();
        return;
      }
    }
    if (key === 'summaryIndexRollingDeltaFoldThreshold') {
      const value = Number(raw);
      if (!Number.isFinite(value) || value <= 0) {
        form.summaryIndexRollingDeltaFoldThreshold = DEFAULT_ROLLING_DELTA_FOLD_THRESHOLD;
        toast.warning(`滚动增量折叠阈值必须是正整数，已重置为默认值 ${DEFAULT_ROLLING_DELTA_FOLD_THRESHOLD}。`);
        void patchGlobalVectorConfig({ summaryIndexRollingDeltaFoldThreshold: DEFAULT_ROLLING_DELTA_FOLD_THRESHOLD });
        runValidation();
        return;
      }
    }
    const num = Math.max(1, Math.floor(Number(raw)) || 1);
    form[key] = num;
    void patchGlobalVectorConfig({ [key]: num }).then((result) => {
      if (!result.ok) toast.error(result.message || '保存失败。');
    });
    runValidation();
  }

  function setBooleanField<
    K extends 'summaryIndexRollingDeltaEnabled' | 'summaryIndexV2WriteEnabled' | 'summaryIndexContentPackWriteEnabled'
      | 'keywordGenerationEnabled' | 'summaryIndexChunkChronicleBySentence' | 'hybridRetrievalEnabled',
  >(key: K, value: boolean): void {
    const next = value === true;
    form[key] = next;
    void patchGlobalVectorConfig({ [key]: next }).then((result) => {
      if (!result.ok) toast.error(result.message || '保存失败。');
    });
    runValidation();
  }

  function setV2WriteScopeAllowlist(raw: string): void {
    const normalized = Array.from(new Set(String(raw || '')
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean)));
    form.summaryIndexV2WriteScopeAllowlistText = normalized.join('\n');
    void patchGlobalVectorConfig({ summaryIndexV2WriteScopeAllowlist: normalized }).then((result) => {
      if (!result.ok) toast.error(result.message || '保存失败。');
    });
    runValidation();
  }

  function previewRecentFixedInjectCount(raw: number | string): void {
    const value = Number(raw);
    form.recentFixedInjectCount = Number.isFinite(value) ? Math.floor(value) : 0;
  }

  function setMinScore(raw: number | string): void {
    let num = Number(raw);
    if (!Number.isFinite(num)) num = 0;
    if (num < 0) num = 0;
    if (num > 1) num = 1;
    form.minScore = num;
    void patchGlobalVectorConfig({ minScore: num }).then((result) => {
      if (!result.ok) toast.error(result.message || '保存失败。');
    });
    runValidation();
  }

  function addPromptSegment(position: 'top' | 'bottom'): void {
    const seg: VectorMemoryKeywordPromptSegment_ACU = {
      role: 'system',
      content: '',
      deletable: true,
    };
    const next = promptSegments.value.slice();
    if (position === 'top') next.unshift(seg);
    else next.push(seg);
    promptSegments.value = next;
    promptDirty.value = true;
  }

  function deletePromptSegment(index: number): void {
    const target = promptSegments.value[index];
    if (!target || target.deletable === false) return;
    const next = promptSegments.value.slice();
    next.splice(index, 1);
    promptSegments.value = next;
    promptDirty.value = true;
  }

  function updatePromptSegment(
    index: number,
    patch: Partial<VectorMemoryKeywordPromptSegment_ACU>,
  ): void {
    const existing = promptSegments.value[index];
    if (!existing) return;
    promptSegments.value = promptSegments.value.map((seg, i) =>
      i === index ? { ...seg, ...patch } : { ...seg },
    );
    promptDirty.value = true;
  }

  function savePromptGroup(): void {
    const segs = prepareKeywordPromptGroup(promptSegments.value);
    void patchGlobalVectorConfig({ keywordPromptGroup: segs }).then((result) => {
      if (!result.ok) {
        toast.error(result.message || '保存失败。');
        return;
      }
      promptSegments.value = cloneSegments(segs);
      promptDirty.value = false;
      notify('success', '关键词生成提示词已保存');
    });
  }

  function resetPromptGroup(): void {
    promptSegments.value = defaultKeywordPromptGroup();
    promptDirty.value = true;
    notify('warning', '已载入默认关键词提示词，保存后生效。');
  }

  function formatBytes(bytes: number): string {
    const value = Math.max(0, Number(bytes) || 0);
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / 1024 / 1024).toFixed(2)} MB`;
  }

  function formatTime(value: string): string {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return date.toLocaleString();
  }

  async function refreshIndexStatus(notifyUser = false): Promise<void> {
    statusLoading.value = true;
    try {
      const bridge = getUiBridge();
      const pausedByRecall = bridge?.runtime.services.recall.shouldPauseVectorAutoRecall() ?? false;
      const chatId = getCurrentChatId();
      const isolationKey = bridge?.runtime.services.settings.getActiveIsolationCode() ?? '';
      const packRefs = bridge && chatId
        ? bridge.runtime.services.vector.getPackRefs(chatId, isolationKey)
        : [];
      const totalBytes = packRefs.reduce((sum, refItem) => sum + (refItem.byteLength || 0), 0);
      const liveRowCount = chatId ? readLiveRowCount(chatId, isolationKey) : 0;
      displayRowCount.value = liveRowCount;

      const status = pausedByRecall
        ? 'paused_by_recall'
        : (packRefs.length > 0 ? 'ready' : 'none');

      const stats: VectorIndexStatsSnapshot = {
        indexId: chatId ? `${chatId}:${isolationKey || 'default'}` : '—',
        backend: packRefs.length > 0 ? 'vnext' : 'none',
        status,
        rowCount: liveRowCount,
        chunkCount: packRefs.length,
        baseShardCount: packRefs.length,
        deltaShardCount: 0,
        tombstoneRowCount: 0,
        tombstoneChunkCount: 0,
        externalTotalBytes: totalBytes,
        cacheTotalBytes: 0,
        flushTaskDirtyCount: 0,
        flushTaskQueuedCount: 0,
        flushTaskFlushingCount: 0,
        flushTaskFailedCount: 0,
        updatedAt: '',
      };

      indexStats.value = stats;
      healthReport.value = {
        status: pausedByRecall ? 'paused' : 'ok',
        legacyManifestCount: 0,
        identityMismatchCount: 0,
        pathIdentityCollisionCount: 0,
        checksumMismatchCount: 0,
      };
      displayChunkCount.value = stats.chunkCount;
      if (notifyUser) toast.success('交火索引状态已刷新。');
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : '未知错误';
      toast.error(`交火索引状态读取失败：${msg}`);
    } finally {
      statusLoading.value = false;
    }
  }

  async function clearIndexCache(): Promise<void> {
    if (maintenanceBusy.value) return;
    maintenanceBusy.value = true;
    try {
      const bridge = getUiBridge();
      const chatId = getCurrentChatId();
      const isolationKey = bridge?.runtime.services.settings.getActiveIsolationCode() ?? '';
      if (bridge && chatId) {
        bridge.runtime.services.vector.clearScopeCache(chatId, isolationKey);
      }
      displayRowCount.value = 0;
      displayChunkCount.value = 0;
      await refreshIndexStatus(false);
      notify('success', '交火索引临时缓存与热缓存已清空。权威外置文件和聊天记录不会被删除。', { muteable: false });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : '未知错误';
      notify('error', `清空交火索引缓存失败：${msg}`, { muteable: false });
    } finally {
      maintenanceBusy.value = false;
    }
  }

  async function deleteCurrentIndex(scope?: VectorChatActionScope | null): Promise<void> {
    if (maintenanceBusy.value) return;
    if (!isScopeCurrent(scope)) {
      notify('warning', CHAT_ACTION_SCOPE_CHANGED_MESSAGE, { muteable: false, durationMs: 6000 });
      return;
    }
    maintenanceBusy.value = true;
    try {
      const bridge = getUiBridge();
      const chatId = getCurrentChatId();
      const isolationKey = bridge?.runtime.services.settings.getActiveIsolationCode() ?? '';
      if (bridge && chatId) {
        const vec = bridge.runtime.services.vector;
        if (typeof vec.deleteScopeIndex === 'function') {
          await vec.deleteScopeIndex(chatId, isolationKey);
        } else {
          vec.clearScopeCache(chatId, isolationKey);
        }
      }
      displayRowCount.value = 0;
      displayChunkCount.value = 0;
      await refreshIndexStatus(false);
      notify(
        chatId ? 'success' : 'info',
        chatId
          ? '当前聊天的交火索引缓存已删除。需要使用时请重新构建。'
          : '当前聊天没有可删除的交火索引。',
        { muteable: false },
      );
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : '未知错误';
      notify('error', `删除当前交火索引失败：${msg}`, { muteable: false });
    } finally {
      maintenanceBusy.value = false;
    }
  }

  async function migrateLegacyIndex(): Promise<void> {
    if (maintenanceBusy.value || buildBusy.value) return;
    maintenanceBusy.value = true;
    try {
      notify('info', '当前没有可迁移的旧交火索引。', { muteable: false });
    } finally {
      maintenanceBusy.value = false;
    }
  }

  async function buildNow(): Promise<void> {
    if (buildBusy.value) return;
    const bridge = getUiBridge();
    if (!bridge) {
      notify('warning', '运行时未绑定，无法重建交火索引。', { muteable: false });
      return;
    }
    if (bridge.runtime.services.recall.shouldPauseVectorAutoRecall()) {
      notify('info', '当前已由决策召回接管，向量自动召回与索引构建已暂停。', { muteable: false });
      return;
    }
    const chatId = getCurrentChatId();
    const catalog = bridge.runtime.services.table.getCatalog();
    if (!chatId || !catalog) {
      notify('info', '当前无聊天或无表格数据可建立索引。', { muteable: false });
      return;
    }
    buildBusy.value = true;
    progressToastId = null;
    notifyProgress('正在重建交火索引快照...');
    try {
      const isolationKey = bridge.runtime.services.settings.getActiveIsolationCode();
      const result = await bridge.runtime.services.vector.syncChronicleIndex({
        chatId,
        isolationKey,
        catalog,
        forceRebuild: true,
      });
      if (result.pausedByRecall) {
        notify('info', '当前已由决策召回接管，向量索引构建已暂停。', { muteable: false });
        await refreshIndexStatus(false);
        return;
      }
      if (result.ok) {
        displayRowCount.value = result.indexedRows + result.skippedRows;
        notify('success', `交火索引快照重建完成：${result.indexedRows} 行新增，${result.skippedRows} 行复用。`, { muteable: false });
        await refreshIndexStatus(false);
        return;
      }
      notify('error', `交火索引快照未完成：${result.error || '未知原因'}`, { muteable: false });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : '未知错误';
      notify('error', `交火索引快照重建失败：${msg}`, { muteable: false });
    } finally {
      buildBusy.value = false;
    }
  }

  const hasValidationErrors = computed(() => validationErrors.value.length > 0);
  const currentStatusKey = computed(() => indexStats.value?.status || 'none');
  const statusLabel = computed(() => STATUS_LABELS[currentStatusKey.value] || currentStatusKey.value);
  const statusVariant = computed<BadgeVariant>(() => STATUS_VARIANTS[currentStatusKey.value] || 'neutral');
  const statusStatsItems = computed<VectorIndexStatsItem[]>(() => {
    const stats = indexStats.value;
    return [
      { label: '索引 ID', value: stats?.indexId || '—', key: 'indexId' },
      { label: '后端', value: stats?.backend || 'none' },
      { label: '行 / 分片', value: `${displayRowCount.value} / ${displayChunkCount.value}` },
      { label: 'Base / Delta', value: `${stats?.baseShardCount || 0} / ${stats?.deltaShardCount || 0}` },
      { label: 'Tombstone', value: `${stats?.tombstoneRowCount || 0} 行 / ${stats?.tombstoneChunkCount || 0} 块` },
      { label: '外置体积', value: formatBytes(stats?.externalTotalBytes || 0) },
      { label: '缓存体积', value: formatBytes(stats?.cacheTotalBytes || 0) },
      {
        label: '归档队列',
        value: `${(stats?.flushTaskDirtyCount || 0) + (stats?.flushTaskQueuedCount || 0) + (stats?.flushTaskFlushingCount || 0)} 等待 / ${stats?.flushTaskFailedCount || 0} 失败`,
        key: 'flushQueue',
      },
      {
        label: 'Legacy 待迁移',
        value: healthReport.value?.legacyManifestCount || 0,
      },
      { label: '更新时间', value: formatTime(stats?.updatedAt || ''), key: 'updatedAt' },
      {
        label: '身份健康',
        wide: true,
        value: `${healthReport.value?.status || 'unknown'} / ${healthReport.value?.identityMismatchCount || 0} identity / ${healthReport.value?.pathIdentityCollisionCount || 0} collision / ${healthReport.value?.checksumMismatchCount || 0} checksum`,
      },
    ];
  });
  const promptTemplateMode = computed<'default' | 'custom'>(() =>
    promptFingerprint(promptSegments.value) === promptFingerprint(defaultKeywordPromptGroup())
      ? 'default'
      : 'custom',
  );

  refresh();

  return {
    form,
    promptSegments,
    promptDirty,
    message,
    validationErrors,
    hasValidationErrors,
    buildBusy,
    maintenanceBusy,
    statusLoading,
    indexStats,
    healthReport,
    statusLabel,
    statusVariant,
    statusStatsItems,
    promptTemplateMode,
    refresh,
    refreshIndexStatus,
    clearIndexCache,
    deleteCurrentIndex,
    migrateLegacyIndex,
    previewRecentFixedInjectCount,
    setApiField,
    setNumberField,
    setBooleanField,
    setV2WriteScopeAllowlist,
    setMinScore,
    addPromptSegment,
    deletePromptSegment,
    updatePromptSegment,
    savePromptGroup,
    resetPromptGroup,
    buildNow,
  };
}
