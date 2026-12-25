// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { NOOP_LOGGER } from '@core/contracts';
import type { TableCatalog } from '@core/table-model';
import { createUdbAppRuntime } from '@app/runtime';
import { bindUiBridge, unbindUiBridge } from '@ui-bridge';
import {
  createDefaultVectorMemoryConfig,
  DEFAULT_RERANK_INSTRUCTION,
  type ExtendedVectorMemoryConfig,
} from '../../src/domain/vector/vector-config';
import { createInMemoryVectorFileStore } from '../../src/domain/vector/vector-index-store';
import { useVectorApiConfig } from '../../src/presentation-v2/composables/useVectorApiConfig';
import { useVectorIndexConfig } from '../../src/presentation-v2/composables/useVectorIndexConfig';
import { useToastStore } from '../../src/presentation-v2/stores/toast-store';

function createHostWindow(chatId = 'w4e-chat', chat: unknown[] = []): Record<string, unknown> {
  const store: Record<string, unknown> = {};
  return {
    SillyTavern: {
      getContext: () => ({
        chat,
        chatId,
        extensionSettings: store,
        eventSource: { on: () => {}, removeListener: () => {}, emit: () => {} },
        eventTypes: {
          CHAT_CHANGED: 'chat_id_changed',
          MAIN_API_CHANGED: 'apiChanged',
          GENERATION_AFTER_COMMANDS: 'gac',
          CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
          GENERATE_AFTER_DATA: 'gad',
        },
        saveSettingsDebounced: () => {},
        saveChat: async () => {},
      }),
    },
  };
}

const flush = (ms = 30): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

function chronicleCatalog(): TableCatalog {
  return {
    mate: { type: 'chatSheets', version: 1 },
    sheet_chronicle: {
      uid: 'sheet_chronicle',
      name: '纪要表',
      orderNo: 0,
      content: [
        ['row_id', '编码索引', '时间跨度', '地点', '概览', '纪要'],
        ['1', 'AM0001', '第一日清晨', '北城', '林风启程', '林风在清晨离开北城，前往山门。'],
        ['2', 'AM0002', '第一日黄昏', '山门', '抵达山门', '林风抵达山门并与守门弟子交谈。'],
        ['3', 'AM0003', '第二日', '山门内', '入门修行', '林风正式入门，开始修行基本功。'],
      ],
      sourceData: {
        note: '',
        initNode: '',
        deleteNode: '',
        updateNode: '',
        insertNode: '',
        ddl: 'CREATE TABLE chronicle (row_id INTEGER PRIMARY KEY, code_index TEXT, chronicle_text TEXT)',
      },
    } as never,
  };
}

function extendedConfigOf(runtime: Awaited<ReturnType<typeof createUdbAppRuntime>>): ExtendedVectorMemoryConfig {
  return runtime.services.vector.getConfig() as unknown as ExtendedVectorMemoryConfig;
}

function stubEmbeddingFetch(): void {
  const fetchMock = vi.fn(async (_url: unknown, init?: unknown) => {
    let input: string[] = [];
    try {
      const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? '{}')) as { input?: string[] };
      input = Array.isArray(body.input) ? body.input : [];
    } catch {
      input = [];
    }
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        data: input.map((text, index) => ({ index, embedding: [1, text.length % 7, 0.5] })),
      }),
      text: async () => '',
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
}

