import { describe, expect, it, vi } from 'vitest';
import type { ISettingsDomain, SettingsSnapshot } from '@domain/contracts';
import type { IRecallDomain } from '@domain/m4-contracts';
import type { IExternalVectorFileStore, VectorMemoryConfig } from '@domain/m5-contracts';
import {
  createBrowserVectorFileStore,
  encodeFloat32Base64,
  normalizeVectorMemoryConfig,
  VectorDomainService,
  VectorHttpClient,
  VectorIndexStore,
} from '@domain/vector';
import { formatVectorApiErrors } from '../../../src/presentation-v2/composables/useVectorApiConfig';
import { createEmptySheet, type TableCatalog } from '@core/table-model';

function createChronicleCatalog(rows: readonly (readonly [string, string, string])[]): TableCatalog {
  const sheet = createEmptySheet({
    uid: 'sheet_summary_uid',
    name: '纪要表',
    headers: ['row_id', '编码索引', '纪要'],
    orderNo: 0,
  });
  sheet.content = [
    ['row_id', '编码索引', '纪要'],
    ...rows.map(row => [...row]),
  ];
  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
        wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 99 },
      },
    },
    sheet_summary: sheet,
  };
}

function createFakeSettings(rawVectorConfig: Record<string, unknown> | null): {
  settings: ISettingsDomain;
  getVectorConfigRef: () => Record<string, unknown> | null;
  updateVectorConfig: (next: Record<string, unknown> | null) => void;
} {
  let current = rawVectorConfig ? { ...rawVectorConfig } : null;

  const buildSnapshot = (): SettingsSnapshot => ({
    version: 1,
    globalMeta: {
      version: 1,
      activeIsolationCode: '',
      isolationCodeList: [],
      summaryVectorIndexModeGlobal: false,
      plotEnabledGlobal: false,
      vectorMemoryConfigGlobal: current,
    },
    activeIsolationCode: '',
    profile: {
      version: 1,
      apiPresets: [],
      activeApiPresetId: '',
      featurePresetIds: {},
      autoFill: {
        enabled: true,
        updateFrequency: 1,
        floorThreshold: 0,
        tokenThreshold: 0,
        minResponseLength: 0,
        skipFloors: 0,
        batchSize: 1,
      },
      activeTemplatePresetName: '',
      tableUpdateLocks: {},
      specialIndexLocks: {},
      sections: {},
    },
    profiles: {},
    customTemplates: {},
    templatePresets: {},
    apiPresetRevision: 1,
    migratedFromLegacy: false,
  });

  const settings: ISettingsDomain = {
    async load() {
      return buildSnapshot();
    },
    getSnapshot() {
      return buildSnapshot();
    },
    getActiveProfile() {
      return buildSnapshot().profile;
    },
    getActiveIsolationCode() {
      return '';
    },
    async withWrite() {
      return { ok: true, persisted: true, snapshot: buildSnapshot() };
    },
    resolveApiPreset() {
      return null;
    },
    listApiPresets() {
      return [];
    },
    async upsertApiPreset() {
      return { ok: true, persisted: true, snapshot: buildSnapshot() };
    },
    async deleteApiPreset() {
      return { ok: true, persisted: true, snapshot: buildSnapshot() };
    },
    async switchIsolationCode() {
      return { ok: true, persisted: true, snapshot: buildSnapshot() };
    },
    listTemplatePresets() {
      return [];
    },
    async upsertTemplatePreset() {
      return { ok: true, persisted: true, snapshot: buildSnapshot() };
    },
    async deleteTemplatePreset() {
      return { ok: true, persisted: true, snapshot: buildSnapshot() };
    },
    getActiveTemplateJson() {
      return '{}';
    },
    subscribe() {
      return () => {};
    },
    dispose() {},
  };

  return {
    settings,
    getVectorConfigRef: () => current,
    updateVectorConfig: next => {
      current = next ? { ...next } : null;
    },
  };
}

function createFakeRecall(paused: () => boolean): IRecallDomain {
  return {
    getSettings() {
      throw new Error('Not implemented in stub');
    },
    isStandaloneActive() {
      return paused();
    },
    isReplacingPlotTasks() {
      return false;
    },
    shouldPauseVectorAutoRecall() {
      return paused();
    },
    canReplacePlotTask() {
      return false;
    },
    async runRecall() {
      throw new Error('Not implemented in stub');
    },
    async runForPlotTask() {
      throw new Error('Not implemented in stub');
    },
    dispose() {},
  };
}

