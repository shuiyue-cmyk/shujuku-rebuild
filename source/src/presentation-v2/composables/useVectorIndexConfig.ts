/**
 * useVectorIndexConfig — 交火模式（向量混合增强）页配置 + buildNow 编排。
 *
 * Backed by `src/` (`services.vector`, `services.recall`, `services.settings`, `vector-config`).
 * Zero legacy imports. Safe when `getUiBridge() === null`.
 */
import { computed, reactive, ref } from 'vue';
import {
  createDefaultKeywordPromptGroup,
  createDefaultVectorMemoryConfig,
  normalizeVectorMemoryConfig,
  type ExtendedVectorMemoryConfig,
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
  flushTaskLastError?: string;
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

const CHAT_ACTION_SCOPE_CHANGED_MESSAGE = '确认期间当前聊天或隔离标识已切换，本次操作未执行；请在当前聊天重新操作。';

type VectorNumberFieldKey =
  | 'summaryIndexKeywordMinRows' | 'topK' | 'recallCandidateLimit'
  | 'recentFixedInjectCount' | 'summaryChunkSentenceCount'
  | 'summaryIndexArchiveMaxConcurrency' | 'summaryIndexArchiveMaxInputChars'
  | 'summaryIndexArchiveEmbeddingConcurrency' | 'keywordContextPairCount'
  | 'keywordGenerationMaxAttempts' | 'summaryIndexRollingDeltaFoldThreshold';

/** Bounds mirror `normalizeVectorMemoryConfig` (domain/vector/vector-config.ts). */
const NUMBER_FIELD_BOUNDS: Record<VectorNumberFieldKey, { readonly min: number; readonly max: number }> = {
  topK: { min: 1, max: 500 },
  recallCandidateLimit: { min: 1, max: 5000 },
  recentFixedInjectCount: { min: 0, max: 1000 },
  summaryIndexKeywordMinRows: { min: 1, max: 10000 },
  summaryChunkSentenceCount: { min: 1, max: 100 },
  summaryIndexArchiveMaxConcurrency: { min: 1, max: 256 },
  summaryIndexArchiveMaxInputChars: { min: 1, max: 1000000 },
  summaryIndexArchiveEmbeddingConcurrency: { min: 1, max: 32 },
  keywordContextPairCount: { min: 0, max: 100 },
  keywordGenerationMaxAttempts: { min: 1, max: 10 },
  summaryIndexRollingDeltaFoldThreshold: { min: 1, max: 10000 },
};

interface ScopeInspectionLike {
  readonly status: string;
  readonly chunkCount: number;
  readonly packCount: number;
  readonly byteLength: number;
  readonly updatedAt: number | null;
  readonly missingPackHashes?: readonly string[];
}

type VectorServiceExtended = {
  getScopeChunks?: (chatId: string, isolationKey: string) => readonly unknown[];
  hydrateScope?: (chatId: string, isolationKey: string) => Promise<readonly unknown[]>;
  inspectScope?: (chatId: string, isolationKey: string) => Promise<ScopeInspectionLike>;
  clearTempCache?: (chatId: string, isolationKey: string) => void;
  countChronicleRows?: (catalog: unknown) => number;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function defaultKeywordPromptGroup(): VectorMemoryKeywordPromptSegment_ACU[] {
  return createDefaultKeywordPromptGroup().map((seg) => ({ ...seg }));
}

function createEmptyForm(): VectorIndexForm {
  // Single source of truth: every default comes from the domain config so the
  // form never diverges from what `normalizeVectorMemoryConfig({})` applies.
  const defaults = createDefaultVectorMemoryConfig();
  return {
    embeddingEndpoint: defaults.embeddingEndpoint,
    embeddingModel: defaults.embeddingModel,
    embeddingApiKey: defaults.embeddingApiKey,
    rerankEndpoint: defaults.rerankEndpoint,
    rerankModel: defaults.rerankModel,
    rerankApiKey: defaults.rerankApiKey,
    summaryIndexKeywordMinRows: defaults.summaryIndexKeywordMinRows,
    topK: defaults.topK,
    minScore: defaults.minScore,
    recallCandidateLimit: defaults.recallCandidateLimit,
    recentFixedInjectCount: defaults.recentFixedInjectCount,
    vectorNamespace: defaults.vectorNamespace,
    summaryChunkSentenceCount: defaults.summaryChunkSentenceCount,
    summaryIndexChunkChronicleBySentence: defaults.summaryIndexChunkChronicleBySentence,
    hybridRetrievalEnabled: defaults.hybridRetrievalEnabled,
    summaryIndexArchiveMaxConcurrency: defaults.summaryIndexArchiveMaxConcurrency,
    summaryIndexArchiveMaxInputChars: defaults.summaryIndexArchiveMaxInputChars,
    summaryIndexArchiveEmbeddingConcurrency: defaults.summaryIndexArchiveEmbeddingConcurrency,
    summaryIndexRollingDeltaEnabled: defaults.summaryIndexRollingDeltaEnabled,
    summaryIndexRollingDeltaFoldThreshold: defaults.summaryIndexRollingDeltaFoldThreshold,
    summaryIndexV2WriteEnabled: defaults.summaryIndexV2WriteEnabled,
    summaryIndexV2WriteScopeAllowlistText: defaults.summaryIndexV2WriteScopeAllowlist.join('\n'),
    summaryIndexContentPackWriteEnabled: defaults.summaryIndexContentPackWriteEnabled,
    summaryIndexContentPackWriteScopeAllowlistText: defaults.summaryIndexContentPackWriteScopeAllowlist.join('\n'),
    keywordApiPreset: defaults.keywordApiPreset,
    keywordGenerationEnabled: defaults.keywordGenerationEnabled,
    keywordContextPairCount: defaults.keywordContextPairCount,
    keywordGenerationMaxAttempts: defaults.keywordGenerationMaxAttempts,
  };
}

function clampNumberField(key: VectorNumberFieldKey, raw: number | string): number {
  const bounds = NUMBER_FIELD_BOUNDS[key];
  const numeric = Number(raw);
  if (!Number.isFinite(numeric)) return bounds.min;
  return Math.min(bounds.max, Math.max(bounds.min, Math.round(numeric)));
}

/** Maps a stored keyword preset reference (id or legacy name) to the preset id. */
function resolveKeywordApiPresetForForm(ref: string): string {
  const trimmed = String(ref ?? '').trim();
  if (!trimmed) return '';
  const bridge = getUiBridge();
  if (bridge) {
    try {
      const presets = bridge.runtime.services.settings.listApiPresets();
      const found = presets.find((preset) => preset.id === trimmed || preset.name === trimmed);
      if (found) return found.id || found.name;
    } catch {
      // Fall through with the stored reference; domain resolution matches by id or name.
    }
  }
  return trimmed;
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

function readLiveRowCount(chatId: string, isolationKey: string): number {
  const bridge = getUiBridge();
  if (!bridge || !chatId) return 0;
  const vectorService = bridge.runtime.services.vector as unknown as VectorServiceExtended;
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
  if (form.summaryIndexKeywordMinRows < 1) {
    errors.push('触发阈值必须大于等于 1。');
  }
  if (form.recallCandidateLimit < form.topK) {
    errors.push('候选上限不能小于 TopK。');
  }
  if (form.summaryIndexArchiveMaxInputChars < 1) {
    errors.push('单请求字符预算必须大于等于 1。');
  }
  if (form.recentFixedInjectCount < 0) {
    errors.push('固定写入不能为负数。');
  }
  if (form.keywordGenerationMaxAttempts < 1) {
    errors.push('关键词最大尝试次数必须大于等于 1。');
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
    const normalized: ExtendedVectorMemoryConfig = bridge && !pending
      ? bridge.runtime.services.vector.getConfig() as ExtendedVectorMemoryConfig
      : normalizeVectorMemoryConfig(raw);

    form.embeddingEndpoint = normalized.embeddingEndpoint || '';
    form.embeddingModel = normalized.embeddingModel || '';
    form.embeddingApiKey = normalized.embeddingApiKey || '';
    form.rerankEndpoint = normalized.rerankEndpoint || '';
    form.rerankModel = normalized.rerankModel || '';
    form.rerankApiKey = normalized.rerankApiKey || '';
    form.topK = normalized.topK;
    form.minScore = normalized.minScore;
    form.summaryIndexKeywordMinRows = normalized.summaryIndexKeywordMinRows;
    form.recallCandidateLimit = normalized.recallCandidateLimit;
    form.recentFixedInjectCount = normalized.recentFixedInjectCount;
    form.vectorNamespace = normalized.vectorNamespace;
    form.summaryChunkSentenceCount = normalized.summaryChunkSentenceCount;
    form.summaryIndexChunkChronicleBySentence = normalized.summaryIndexChunkChronicleBySentence;
    form.hybridRetrievalEnabled = normalized.hybridRetrievalEnabled;
    form.summaryIndexArchiveMaxConcurrency = normalized.summaryIndexArchiveMaxConcurrency;
    form.summaryIndexArchiveMaxInputChars = normalized.summaryIndexArchiveMaxInputChars;
    form.summaryIndexArchiveEmbeddingConcurrency = normalized.summaryIndexArchiveEmbeddingConcurrency;
    form.summaryIndexRollingDeltaEnabled = normalized.summaryIndexRollingDeltaEnabled;
    form.summaryIndexRollingDeltaFoldThreshold = normalized.summaryIndexRollingDeltaFoldThreshold;
    form.summaryIndexV2WriteEnabled = normalized.summaryIndexV2WriteEnabled;
    form.summaryIndexV2WriteScopeAllowlistText = normalized.summaryIndexV2WriteScopeAllowlist.join('\n');
    form.summaryIndexContentPackWriteEnabled = normalized.summaryIndexContentPackWriteEnabled;
    form.summaryIndexContentPackWriteScopeAllowlistText = normalized.summaryIndexContentPackWriteScopeAllowlist.join('\n');
    form.keywordApiPreset = resolveKeywordApiPresetForForm(normalized.keywordApiPreset);
    form.keywordGenerationEnabled = normalized.keywordGenerationEnabled;
    form.keywordContextPairCount = normalized.keywordContextPairCount;
    form.keywordGenerationMaxAttempts = normalized.keywordGenerationMaxAttempts;

    if (!promptDirty.value) {
      promptSegments.value = cloneSegments(normalized.keywordPromptGroup);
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

  async function persistWithRollback(
    patch: Record<string, unknown>,
    rollback: () => void,
  ): Promise<boolean> {
    const result = await patchGlobalVectorConfig(patch);
    if (!result.ok) {
      rollback();
      toast.error(result.message || '保存失败。');
      runValidation();
      return false;
    }
    runValidation();
    return true;
  }

  function setApiField<
    K extends 'vectorNamespace' | 'keywordApiPreset',
  >(key: K, raw: string | number): Promise<boolean> {
    const value = typeof raw === 'string' ? raw : String(raw ?? '');
    const next = value.trim();
    const previous = form[key];
    form[key] = next;
    runValidation();
    return persistWithRollback({ [key]: next }, () => {
      form[key] = previous;
    });
  }

  function setNumberField<K extends VectorNumberFieldKey>(key: K, raw: number | string): Promise<boolean> {
    const previous = form[key];
    const previousRecall = form.recallCandidateLimit;
    const previousTopK = form.topK;
    let num = clampNumberField(key, raw);
    form[key] = num;
    const patch: Record<string, unknown> = { [key]: num };
    // Domain invariant: recallCandidateLimit >= topK (auto-corrected on normalize).
    if (key === 'topK' && form.recallCandidateLimit < num) {
      form.recallCandidateLimit = num;
      patch['recallCandidateLimit'] = num;
    }
    if (key === 'recallCandidateLimit' && num < form.topK) {
      num = form.topK;
      form.recallCandidateLimit = num;
      patch['recallCandidateLimit'] = num;
    }
    runValidation();
    return persistWithRollback(patch, () => {
      form[key] = previous;
      form.recallCandidateLimit = previousRecall;
      form.topK = previousTopK;
    });
  }

  function setBooleanField<
    K extends 'summaryIndexRollingDeltaEnabled' | 'summaryIndexV2WriteEnabled' | 'summaryIndexContentPackWriteEnabled'
      | 'keywordGenerationEnabled' | 'summaryIndexChunkChronicleBySentence' | 'hybridRetrievalEnabled',
  >(key: K, value: boolean): Promise<boolean> {
    const next = value === true;
    const previous = form[key];
    form[key] = next;
    runValidation();
    return persistWithRollback({ [key]: next }, () => {
      form[key] = previous;
    });
  }

  function setV2WriteScopeAllowlist(raw: string): Promise<boolean> {
    const previous = form.summaryIndexV2WriteScopeAllowlistText;
    const normalized = Array.from(new Set(String(raw || '')
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean)));
    form.summaryIndexV2WriteScopeAllowlistText = normalized.join('\n');
    runValidation();
    return persistWithRollback({ summaryIndexV2WriteScopeAllowlist: normalized }, () => {
      form.summaryIndexV2WriteScopeAllowlistText = previous;
    });
  }

  function previewRecentFixedInjectCount(raw: number | string): void {
    const bounds = NUMBER_FIELD_BOUNDS.recentFixedInjectCount;
    const value = Number(raw);
    form.recentFixedInjectCount = Number.isFinite(value)
      ? Math.min(bounds.max, Math.max(bounds.min, Math.floor(value)))
      : bounds.min;
  }

  function setMinScore(raw: number | string): Promise<boolean> {
    const previous = form.minScore;
    let num = Number(raw);
    if (!Number.isFinite(num)) num = 0;
    if (num < 0) num = 0;
    if (num > 1) num = 1;
    form.minScore = num;
    runValidation();
    return persistWithRollback({ minScore: num }, () => {
      form.minScore = previous;
    });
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

  async function savePromptGroup(): Promise<boolean> {
    const segs = prepareKeywordPromptGroup(promptSegments.value);
    const result = await patchGlobalVectorConfig({ keywordPromptGroup: segs });
    if (!result.ok) {
      toast.error(result.message || '保存失败。');
      return false;
    }
    promptSegments.value = cloneSegments(segs);
    promptDirty.value = false;
    notify('success', '关键词生成提示词已保存');
    return true;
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
      const vectorService = bridge?.runtime.services.vector as unknown as VectorServiceExtended | undefined;

      let inspection: ScopeInspectionLike | null = null;
      let inspectError = '';
      if (bridge && chatId && vectorService) {
        if (typeof vectorService.hydrateScope === 'function') {
          try {
            await vectorService.hydrateScope(chatId, isolationKey);
          } catch (error: unknown) {
            inspectError = error instanceof Error ? error.message : String(error);
          }
        }
        if (typeof vectorService.inspectScope === 'function') {
          try {
            inspection = await vectorService.inspectScope(chatId, isolationKey);
          } catch (error: unknown) {
            if (!inspectError) inspectError = error instanceof Error ? error.message : String(error);
          }
        }
      }

      const packRefs = bridge && chatId
        ? bridge.runtime.services.vector.getPackRefs(chatId, isolationKey)
        : [];
      const packBytes = packRefs.reduce((sum, refItem) => sum + (refItem.byteLength || 0), 0);
      const liveRowCount = chatId ? readLiveRowCount(chatId, isolationKey) : 0;
      const rowCount = inspection ? inspection.chunkCount : liveRowCount;
      const packCount = inspection ? inspection.packCount : packRefs.length;
      displayRowCount.value = rowCount;
      displayChunkCount.value = packCount;

      const inspectionStatusKey = inspection
        ? (inspection.status === 'missing_pack'
          ? 'missing'
          : inspection.status === 'corrupt'
            ? 'corrupt'
            : inspection.status === 'incompatible'
              ? 'incompatible'
              : inspection.status === 'ready'
                ? 'ready'
                : 'none')
        : null;
      const status = pausedByRecall
        ? 'paused_by_recall'
        : inspectionStatusKey ?? (inspectError && chatId ? 'corrupt' : (packRefs.length > 0 ? 'ready' : 'none'));

      const stats: VectorIndexStatsSnapshot = {
        indexId: chatId ? `${chatId}:${isolationKey || 'default'}` : '—',
        backend: (inspection ? inspection.status !== 'none' : packRefs.length > 0) ? 'vnext' : 'none',
        status,
        rowCount,
        chunkCount: inspection ? inspection.chunkCount : liveRowCount,
        baseShardCount: packCount,
        deltaShardCount: 0,
        tombstoneRowCount: 0,
        tombstoneChunkCount: 0,
        externalTotalBytes: inspection ? inspection.byteLength : packBytes,
        cacheTotalBytes: 0,
        flushTaskDirtyCount: 0,
        flushTaskQueuedCount: 0,
        flushTaskFlushingCount: 0,
        flushTaskFailedCount: inspectError ? 1 : 0,
        flushTaskLastError: inspectError,
        updatedAt: inspection && inspection.updatedAt !== null
          ? new Date(inspection.updatedAt).toISOString()
          : '',
      };

      indexStats.value = stats;
      healthReport.value = {
        status: pausedByRecall
          ? 'paused'
          : inspection === null
            ? (inspectError ? 'corrupt' : 'ok')
            : inspection.status === 'ready'
              ? 'ok'
              : inspection.status,
        legacyManifestCount: 0,
        identityMismatchCount: 0,
        pathIdentityCollisionCount: 0,
        checksumMismatchCount: 0,
      };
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
      if (!bridge || !chatId) {
        notify('warning', '当前没有聊天，临时缓存无需清理。', { muteable: false });
        return;
      }
      // Wave 2 semantics: temp-cache clear only evicts in-memory scope state;
      // persisted packs (IndexedDB) are never deleted here. Prefer the explicit
      // clearTempCache alias when the runtime exposes it.
      const vectorService = bridge.runtime.services.vector as unknown as VectorServiceExtended;
      if (typeof vectorService.clearTempCache === 'function') {
        vectorService.clearTempCache(chatId, isolationKey);
      } else {
        bridge.runtime.services.vector.clearScopeCache(chatId, isolationKey);
      }
      // Re-hydrate persisted state so the panel reflects the surviving index.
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
      if (!bridge || !chatId) {
        notify('info', '当前聊天没有可删除的交火索引。', { muteable: false });
        return;
      }
      const vec = bridge.runtime.services.vector;
      if (typeof vec.deleteScopeIndex !== 'function') {
        notify('error', '当前运行时不支持删除持久化交火索引，本次未执行删除（“清空临时缓存”不会删除持久化索引）。', { muteable: false });
        return;
      }
      const deleted = await vec.deleteScopeIndex(chatId, isolationKey);
      await refreshIndexStatus(false);
      if (deleted === false) {
        notify('error', '当前聊天的交火索引删除未完全完成，请稍后重试。', { muteable: false });
        return;
      }
      notify('success', '当前聊天的交火索引已删除。需要使用时请重新构建。', { muteable: false });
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
      const bridge = getUiBridge();
      const chatId = getCurrentChatId();
      const isolationKey = bridge?.runtime.services.settings.getActiveIsolationCode() ?? '';
      const vectorService = bridge?.runtime.services.vector as unknown as VectorServiceExtended | undefined;
      if (!bridge || !chatId || typeof vectorService?.hydrateScope !== 'function') {
        notify('info', '当前没有可迁移的旧交火索引。', { muteable: false });
        return;
      }
      // Legacy localStorage vector keys migrate automatically inside the
      // IndexedDB store factory; hydrating surfaces whatever was migrated.
      let chunks: readonly unknown[] | null = null;
      try {
        chunks = await vectorService.hydrateScope(chatId, isolationKey);
      } catch {
        chunks = null;
      }
      await refreshIndexStatus(false);
      if (chunks && chunks.length > 0) {
        notify('success', `已加载持久化交火索引：${chunks.length} 个分片（旧存储数据已自动迁移，无需手动迁移）。`, { muteable: false });
      } else {
        notify('info', '当前没有可迁移的旧交火索引。', { muteable: false });
      }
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
    const liveConfig = bridge.runtime.services.vector.getConfig();
    if (!liveConfig.enabled) {
      notify('warning', '交火模式未启用：请先开启交火模式并保存向量服务配置后再构建索引。', { muteable: false });
      return;
    }
    if (!liveConfig.embeddingEndpoint.trim() || !liveConfig.embeddingModel.trim()) {
      notify('error', '向量服务配置不完整：请先填写向量化 URL 和模型名后再构建索引。', { muteable: false });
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
        if (result.indexedRows + result.skippedRows === 0) {
          notify('info', '当前纪要表没有可索引的行，交火索引未构建。', { muteable: false });
        } else {
          notify('success', `交火索引快照重建完成：${result.indexedRows} 行新增，${result.skippedRows} 行复用。`, { muteable: false });
        }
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