describe('W4-E vector/crossfire UI composables', () => {
  let activeRuntime: Awaited<ReturnType<typeof createUdbAppRuntime>> | null = null;

  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    unbindUiBridge();
    if (activeRuntime) {
      await activeRuntime.dispose();
      activeRuntime = null;
    }
  });

  async function setupRuntime(chatId = 'w4e-chat') {
    const win = createHostWindow(chatId);
    const externalStore = createInMemoryVectorFileStore();
    const runtime = createUdbAppRuntime({
      getWindow: () => win,
      mountGlobalApi: false,
      logger: NOOP_LOGGER,
      vectorExternalStore: externalStore,
    });
    await runtime.start();
    bindUiBridge(runtime);
    activeRuntime = runtime;
    return { runtime, externalStore };
  }

  async function seedEmbeddingReadyRuntime(chatId: string): ReturnType<typeof setupRuntime> {
    const setup = await setupRuntime(chatId);
    stubEmbeddingFetch();
    await setup.runtime.services.settings.withWrite((draft) => {
      draft.globalMeta.summaryVectorIndexModeGlobal = true;
      draft.globalMeta.vectorMemoryConfigGlobal = {
        embeddingEndpoint: 'https://api.example.com/v1',
        embeddingApiKey: 'sk-test',
        embeddingModel: 'embed-v1',
        summaryIndexKeywordMinRows: 1,
      };
    });
    const catalog = chronicleCatalog();
    const synced = await setup.runtime.services.vector.syncChronicleIndex({
      chatId,
      isolationKey: '',
      catalog,
    });
    expect(synced.ok).toBe(true);
    expect(synced.indexedRows).toBe(3);
    return setup;
  }

  it('form defaults align with domain defaults (minRows/recall/namespace/sentences/keyword/prompt/rerank instruction)', async () => {
    await setupRuntime('w4e-defaults');
    const defaults = createDefaultVectorMemoryConfig();
    const idx = useVectorIndexConfig();
    expect(idx.form.summaryIndexKeywordMinRows).toBe(defaults.summaryIndexKeywordMinRows);
    expect(idx.form.recallCandidateLimit).toBe(defaults.recallCandidateLimit);
    expect(idx.form.vectorNamespace).toBe(defaults.vectorNamespace);
    expect(idx.form.summaryChunkSentenceCount).toBe(defaults.summaryChunkSentenceCount);
    expect(idx.form.keywordContextPairCount).toBe(defaults.keywordContextPairCount);
    expect(idx.form.keywordGenerationMaxAttempts).toBe(defaults.keywordGenerationMaxAttempts);
    expect(idx.form.summaryIndexV2WriteEnabled).toBe(defaults.summaryIndexV2WriteEnabled);
    expect(idx.promptSegments.value).toHaveLength(defaults.keywordPromptGroup.length);
    expect(idx.promptSegments.value.some((seg) => seg.content.includes('$RECENT_CONTEXT'))).toBe(true);
    expect(idx.promptSegments.value.some((seg) => seg.content.includes('$USER_INPUT'))).toBe(true);

    const apiCfg = useVectorApiConfig();
    expect(apiCfg.form.rerankInstruction).toBe(DEFAULT_RERANK_INSTRUCTION);
  });

  it('archive (5) + keyword (controls) + minRows/TopK/recall/fixed round-trip through domain config; 0 fixed rows and 0TK preserved', async () => {
    const { runtime } = await setupRuntime('w4e-roundtrip');
    await runtime.services.settings.withWrite((draft) => {
      draft.profiles['']!.sections['worldbookConfig'] = { zeroTkOccupyMode: true };
    });

    const idx = useVectorIndexConfig();
    expect(await idx.setBooleanField('summaryIndexChunkChronicleBySentence', true)).toBe(true);
    expect(await idx.setNumberField('summaryChunkSentenceCount', 5)).toBe(true);
    expect(await idx.setNumberField('summaryIndexArchiveMaxConcurrency', 7)).toBe(true);
    expect(await idx.setNumberField('summaryIndexArchiveMaxInputChars', 999)).toBe(true);
    expect(await idx.setNumberField('summaryIndexArchiveEmbeddingConcurrency', 2)).toBe(true);
    expect(await idx.setNumberField('summaryIndexKeywordMinRows', 7)).toBe(true);
    expect(await idx.setNumberField('topK', 10)).toBe(true);
    // recallCandidateLimit below topK is auto-corrected to topK (domain invariant).
    expect(await idx.setNumberField('recallCandidateLimit', 5)).toBe(true);
    expect(idx.form.recallCandidateLimit).toBe(10);
    // 0 fixed rows is a valid domain value ("no fixed rows") and must round-trip.
    expect(await idx.setNumberField('recentFixedInjectCount', 0)).toBe(true);
    expect(await idx.setBooleanField('keywordGenerationEnabled', true)).toBe(true);
    expect(await idx.setNumberField('keywordContextPairCount', 4)).toBe(true);
    expect(await idx.setNumberField('keywordGenerationMaxAttempts', 5)).toBe(true);
    // Out-of-range values clamp to domain bounds (topK max 500).
    expect(await idx.setNumberField('topK', 9999)).toBe(true);
    expect(idx.form.topK).toBe(500);
    expect(idx.form.recallCandidateLimit).toBe(500);

    const fresh = useVectorIndexConfig();
    expect(fresh.form.summaryIndexChunkChronicleBySentence).toBe(true);
    expect(fresh.form.summaryChunkSentenceCount).toBe(5);
    expect(fresh.form.summaryIndexArchiveMaxConcurrency).toBe(7);
    expect(fresh.form.summaryIndexArchiveMaxInputChars).toBe(999);
    expect(fresh.form.summaryIndexArchiveEmbeddingConcurrency).toBe(2);
    expect(fresh.form.summaryIndexKeywordMinRows).toBe(7);
    expect(fresh.form.topK).toBe(500);
    expect(fresh.form.recallCandidateLimit).toBe(500);
    expect(fresh.form.recentFixedInjectCount).toBe(0);
    expect(fresh.form.keywordGenerationEnabled).toBe(true);
    expect(fresh.form.keywordContextPairCount).toBe(4);
    expect(fresh.form.keywordGenerationMaxAttempts).toBe(5);

    const ext = extendedConfigOf(runtime);
    expect(ext.summaryIndexChunkChronicleBySentence).toBe(true);
    expect(ext.summaryChunkSentenceCount).toBe(5);
    expect(ext.summaryIndexArchiveMaxConcurrency).toBe(7);
    expect(ext.summaryIndexArchiveMaxInputChars).toBe(999);
    expect(ext.summaryIndexArchiveEmbeddingConcurrency).toBe(2);
    expect(ext.summaryIndexKeywordMinRows).toBe(7);
    expect(ext.keywordGenerationEnabled).toBe(true);
    expect(ext.keywordContextPairCount).toBe(4);
    expect(ext.keywordGenerationMaxAttempts).toBe(5);
    expect(ext.recentFixedInjectCount).toBe(0);

    const sections = runtime.services.settings.getActiveProfile().sections;
    expect((sections['worldbookConfig'] as Record<string, unknown>)['zeroTkOccupyMode']).toBe(true);
  });

  it('keyword preset stored by legacy name resolves to preset id; prompt editor round-trips into domain config', async () => {
    const { runtime } = await setupRuntime('w4e-keyword');
    await runtime.services.settings.withWrite((draft) => {
      draft.profiles['']!.apiPresets = [
        {
          id: 'preset-kw',
          name: '关键词预设',
          protocol: 'openai',
          endpoint: 'https://api.example.com/v1',
          apiKey: 'sk-kw',
          model: 'kw-model',
          stream: false,
          reasoningEffort: 'medium',
          temperature: 1,
          maxTokens: 4000,
          contextLimitTokens: 0,
          maxConcurrency: 0,
          rateLimitRpm: 0,
          customHeaders: {},
          extraPrompts: { scopeGuardTargets: [], safetyReviewTargets: [] },
        } as never,
      ];
      draft.profiles['']!.activeApiPresetId = 'preset-kw';
      draft.globalMeta.vectorMemoryConfigGlobal = {
        keywordGenerationEnabled: true,
        keywordApiPreset: '关键词预设',
      };
    });

    const idx = useVectorIndexConfig();
    expect(idx.form.keywordGenerationEnabled).toBe(true);
    // Legacy name reference is matched by name and presented as the preset id.
    expect(idx.form.keywordApiPreset).toBe('preset-kw');
    expect(extendedConfigOf(runtime).keywordApiPreset).toBe('关键词预设');

    expect(await idx.setApiField('keywordApiPreset', 'preset-kw')).toBe(true);
    const stored = runtime.services.settings.getSnapshot().globalMeta.vectorMemoryConfigGlobal as Record<string, unknown>;
    expect(stored['keywordApiPreset']).toBe('preset-kw');
    expect(extendedConfigOf(runtime).keywordApiPreset).toBe('preset-kw');

    idx.updatePromptSegment(0, { content: '自定义关键词系统提示词：$USER_INPUT' });
    expect(idx.promptDirty.value).toBe(true);
    expect(await idx.savePromptGroup()).toBe(true);
    expect(idx.promptDirty.value).toBe(false);

    const fresh = useVectorIndexConfig();
    expect(fresh.promptSegments.value[0]?.content).toContain('自定义关键词系统提示词');
    const ext = extendedConfigOf(runtime);
    expect(ext.keywordPromptGroup[0]?.content).toContain('自定义关键词系统提示词');
  });

  it('index setters roll back and surface errors when withWrite fails (no false saved state)', async () => {
    const { runtime } = await setupRuntime('w4e-index-fail');
    const idx = useVectorIndexConfig();
    const before = idx.form.summaryIndexArchiveMaxInputChars;
    const toast = useToastStore();
    const errSpy = vi.spyOn(toast, 'error');
    vi.spyOn(runtime.services.settings, 'withWrite').mockResolvedValueOnce({
      ok: false,
      persisted: false,
      snapshot: runtime.services.settings.getSnapshot(),
      error: 'QuotaExceededError',
    } as never);

    const ok = await idx.setNumberField('summaryIndexArchiveMaxInputChars', 12345);
    expect(ok).toBe(false);
    expect(idx.form.summaryIndexArchiveMaxInputChars).toBe(before);
    expect(errSpy).toHaveBeenCalled();
  });

  it('vector API saveAsync awaits withWrite: failure rolls back form and errors; legacy sync save() stays compatible', async () => {
    const { runtime } = await setupRuntime('w4e-api-fail');
    const apiCfg = useVectorApiConfig();
    apiCfg.form.embeddingEndpoint = 'https://api.example.com/v1/embeddings';
    apiCfg.form.embeddingModel = 'embed-v1';
    expect(await apiCfg.saveAsync()).toBe(true);
    await flush();
    expect(apiCfg.savedAt.value).not.toBeNull();

    apiCfg.form.embeddingModel = 'changed-model';
    const toast = useToastStore();
    const errSpy = vi.spyOn(toast, 'error');
    vi.spyOn(runtime.services.settings, 'withWrite').mockResolvedValueOnce({
      ok: false,
      persisted: false,
      snapshot: runtime.services.settings.getSnapshot(),
      error: 'disk full',
    } as never);
    expect(await apiCfg.saveAsync()).toBe(false);
    expect(apiCfg.form.embeddingModel).toBe('embed-v1');
    expect(apiCfg.errors.value.some((e) => e.includes('保存失败'))).toBe(true);
    expect(errSpy).toHaveBeenCalled();

    // Legacy synchronous save() contract (wave2-2): true on accepted dispatch,
    // persisted state lands asynchronously.
    apiCfg.form.rerankEndpoint = 'https://api.example.com/v1/rerank';
    apiCfg.form.rerankModel = 'rerank-1';
    expect(apiCfg.save()).toBe(true);
    await flush(60);
    const stored = runtime.services.settings.getSnapshot().globalMeta.vectorMemoryConfigGlobal as Record<string, unknown>;
    expect(stored['rerankEnabled']).toBe(true);
  });

  it('clear temp cache evicts memory only and preserves persisted index; delete index removes persisted files', async () => {
    const { runtime, externalStore } = await seedEmbeddingReadyRuntime('w4e-clear');
    const chatId = 'w4e-clear';
    const vec = runtime.services.vector as unknown as {
      clearTempCache: (c: string, i: string) => void;
      deleteScopeIndex: (c: string, i: string) => Promise<boolean>;
    };
    const clearSpy = vi.spyOn(vec, 'clearTempCache');
    const deleteSpy = vi.spyOn(vec, 'deleteScopeIndex');

    const idx = useVectorIndexConfig();
    await idx.clearIndexCache();
    expect(clearSpy).toHaveBeenCalledWith(chatId, '');
    expect(deleteSpy).not.toHaveBeenCalled();
    // Persisted index survives: status re-hydrates real rows/packs.
    expect(idx.statusStatsItems.value.find((item) => item.label === '行 / 分片')?.value).toBe('3 / 1');
    expect(idx.indexStats.value?.status).toBe('ready');
    expect(idx.indexStats.value?.rowCount).toBe(3);
    expect(idx.indexStats.value?.flushTaskLastError).toBe('');

    await idx.deleteCurrentIndex();
    expect(deleteSpy).toHaveBeenCalledWith(chatId, '');
    await idx.refreshIndexStatus(false);
    expect(idx.indexStats.value?.status).toBe('none');
    expect(idx.indexStats.value?.rowCount).toBe(0);
    const remaining = await externalStore.listPaths('udb_vectors');
    expect(remaining.filter((p) => p.includes('/packs/'))).toHaveLength(0);
    expect(remaining.filter((p) => p.includes('/scopes/'))).toHaveLength(0);
  });

  it('refreshIndexStatus hydrates persisted scope after in-memory cache eviction', async () => {
    const { runtime } = await seedEmbeddingReadyRuntime('w4e-hydrate');
    runtime.services.vector.clearScopeCache('w4e-hydrate', '');
    expect(runtime.services.vector.getPackRefs('w4e-hydrate', '')).toHaveLength(0);

    const idx = useVectorIndexConfig();
    await idx.refreshIndexStatus(false);
    expect(idx.indexStats.value?.rowCount).toBe(3);
    expect(idx.indexStats.value?.status).toBe('ready');
    expect(idx.indexStats.value?.chunkCount).toBe(3);
    expect(idx.indexStats.value?.updatedAt).not.toBe('');
  });

  it('buildNow refuses to fake success when crossfire is disabled or embedding config is incomplete', async () => {
    const { runtime } = await setupRuntime('w4e-build-guard');
    vi.spyOn(runtime.services.table, 'getCatalog').mockReturnValue(chronicleCatalog());
    const syncSpy = vi.spyOn(runtime.services.vector, 'syncChronicleIndex').mockResolvedValue({
      ok: true,
      indexedRows: 0,
      skippedRows: 0,
      removedRows: 0,
      mirrorRef: null,
    } as never);
    const toast = useToastStore();
    const warnSpy = vi.spyOn(toast, 'warning');
    const errorSpy = vi.spyOn(toast, 'error');

    const idx = useVectorIndexConfig();
    await idx.buildNow();
    expect(syncSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();

    await runtime.services.settings.withWrite((draft) => {
      draft.globalMeta.summaryVectorIndexModeGlobal = true;
    });
    await idx.buildNow();
    expect(syncSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
  });
});