function createInMemoryExternalStore(): {
  store: IExternalVectorFileStore;
  files: Map<string, unknown>;
  deletedPaths: string[];
} {
  const files = new Map<string, unknown>();
  const deletedPaths: string[] = [];

  const store: IExternalVectorFileStore = {
    async writeJson(path, data) {
      files.set(path, data);
      return { ok: true, byteLength: JSON.stringify(data).length };
    },
    async readJson<T = unknown>(path: string) {
      return (files.get(path) as T | undefined) ?? null;
    },
    async deleteFile(path) {
      deletedPaths.push(path);
      return files.delete(path);
    },
  };

  return { store, files, deletedPaths };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function vectorForText(text: string): number[] {
  if (text.includes('怀表')) return [1, 0, 0];
  if (text.includes('酒馆')) return [0, 1, 0];
  if (text.includes('灯塔')) return [0, 0, 1];
  return [0.5, 0.5, 0];
}

describe('VectorHttpClient', () => {
  it('batches embeddings, preserves response index order, and supports f32b64 responses', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { input: string[] };
      // Return reversed index order to prove index restoration
      const data = parsed.input
        .map((text, idx) => ({
          index: idx,
          embedding: idx % 2 === 0
            ? encodeFloat32Base64(new Float32Array([idx + 1, text.length]))
            : [idx + 1, text.length],
        }))
        .reverse();
      return jsonResponse({ data });
    });

    const client = new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch });
    const config: VectorMemoryConfig = normalizeVectorMemoryConfig({
      enabled: true,
      embeddingEndpoint: 'https://api.example.com/v1',
      embeddingApiKey: 'sk-123',
      embeddingModel: 'embed-model',
      batchSize: 2,
    });

    const vectors = await client.embedTexts(['a', 'bb', 'ccc'], config);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(vectors.length).toBe(3);
    expect(Array.from(vectors[0]!)).toEqual([1, 1]);
    expect(Array.from(vectors[1]!)).toEqual([2, 2]);
    expect(Array.from(vectors[2]!)).toEqual([1, 3]);
  });

  it('batches rerank calls and preserves original document order', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { documents: string[] };
      return jsonResponse({
        results: parsed.documents.map((doc, index) => ({
          index,
          relevance_score: doc === 'best' ? 0.99 : 0.1 + index * 0.1,
        })).reverse(),
      });
    });

    const client = new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch });
    const config = normalizeVectorMemoryConfig({
      enabled: true,
      rerankEnabled: true,
      rerankEndpoint: 'https://api.example.com/v1/rerank',
      rerankModel: 'rerank-model',
      rerankBatchSize: 2,
    });

    const scores = await client.rerankDocuments('query', ['first', 'best', 'third'], config);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(scores[0]).toBeCloseTo(0.1, 6);
    expect(scores[1]).toBeCloseTo(0.99, 6);
    expect(scores[2]).toBeCloseTo(0.1, 6);
  });

  it('respects AbortSignal immediately', async () => {
    const fetchMock = vi.fn();
    const client = new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch });
    const config = normalizeVectorMemoryConfig({
      enabled: true,
      embeddingEndpoint: 'https://api.example.com/v1',
      embeddingModel: 'embed-model',
    });

    const controller = new AbortController();
    controller.abort();
    await expect(client.embedTexts(['hello'], config, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('VectorIndexStore', () => {
  it('writes content-addressed external packs, manifests, and GCs unreachable packs', async () => {
    const { store: externalStore, files } = createInMemoryExternalStore();
    const indexStore = new VectorIndexStore({
      externalStore,
      maxScopes: 2,
      packChunkLimit: 2,
      clock: { now: () => 1700000000000 },
    });

    const mirror1 = await indexStore.upsertScopeState(
      'chat-1::default',
      [
        {
          chunkId: 'sheet_summary:r1',
          rowKey: 'r1',
          rowOrder: 0,
          text: 'one',
          vector: new Float32Array([1, 0]),
          textHash: 'h1',
        },
        {
          chunkId: 'sheet_summary:r2',
          rowKey: 'r2',
          rowOrder: 1,
          text: 'two',
          vector: new Float32Array([0, 1]),
          textHash: 'h2',
        },
        {
          chunkId: 'sheet_summary:r3',
          rowKey: 'r3',
          rowOrder: 2,
          text: 'three',
          vector: new Float32Array([0.5, 0.5]),
          textHash: 'h3',
        },
      ],
      'sheet_summary',
    );

    expect(mirror1.packRefs).toHaveLength(2);
    expect(mirror1.manifestPath).toBeTruthy();
    expect(files.has(mirror1.manifestPath!)).toBe(true);
    for (const ref of mirror1.packRefs ?? []) {
      expect(files.has(ref.path)).toBe(true);
    }

    const reachable = new Set<string>([mirror1.packRefs![0]!.packHash]);
    const gcResult = await indexStore.collectGarbage(reachable);
    expect(gcResult.deletedCount).toBe(1);
    expect(gcResult.deletedHashes).toEqual([mirror1.packRefs![1]!.packHash]);
    expect(files.has(mirror1.packRefs![0]!.path)).toBe(true);
    expect(files.has(mirror1.packRefs![1]!.path)).toBe(false);

    // LRU eviction when exceeding maxScopes=2
    await indexStore.upsertScopeState('chat-2::default', [], 'sheet_summary');
    await indexStore.upsertScopeState('chat-3::default', [], 'sheet_summary');
    expect(indexStore.getScopeChunks('chat-1::default')).toHaveLength(0);
    expect(indexStore.getPackRefs('chat-1::default')).toHaveLength(0);
  });
});

describe('VectorDomainService', () => {
  it('syncs incrementally reusing unchanged textHashes and cleans up deleted rows', async () => {
    const embeddedBatches: string[][] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { input: string[] };
      embeddedBatches.push(parsed.input);
      return jsonResponse({
        data: parsed.input.map((text, index) => ({
          index,
          embedding: vectorForText(text),
        })),
      });
    });

    const { store: externalStore, files } = createInMemoryExternalStore();
    const { settings } = createFakeSettings({
      enabled: true,
      autoRetrieve: true,
      embeddingEndpoint: 'https://api.example.com/v1',
      embeddingApiKey: 'sk-key',
      embeddingModel: 'embed-v1',
      batchSize: 10,
      topK: 5,
      minScore: 0.2,
      vectorWeight: 0.7,
      lexicalWeight: 0.3,
      summaryIndexKeywordMinRows: 1,
    });

    const service = new VectorDomainService({
      settings,
      httpClient: new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch }),
      indexStore: new VectorIndexStore({ externalStore }),
      clock: { now: () => 1000 },
    });

    const catalog1 = createChronicleCatalog([
      ['r1', 'E001', '主角拾起银色怀表'],
      ['r2', 'E002', '众人来到老酒馆歇脚'],
    ]);

    const sync1 = await service.syncChronicleIndex({
      chatId: 'chat-a',
      isolationKey: '',
      catalog: catalog1,
    });

    expect(sync1.ok).toBe(true);
    expect(sync1.pausedByRecall).toBeUndefined();
    expect(sync1.indexedRows).toBe(2);
    expect(sync1.skippedRows).toBe(0);
    expect(sync1.removedRows).toBe(0);
    expect(sync1.mirrorRef?.sourceTableKey).toBe('sheet_summary');
    expect(sync1.mirrorRef?.packRefs?.length).toBe(1);
    expect(files.has(sync1.mirrorRef!.manifestPath!)).toBe(true);
    expect(embeddedBatches).toHaveLength(1);
    expect(embeddedBatches[0]).toHaveLength(2);

    // Sync again with r1 unchanged, r2 deleted, r3 added
    const catalog2 = createChronicleCatalog([
      ['r1', 'E001', '主角拾起银色怀表'],
      ['r3', 'E003', '海边灯塔亮起信号灯'],
    ]);

    const sync2 = await service.syncChronicleIndex({
      chatId: 'chat-a',
      isolationKey: '',
      catalog: catalog2,
    });

    expect(sync2.ok).toBe(true);
    expect(sync2.indexedRows).toBe(1);
    expect(sync2.skippedRows).toBe(1);
    expect(sync2.removedRows).toBe(1);
    expect(embeddedBatches).toHaveLength(2);
    expect(embeddedBatches[1]).toHaveLength(1);
    expect(embeddedBatches[1]![0]).toContain('灯塔');

    // Sync again with no changes: zero embedding calls
    const sync3 = await service.syncChronicleIndex({
      chatId: 'chat-a',
      isolationKey: '',
      catalog: catalog2,
    });
    expect(sync3.ok).toBe(true);
    expect(sync3.indexedRows).toBe(0);
    expect(sync3.skippedRows).toBe(2);
    expect(sync3.removedRows).toBe(0);
    expect(embeddedBatches).toHaveLength(2);

    expect(service.getPackRefs('chat-a', '')).toEqual(sync3.mirrorRef?.packRefs);

    // Searching finds the right row and never returns deleted r2
    const searchRes = await service.search({
      chatId: 'chat-a',
      isolationKey: '',
      query: '银色怀表',
    });
    expect(searchRes.ok).toBe(true);
    expect(searchRes.hits[0]?.rowKey).toBe('r1');
    expect(searchRes.hits.some(h => h.rowKey === 'r2')).toBe(false);

    service.clearScopeCache('chat-a', '');
    expect(service.getPackRefs('chat-a', '')).toEqual([]);
    service.dispose();
  });

  it('pauses sync and search when recallDomain.shouldPauseVectorAutoRecall() is true without altering user config', async () => {
    let recallPaused = true;
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { input: string[] };
      return jsonResponse({
        data: parsed.input.map((text, index) => ({
          index,
          embedding: vectorForText(text),
        })),
      });
    });

    const { settings, getVectorConfigRef } = createFakeSettings({
      enabled: true,
      autoRetrieve: true,
      embeddingEndpoint: 'https://api.example.com/v1',
      embeddingModel: 'embed-v1',
    });
    const originalConfigSnapshot = structuredClone(getVectorConfigRef());

    const service = new VectorDomainService({
      settings,
      recallDomain: createFakeRecall(() => recallPaused),
      httpClient: new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch }),
    });

    const catalog = createChronicleCatalog([['r1', 'E001', '主角拾起银色怀表']]);

    const pausedSync = await service.syncChronicleIndex({
      chatId: 'chat-p',
      isolationKey: 'slot1',
      catalog,
    });
    expect(pausedSync.ok).toBe(true);
    expect(pausedSync.pausedByRecall).toBe(true);
    expect(pausedSync.indexedRows).toBe(0);
    expect(pausedSync.mirrorRef).toBeNull();

    const pausedSearch = await service.search({
      chatId: 'chat-p',
      isolationKey: 'slot1',
      query: '银色怀表',
    });
    expect(pausedSearch.ok).toBe(true);
    expect(pausedSearch.pausedByRecall).toBe(true);
    expect(pausedSearch.hits).toEqual([]);

    // Zero HTTP requests and user config completely untouched
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getVectorConfigRef()).toEqual(originalConfigSnapshot);
    expect(service.getConfig().enabled).toBe(true);
    expect(service.getConfig().autoRetrieve).toBe(true);

    // Resuming recall allows normal sync immediately without re-enabling config
    recallPaused = false;
    const resumedSync = await service.syncChronicleIndex({
      chatId: 'chat-p',
      isolationKey: 'slot1',
      catalog,
    });
    expect(resumedSync.ok).toBe(true);
    expect(resumedSync.pausedByRecall).toBeUndefined();
    expect(resumedSync.indexedRows).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('performs hybrid search with optional reranking and falls back cleanly if rerank fails', async () => {
    let rerankShouldFail = false;
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/embeddings')) {
        const parsed = JSON.parse(String(init?.body)) as { input: string[] };
        return jsonResponse({
          data: parsed.input.map((text, index) => ({
            index,
            embedding: vectorForText(text),
          })),
        });
      }
      if (target.endsWith('/rerank')) {
        if (rerankShouldFail) {
          return new Response('server error', { status: 500, statusText: 'Internal Server Error' });
        }
        const parsed = JSON.parse(String(init?.body)) as { documents: string[] };
        return jsonResponse({
          results: parsed.documents.map((doc, index) => ({
            index,
            relevance_score: doc.includes('信号灯') ? 0.97 : 0.15,
          })),
        });
      }
      return new Response('not found', { status: 404 });
    });

    const { settings } = createFakeSettings({
      enabled: true,
      autoRetrieve: true,
      embeddingEndpoint: 'https://api.example.com/v1',
      embeddingModel: 'embed-v1',
      rerankEnabled: true,
      rerankEndpoint: 'https://api.example.com/v1',
      rerankModel: 'rerank-v1',
      topK: 1,
      minScore: 0.1,
      vectorWeight: 0.8,
      lexicalWeight: 0.2,
      summaryIndexKeywordMinRows: 1,
    });

    const service = new VectorDomainService({
      settings,
      httpClient: new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch }),
    });

    // Two 灯塔 rows pass the dense gate > topK=1, so rerank must run (baseline
    // skip rule) and its 信号灯 document wins over the fused order.
    const catalog = createChronicleCatalog([
      ['r1', 'E001', '主角拾起银色怀表'],
      ['r2', 'E002', '海边灯塔亮起信号灯'],
      ['r3', 'E003', '灯塔旁的旧码头'],
    ]);

    await service.syncChronicleIndex({
      chatId: 'chat-r',
      isolationKey: '',
      catalog,
    });

    const reranked = await service.search({
      chatId: 'chat-r',
      isolationKey: '',
      query: '灯塔',
    });
    expect(reranked.ok).toBe(true);
    expect(reranked.hits[0]?.rowKey).toBe('r2');
    expect(reranked.hits[0]?.rerankScore).toBeCloseTo(0.97, 6);

    // Rerank failure falls back to hybrid ranking without failing search
    rerankShouldFail = true;
    const fallback = await service.search({
      chatId: 'chat-r',
      isolationKey: '',
      query: '灯塔',
      bypassDedupe: true,
    });
    expect(fallback.ok).toBe(true);
    expect(['r2', 'r3']).toContain(fallback.hits[0]?.rowKey);
    expect(fallback.hits[0]?.rerankScore).toBeUndefined();
  });

  it('re-embeds all rows when embedding model changes', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { input: string[] };
      return jsonResponse({
        data: parsed.input.map((text, index) => ({
          index,
          embedding: vectorForText(text),
        })),
      });
    });

    const { settings, updateVectorConfig } = createFakeSettings({
      enabled: true,
      embeddingEndpoint: 'https://api.example.com/v1',
      embeddingModel: 'embed-v1',
    });

    const service = new VectorDomainService({
      settings,
      httpClient: new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch }),
    });

    const catalog = createChronicleCatalog([
      ['r1', 'E001', '主角拾起银色怀表'],
      ['r2', 'E002', '海边灯塔亮起信号灯'],
    ]);

    const s1 = await service.syncChronicleIndex({ chatId: 'c1', isolationKey: '', catalog });
    expect(s1.indexedRows).toBe(2);
    expect(s1.skippedRows).toBe(0);

    updateVectorConfig({
      enabled: true,
      embeddingEndpoint: 'https://api.example.com/v1',
      embeddingModel: 'embed-v2',
    });

    const s2 = await service.syncChronicleIndex({ chatId: 'c1', isolationKey: '', catalog });
    expect(s2.indexedRows).toBe(2);
    expect(s2.skippedRows).toBe(0);
  });

  it('persists and reloads scopes via browser storage fallback; clearScopeCache is memory-only and deleteScopeIndex deletes persisted keys', async () => {
    const rawStorage = new Map<string, string>();
    const storage = {
      getItem: (key: string) => rawStorage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        rawStorage.set(key, value);
      },
      removeItem: (key: string) => {
        rawStorage.delete(key);
      },
    };
    const browserStore = createBrowserVectorFileStore({ storage, prefix: 'test_vec:' })!;
    expect(browserStore).toBeDefined();

    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { input: string[] };
      return jsonResponse({
        data: parsed.input.map((text, index) => ({
          index,
          embedding: vectorForText(text),
        })),
      });
    });

    const { settings } = createFakeSettings({
      enabled: true,
      autoRetrieve: true,
      embeddingEndpoint: 'https://api.example.com/v1',
      embeddingModel: 'embed-v1',
    });

    const service1 = new VectorDomainService({
      settings,
      externalStore: browserStore,
      httpClient: new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch }),
    });
    const catalog = createChronicleCatalog([
      ['r1', 'E001', '主角拾起银色怀表'],
    ]);
    const syncRes = await service1.syncChronicleIndex({ chatId: 'chat-persist', isolationKey: '', catalog });
    expect(syncRes.ok).toBe(true);
    expect(rawStorage.size).toBeGreaterThan(0);

    // Reload into a brand-new VectorDomainService instance sharing the same storage
    const service2 = new VectorDomainService({
      settings,
      externalStore: browserStore,
      httpClient: new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch }),
    });
    const hydrated = await service2.hydrateScope('chat-persist', '');
    expect(hydrated).toHaveLength(1);
    expect(service2.getScopeChunks('chat-persist', '')).toHaveLength(1);
    expect(hydrated[0]?.rowKey).toBe('r1');

    // Clearing the temporary cache must NOT delete the persisted index:
    // memory is empty until the next hydration reloads the same packs.
    service2.clearScopeCache('chat-persist', '');
    expect(service2.getScopeChunks('chat-persist', '')).toHaveLength(0);
    expect(await service2.hydrateScope('chat-persist', '')).toHaveLength(1);

    // Explicit persisted deletion removes packs/pointer/manifest (the small
    // registry record may remain) and hydration finds nothing afterwards.
    expect(await service2.deleteScopeIndex('chat-persist', '')).toBe(true);
    const remainingIndexKeys = Array.from(rawStorage.keys()).filter(
      key => key.includes('/packs/') || key.includes('/scopes/') || key.includes('/manifests/'),
    );
    expect(remainingIndexKeys).toEqual([]);
    expect(await service2.hydrateScope('chat-persist', '')).toHaveLength(0);
  });
});

describe('formatVectorApiErrors', () => {
  it('checks security errors before missing embeddingEndpoint fallback', () => {
    const formatted = formatVectorApiErrors([
      'embeddingEndpoint 不安全：仅允许 https:// 或本地 http://',
      'embeddingEndpoint unsafe protocol http://evil.example',
      '缺少 embeddingEndpoint',
      '缺少 embeddingModel',
      'rerankEndpoint 和 rerankModel 必须同时填写或同时留空',
    ]);
    expect(formatted[0]).toBe('embeddingEndpoint 不安全：仅允许 https:// 或本地 http://');
    expect(formatted[1]).toBe('embeddingEndpoint unsafe protocol http://evil.example');
    expect(formatted[2]).toBe('缺少“向量化URL”');
    expect(formatted[3]).toBe('缺少“向量化模型名”');
    expect(formatted[4]).toBe('“重排URL”和“重排模型名”需要同时填写，或者同时留空');
  });
});

describe('Wave 1-4 Vector / Crossfire regressions', () => {
  it('merges summaryVectorIndexModeGlobal into enabled, auto-enables rerank when endpoint+model present, and aligns limits', () => {
    const { settings } = createFakeSettings({
      enabled: false,
      rerankEnabled: false,
      rerankEndpoint: 'https://rerank.example.com/v1',
      rerankModel: 'bge-reranker-v2-m3',
      rerankInstruction: '按剧情因果相关性排序',
      hybridRetrievalEnabled: false,
    });
    const origGetSnapshot = settings.getSnapshot.bind(settings);
    settings.getSnapshot = () => ({
      ...origGetSnapshot(),
      globalMeta: {
        ...origGetSnapshot().globalMeta,
        summaryVectorIndexModeGlobal: true,
      },
    });

    const service = new VectorDomainService({ settings });
    const cfg = service.getConfig();
    expect(cfg.enabled).toBe(true);
    expect(cfg.rerankEnabled).toBe(true);
    expect(cfg.topK).toBe(200);
    expect(cfg.minScore).toBe(0.35);
    expect(cfg.rerankBatchSize).toBe(300);
    expect(cfg.hybridRetrievalEnabled).toBe(false);
    expect(cfg.rerankInstruction).toBe('按剧情因果相关性排序');
  });

  it('sends rerankInstruction with credentials omit & redirect error, and formats CORS TypeError clearly', async () => {
    const captured: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      captured.push({
        url: String(input),
        init: init ?? {},
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.9 }] }), { status: 200 });
    });

    const client = new VectorHttpClient({ fetchFn: fetchMock });
    const { settings } = createFakeSettings({
      enabled: true,
      rerankEndpoint: 'https://rerank.example.com/v1',
      rerankModel: 'bge-reranker',
      rerankInstruction: '关注人物承诺与伏笔',
    });
    const service = new VectorDomainService({ settings, httpClient: client });
    const scores = await client.rerankDocuments('查询', ['文档一'], service.getConfig());
    expect(scores).toEqual([0.9]);
    expect(captured[0]?.init.credentials).toBe('omit');
    expect(captured[0]?.init.redirect).toBe('error');
    expect(captured[0]?.body['instruction']).toBe('关注人物承诺与伏笔');

    const corsClient = new VectorHttpClient({
      fetchFn: vi.fn<typeof fetch>(async () => {
        throw new TypeError('Failed to fetch');
      }),
    });
    await expect(
      corsClient.embedTexts(['hello'], {
        ...service.getConfig(),
        embeddingEndpoint: 'https://blocked.example.com/v1',
        embeddingModel: 'embed-m',
      }),
    ).rejects.toThrow(/CORS/);
  });

  it('writes crossfire summary index to worldbook with 8s dedup and deletes external file on deleteScopeIndex', async () => {
    const entries: Array<Record<string, unknown>> = [];
    const mockHost = {
      isWorldbookAvailable: () => true,
      getWorldbookEntries: vi.fn(async () => entries as never[]),
      setWorldbookEntries: vi.fn(async (_book: string, updated: readonly Record<string, unknown>[]) => {
        entries.splice(0, entries.length, ...updated);
        return true;
      }),
      createWorldbookEntries: vi.fn(async (_book: string, created: readonly Record<string, unknown>[]) => {
        entries.push(...created);
        return true;
      }),
    };
    const deletedPaths: string[] = [];
    const externalStore = {
      writeJson: vi.fn(async () => ({ ok: true, byteLength: 10 })),
      readJson: vi.fn(async () => null),
      deleteFile: vi.fn(async (p: string) => {
        deletedPaths.push(p);
        return true;
      }),
    };
    let now = 1000;
    const { settings } = createFakeSettings({
      enabled: true,
      summaryIndexKeywordMinRows: 2,
      embeddingEndpoint: 'https://api.example.com/v1',
      embeddingModel: 'embed-1',
    });

    const service = new VectorDomainService({
      settings,
      host: mockHost as never,
      externalStore,
      clock: { now: () => now },
    });

    // Below min rows -> skipped
    const below = await service.writeCrossfireSummaryIndexToWorldbook({
      targetBook: 'MainBook',
      hits: [{ rowKey: 'AM0001', text: '码头约定', score: 0.9, vectorScore: 0.9, lexicalScore: 0.5 }],
      totalRowCount: 1,
    });
    expect(below.skippedReason).toBe('below_min_rows');

    // First write creates TavernDB-ACU-CustomExport-纪要索引
    const first = await service.writeCrossfireSummaryIndexToWorldbook({
      targetBook: 'MainBook',
      hits: [{ rowKey: 'AM0001', text: '码头约定', score: 0.9, vectorScore: 0.9, lexicalScore: 0.5 }],
      totalRowCount: 5,
    });
    expect(first.ok).toBe(true);
    expect(mockHost.createWorldbookEntries).toHaveBeenCalledTimes(1);
    expect(entries[0]?.['comment']).toBe('TavernDB-ACU-CustomExport-纪要索引');

    // Within 8s same content -> deduplicated
    now += 4000;
    const dup = await service.writeCrossfireSummaryIndexToWorldbook({
      targetBook: 'MainBook',
      hits: [{ rowKey: 'AM0001', text: '码头约定', score: 0.9, vectorScore: 0.9, lexicalScore: 0.5 }],
      totalRowCount: 5,
    });
    expect(dup.skippedReason).toBe('deduplicated');

    // deleteScopeIndex removes external file
    expect(await service.deleteScopeIndex('chat-del', 'slot-a')).toBe(true);
    expect(deletedPaths.length).toBeGreaterThanOrEqual(1);
  });
});
