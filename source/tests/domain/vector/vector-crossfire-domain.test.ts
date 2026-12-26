import { describe, expect, it, vi } from 'vitest';
import type { ApiPresetConfig, IAiGateway, ISettingsDomain, SettingsSnapshot } from '@domain/contracts';
import type { IExternalVectorFileStore, VectorChunkRecord, VectorMemoryConfig } from '@domain/m5-contracts';
import {
  buildKeywordsQueryText,
  canonicalVectorNamespace,
  chunkTextBySentenceCount,
  convertLegacyVectorHotCacheRecords,
  countChronicleRows,
  createDefaultVectorFileStore,
  createDefaultVectorMemoryConfig,
  createDualTierVectorFileStore,
  createIndexedDbVectorFileStore,
  createInMemoryVectorFileStore,
  createLegacyIndexedDbHotCacheReader,
  createStFilesVectorExternalStore,
  DEFAULT_VECTOR_NAMESPACE,
  extractChronicleRows,
  formatCrossfireSummaryIndexMarkdown,
  getCrossfireSummaryIndexEntryComment,
  isDefaultVectorNamespace,
  migrateLegacyLocalStorageVectorKeys,
  normalizeVectorMemoryConfig,
  normalizeVectorScope,
  parseKeywordsFromAiReply,
  rankHybridHits,
  StFilesVectorExternalStore,
  buildSummaryVectorSourceText,
  cleanVectorChatName,
  DEFAULT_SUMMARY_INDEX_KEYWORD_MIN_ROWS,
  DEFAULT_VECTOR_HTTP_TIMEOUT_MS,
  extractRecentFixedChronicleRows,
  validateVectorMemoryConfig,
  VectorDomainService,
  VectorHttpClient,
  VectorIndexStore,
  type LegacyVectorHotCacheReader,
  type LegacyVectorStorageLike,
  type StFilesFetchFn,
  type VectorIdbDatabaseLike,
  type VectorIdbRequestLike,
  type VectorIndexedDbFactoryLike,
} from '@domain/vector';
import { createEmptySheet, type TableCatalog } from '@core/table-model';

// ─── Shared fakes ────────────────────────────────────────────────────────────

function createFakeSettings(options: {
  raw?: Record<string, unknown> | null;
  apiPresets?: readonly ApiPresetConfig[];
  sections?: Record<string, unknown>;
}): ISettingsDomain {
  const presets = options.apiPresets ?? [];
  const buildSnapshot = (): SettingsSnapshot => ({
    version: 1,
    globalMeta: {
      version: 1,
      activeIsolationCode: '',
      isolationCodeList: [],
      summaryVectorIndexModeGlobal: false,
      plotEnabledGlobal: false,
      vectorMemoryConfigGlobal: options.raw ?? null,
    },
    activeIsolationCode: '',
    profile: {
      version: 1,
      apiPresets: [...presets],
      activeApiPresetId: presets[0]?.id ?? '',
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
      sections: options.sections ?? {},
    },
    profiles: {},
    customTemplates: {},
    templatePresets: {},
    apiPresetRevision: 1,
    migratedFromLegacy: false,
  });
  const settings: ISettingsDomain = {
    async load() { return buildSnapshot(); },
    getSnapshot() { return buildSnapshot(); },
    getActiveProfile() { return buildSnapshot().profile; },
    getActiveIsolationCode() { return ''; },
    async withWrite() { return { ok: true, persisted: true, snapshot: buildSnapshot() }; },
    resolveApiPreset(_role, explicitPresetId) {
      if (explicitPresetId) {
        const found = presets.find(p => p.id === explicitPresetId || p.name === explicitPresetId);
        if (found) return found;
      }
      return presets[0] ?? null;
    },
    listApiPresets() { return [...presets]; },
    async upsertApiPreset() { return { ok: true, persisted: true, snapshot: buildSnapshot() }; },
    async deleteApiPreset() { return { ok: true, persisted: true, snapshot: buildSnapshot() }; },
    async switchIsolationCode() { return { ok: true, persisted: true, snapshot: buildSnapshot() }; },
    listTemplatePresets() { return []; },
    async upsertTemplatePreset() { return { ok: true, persisted: true, snapshot: buildSnapshot() }; },
    async deleteTemplatePreset() { return { ok: true, persisted: true, snapshot: buildSnapshot() }; },
    getActiveTemplateJson() { return '{}'; },
    subscribe() { return () => {}; },
    dispose() {},
  };
  return settings;
}

function makeApiPreset(id: string, name: string): ApiPresetConfig {
  const preset = {
    id,
    name,
    protocol: 'openai',
    endpoint: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'gpt-test',
    stream: false,
    reasoningEffort: 'auto',
    temperature: 0.7,
    maxTokens: 2000,
    contextLimitTokens: 128000,
    maxConcurrency: 2,
    rateLimitRpm: 0,
    customHeaders: {},
    extraPrompts: { system: '', post: '' },
  };
  return preset as unknown as ApiPresetConfig;
}

function createFilesBackedStore(): {
  store: IExternalVectorFileStore & { listPaths(prefix: string): Promise<string[]> };
  files: Map<string, unknown>;
} {
  const files = new Map<string, unknown>();
  const store: IExternalVectorFileStore & { listPaths(prefix: string): Promise<string[]> } = {
    async writeJson(path, data) {
      files.set(path, data);
      return { ok: true, byteLength: JSON.stringify(data).length };
    },
    async readJson<T = unknown>(path: string) {
      return (files.get(path) as T | undefined) ?? null;
    },
    async deleteFile(path) {
      return files.delete(path);
    },
    async listPaths(prefix: string) {
      return Array.from(files.keys()).filter(p => p.startsWith(prefix));
    },
  };
  return { store, files };
}

function createLegacyStorage(initial: Record<string, string>): LegacyVectorStorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: key => { map.delete(key); },
    get length() { return map.size; },
    key: index => Array.from(map.keys())[index] ?? null,
  };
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

const RICH_HEADERS = ['row_id', '时间跨度', '地点', '概要', '编码索引', '纪要', '重要对话'] as const;

function createRichCatalog(rows: readonly (readonly string[])[]): TableCatalog {
  const sheet = createEmptySheet({
    uid: 'sheet_summary_uid',
    name: '纪要表',
    headers: [...RICH_HEADERS],
    orderNo: 0,
  });
  sheet.content = [
    [...RICH_HEADERS],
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

function baseVectorConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    embeddingEndpoint: 'https://api.example.com/v1',
    embeddingApiKey: 'sk-key',
    embeddingModel: 'embed-v1',
    topK: 5,
    minScore: 0.1,
    vectorWeight: 0.8,
    lexicalWeight: 0.2,
    summaryIndexKeywordMinRows: 1,
    ...overrides,
  };
}

// Minimal fake IndexedDB matching the structural surface used by the store.
class FakeIdbRequest<T> implements VectorIdbRequestLike<T> {
  result!: T;
  error: unknown = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onupgradeneeded: (() => void) | null = null;
  succeed(value: T): FakeIdbRequest<T> {
    this.result = value;
    queueMicrotask(() => this.onsuccess?.());
    return this;
  }
}

class FakeObjectStore {
  constructor(private readonly map: Map<string, unknown>) {}
  put(value: unknown): VectorIdbRequestLike<unknown> {
    const record = value as { path: string; data: unknown };
    this.map.set(record.path, JSON.parse(JSON.stringify(record)) as unknown);
    return new FakeIdbRequest<unknown>().succeed(record.path);
  }
  get(key: string): VectorIdbRequestLike<unknown> {
    return new FakeIdbRequest<unknown>().succeed(this.map.get(key));
  }
  delete(key: string): VectorIdbRequestLike<unknown> {
    this.map.delete(key);
    return new FakeIdbRequest<unknown>().succeed(undefined);
  }
  getAllKeys(): VectorIdbRequestLike<readonly string[]> {
    return new FakeIdbRequest<readonly string[]>().succeed(Array.from(this.map.keys()));
  }
}

function createFakeIndexedDb(): { factory: VectorIndexedDbFactoryLike; backing: Map<string, unknown> } {
  const backing = new Map<string, unknown>();
  const objectStore = new FakeObjectStore(backing);
  const database: VectorIdbDatabaseLike = {
    transaction: () => ({ objectStore: () => objectStore }),
    createObjectStore: () => objectStore,
  };
  const factory: VectorIndexedDbFactoryLike = {
    open: () => {
      const request = new FakeIdbRequest<VectorIdbDatabaseLike>();
      request.result = database;
      queueMicrotask(() => {
        request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  };
  return { factory, backing };
}

// ─── IndexedDB persistence + legacy migration ────────────────────────────────

describe('IndexedDB vector file store', () => {
  it('round-trips, lists, deletes, and migrates legacy localStorage keys exactly once', async () => {
    const { factory } = createFakeIndexedDb();
    const legacy = createLegacyStorage({
      'udb_vec_fs:udb_vectors/scopes/abc.json': JSON.stringify({ migrated: true }),
      'udb_vec_fs:udb_vectors/packs/def.json': JSON.stringify({ chunks: [] }),
      unrelated_key: 'keep-me',
    });

    const store = createIndexedDbVectorFileStore({ indexedDB: factory, legacyStorage: legacy });
    expect(store).toBeDefined();

    // First read triggers one-time migration.
    expect(await store!.readJson('udb_vectors/scopes/abc.json')).toEqual({ migrated: true });
    expect(legacy.map.has('udb_vec_fs:udb_vectors/scopes/abc.json')).toBe(false);
    expect(legacy.map.has('udb_vec_fs:udb_vectors/packs/def.json')).toBe(false);
    expect(legacy.map.get('unrelated_key')).toBe('keep-me');

    await store!.writeJson('udb_vectors/scopes/xyz.json', { v: 2 });
    expect(await store!.readJson('udb_vectors/scopes/xyz.json')).toEqual({ v: 2 });
    const listed = await store!.listPaths!('udb_vectors/scopes/');
    expect(listed).toContain('udb_vectors/scopes/abc.json');
    expect(listed).toContain('udb_vectors/scopes/xyz.json');
    expect(await store!.deleteFile('udb_vectors/scopes/xyz.json')).toBe(true);
    expect(await store!.readJson('udb_vectors/scopes/xyz.json')).toBeNull();
  });

  it('migrateLegacyLocalStorageVectorKeys moves values and removes legacy keys only on success', async () => {
    const files = new Map<string, unknown>();
    const target: IExternalVectorFileStore = {
      async writeJson(path, data) {
        files.set(path, data);
        return { ok: true, byteLength: 1 };
      },
      async readJson<T = unknown>(path: string) { return (files.get(path) as T | undefined) ?? null; },
      async deleteFile(path) { return files.delete(path); },
    };
    const legacy = createLegacyStorage({
      'udb_vec_fs:udb_vectors/packs/a.json': JSON.stringify({ chunks: [1] }),
      other: 'x',
    });
    const result = await migrateLegacyLocalStorageVectorKeys(target, { storage: legacy });
    expect(result.migratedCount).toBe(1);
    expect(result.removedCount).toBe(1);
    expect(result.failedCount).toBe(0);
    expect(legacy.map.has('udb_vec_fs:udb_vectors/packs/a.json')).toBe(false);
    expect(legacy.map.get('other')).toBe('x');
    expect(files.get('udb_vectors/packs/a.json')).toEqual({ chunks: [1] });
  });

  it('returns undefined without IndexedDB and the default factory falls back to memory', async () => {
    expect(createIndexedDbVectorFileStore({ indexedDB: null })).toBeUndefined();
    const fallback = createDefaultVectorFileStore({ indexedDB: null });
    await fallback.writeJson('p/story.json', { ok: 1 });
    expect(await fallback.readJson('p/story.json')).toEqual({ ok: 1 });
    expect(await fallback.listPaths?.('p/')).toEqual(['p/story.json']);
    const memory = createInMemoryVectorFileStore();
    await memory.writeJson('a.json', [1, 2]);
    expect(await memory.readJson('a.json')).toEqual([1, 2]);
  });
});

// ─── Temp cache vs persisted deletion ────────────────────────────────────────

describe('VectorIndexStore temp-cache vs delete separation', () => {
  const chunkA: VectorChunkRecord = {
    chunkId: 'sheet:r1',
    rowKey: 'r1',
    rowOrder: 0,
    text: '银色怀表',
    vector: new Float32Array([1, 0]),
    textHash: 'h1',
  };

  it('clearScopeMemoryCache leaves persisted files intact and reloadable', async () => {
    const { store, files } = createFilesBackedStore();
    const indexStore = new VectorIndexStore({ externalStore: store });
    await indexStore.upsertScopeState('chat::default', [chunkA], 'sheet');
    const persistedCount = files.size;
    expect(persistedCount).toBeGreaterThan(0);

    indexStore.clearScopeMemoryCache('chat::default');
    expect(indexStore.getScopeChunks('chat::default')).toHaveLength(0);
    expect(files.size).toBe(persistedCount);

    const reloaded = await indexStore.loadScopeFromExternalStore('chat::default');
    expect(reloaded.map(c => c.rowKey)).toEqual(['r1']);
  });

  it('deleteScope after restart (fresh instance) removes pointer/manifest/packs and preserves shared packs', async () => {
    const { store, files } = createFilesBackedStore();
    const writer = new VectorIndexStore({ externalStore: store });
    const mirrorA = await writer.upsertScopeState('chat-a::default', [chunkA], 'sheet');
    const mirrorB = await writer.upsertScopeState('chat-b::default', [{ ...chunkA }], 'sheet');
    // Identical content -> identical content-addressed pack path.
    expect(mirrorA.packRefs?.[0]?.path).toBe(mirrorB.packRefs?.[0]?.path);
    const sharedPackPath = mirrorA.packRefs![0]!.path;
    expect(files.has(sharedPackPath)).toBe(true);

    // Fresh instance simulates a restart: nothing loaded in memory.
    const deleter = new VectorIndexStore({ externalStore: store });
    await deleter.deleteScope('chat-a::default');
    expect(files.has(sharedPackPath)).toBe(true);
    const loadedB = await deleter.loadScopeFromExternalStore('chat-b::default');
    expect(loadedB).toHaveLength(1);

    await deleter.deleteScope('chat-b::default');
    expect(files.has(sharedPackPath)).toBe(false);
    expect(await deleter.loadScopeFromExternalStore('chat-b::default')).toHaveLength(0);
  });

  it('P2-20: deleteScope preserves a shared content-addressed manifest referenced by another scope', async () => {
    const { store, files } = createFilesBackedStore();
    const writer = new VectorIndexStore({ externalStore: store });
    const mirrorA = await writer.upsertScopeState('chat-a::default', [chunkA], 'sheet');
    const mirrorB = await writer.upsertScopeState('chat-b::default', [{ ...chunkA }], 'sheet');
    // Identical content -> identical content-addressed manifest path.
    expect(mirrorA.manifestPath).toBe(mirrorB.manifestPath);
    const sharedManifestPath = mirrorA.manifestPath!;
    expect(files.has(sharedManifestPath)).toBe(true);
    // A scope with different content owns a different manifest.
    const mirrorC = await writer.upsertScopeState('chat-c::default', [{ ...chunkA, chunkId: 'sheet:r2', rowKey: 'r2', text: '另一行', textHash: 'h2' }], 'sheet');
    expect(mirrorC.manifestPath).not.toBe(sharedManifestPath);
    expect(files.has(mirrorC.manifestPath!)).toBe(true);

    // Fresh instance simulates a restart: only registry + pointer scan can
    // tell that chat-b still references the shared manifest.
    const deleter = new VectorIndexStore({ externalStore: store });
    await deleter.deleteScope('chat-a::default');
    expect(files.has(sharedManifestPath)).toBe(true);

    // An unshared manifest is still deleted with its scope.
    await deleter.deleteScope('chat-c::default');
    expect(files.has(mirrorC.manifestPath!)).toBe(false);
    expect(files.has(sharedManifestPath)).toBe(true);

    // Once the last referencing scope is gone, the shared manifest goes too.
    await deleter.deleteScope('chat-b::default');
    expect(files.has(sharedManifestPath)).toBe(false);
  });

  it('inspectScope reports ready, then missing_pack after an external pack deletion', async () => {
    const { store, files } = createFilesBackedStore();
    const indexStore = new VectorIndexStore({ externalStore: store, clock: { now: () => 4242 } });
    const mirror = await indexStore.upsertScopeState('chat::default', [chunkA], 'sheet');
    const packPath = mirror.packRefs![0]!.path;

    const ready = await indexStore.inspectScope('chat::default');
    expect(ready.status).toBe('ready');
    expect(ready.chunkCount).toBe(1);
    expect(ready.updatedAt).toBe(4242);

    files.delete(packPath);
    const damaged = await indexStore.inspectScope('chat::default');
    expect(damaged.status).toBe('missing_pack');
    expect(damaged.missingPackHashes).toEqual([mirror.packRefs![0]!.packHash]);
    await expect(indexStore.loadScopeFromExternalStore('chat::default')).rejects.toThrow(/missing\/corrupt packs/);
  });

  it('does not rewrite unchanged packs or manifest on a no-change upsert', async () => {
    const { store, files } = createFilesBackedStore();
    let writeCount = 0;
    const countingStore: IExternalVectorFileStore = {
      writeJson: async (path, data) => {
        writeCount += 1;
        return store.writeJson(path, data);
      },
      readJson: (path) => store.readJson(path),
      deleteFile: (path) => store.deleteFile(path),
    };
    const indexStore = new VectorIndexStore({ externalStore: countingStore });
    await indexStore.upsertScopeState('chat::default', [chunkA], 'sheet');
    const afterFirst = writeCount;
    expect(afterFirst).toBeGreaterThan(0);
    await indexStore.upsertScopeState('chat::default', [{ ...chunkA }], 'sheet');
    expect(writeCount).toBe(afterFirst);
    expect(files.size).toBeGreaterThan(0);
  });
});

// ─── Compact export ──────────────────────────────────────────────────────────

describe('compact crossfire export', () => {
  it('exports 时间|地点|概要|编码索引 in original row order without chronicle prose', () => {
    const hits = [
      {
        rowKey: 'r-late', text: 'x', score: 0.9, vectorScore: 0.9, lexicalScore: 0.9,
        rowOrder: 5, timeSpan: '夜', location: '码头', summary: '码头约定', indexCode: 'E006',
      },
      {
        rowKey: 'r-early', text: 'x', score: 0.8, vectorScore: 0.8, lexicalScore: 0.8,
        rowOrder: 1, timeSpan: '晨', location: '森林', summary: '拾起怀表', indexCode: 'E002',
      },
    ];
    const markdown = formatCrossfireSummaryIndexMarkdown(hits, [
      {
        rowKey: 'r-fixed',
        text: '时间跨度: 午\n地点: 酒馆\n概要: 馆中休憩\n编码索引: E009\n纪要: 整整三百字的正文细节不该出现在这里面',
        rowOrder: 9,
      },
    ]);
    const lines = markdown.split('\n');
    expect(lines[0]).toBe('# 纪要索引');
    expect(lines[2]).toBe('| 时间 | 地点 | 概要 | 编码索引 |');
    const body = lines.slice(4);
    expect(body).toHaveLength(3);
    expect(body[0]).toContain('拾起怀表');
    expect(body[1]).toContain('码头约定');
    expect(body[2]).toContain('馆中休憩');
    expect(markdown).not.toContain('整整三百字的正文细节');
  });

  it('parses labeled chunk text for display columns and truncates unlabeled fallbacks', () => {
    const markdown = formatCrossfireSummaryIndexMarkdown([
      {
        rowKey: 'r1',
        text: '时间跨度: 黄昏\n地点: 灯塔\n概要: 灯塔信号\n编码索引: E003\n纪要: 长长正文内容',
        score: 0.9, vectorScore: 0.9, lexicalScore: 0.1, rowOrder: 0,
      },
      {
        rowKey: 'r2',
        text: '纯文本无标签内容',
        score: 0.8, vectorScore: 0.8, lexicalScore: 0.1, rowOrder: 1,
      },
    ]);
    expect(markdown).toContain('| 黄昏 | 灯塔 | 灯塔信号 | E003 |');
    expect(markdown).toContain('|  |  | 纯文本无标签内容 |  |');
    expect(markdown).not.toContain('长长正文内容');
  });

  it('empty input yields the baseline （无命中纪要） placeholder row', () => {
    const markdown = formatCrossfireSummaryIndexMarkdown([]);
    expect(markdown).toContain('（无命中纪要）');
    expect(getCrossfireSummaryIndexEntryComment('')).toBe('TavernDB-ACU-CustomExport-纪要索引');
    expect(getCrossfireSummaryIndexEntryComment('slotA')).toBe('ACU-[slotA]-TavernDB-ACU-CustomExport-纪要索引');
  });
});

// ─── Worldbook writer: isolation prefix, 0TK, enabled preservation ───────────

describe('writeCrossfireSummaryIndexToWorldbook isolation/0TK', () => {
  function createWriterHost(initialEntries: Array<Record<string, unknown>> = []) {
    const entries: Array<Record<string, unknown>> = [...initialEntries];
    const host = {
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
    return { host, entries };
  }

  const hit = {
    rowKey: 'r1', text: '码头约定', score: 0.9, vectorScore: 0.9, lexicalScore: 0.5,
    rowOrder: 0, summary: '码头约定', indexCode: 'E001',
  };

  it('creates an isolation-prefixed entry disabled under 0TK mode', async () => {
    const { host, entries } = createWriterHost();
    const service = new VectorDomainService({
      settings: createFakeSettings({ raw: baseVectorConfig() }),
      host: host as never,
    });
    const result = await service.writeCrossfireSummaryIndexToWorldbook({
      targetBook: 'Book',
      hits: [hit],
      totalRowCount: 10,
      isolationKey: 'slotA',
      zeroTkOccupyMode: true,
    });
    expect(result.ok).toBe(true);
    expect(entries[0]?.['comment']).toBe('ACU-[slotA]-TavernDB-ACU-CustomExport-纪要索引');
    expect(entries[0]?.['enabled']).toBe(false);
    expect(entries[0]?.['preventRecursion']).toBe(true);
    expect(String(entries[0]?.['content'])).toContain('|  |  | 码头约定 | E001 |');
  });

  it('derives 0TK from the worldbook section and preserves existing enabled state', async () => {
    const { host, entries } = createWriterHost([
      {
        uid: 7,
        comment: 'TavernDB-ACU-CustomExport-纪要索引',
        content: 'old',
        keys: [], secondaryKeys: [], constant: true, enabled: false,
        selective: false, order: 100, position: 'before_character_definition',
      },
    ]);
    const service = new VectorDomainService({
      settings: createFakeSettings({
        raw: baseVectorConfig(),
        sections: { worldbookConfig: { zeroTkOccupyMode: true } },
      }),
      host: host as never,
    });
    const result = await service.writeCrossfireSummaryIndexToWorldbook({
      targetBook: 'Book',
      hits: [hit],
      totalRowCount: 10,
    });
    expect(result.ok).toBe(true);
    expect(host.createWorldbookEntries).not.toHaveBeenCalled();
    expect(entries[0]?.['enabled']).toBe(false);
    expect(entries[0]?.['preventRecursion']).toBe(true);
  });

  it('adopts a legacy unprefixed entry into the isolated slot by renaming it', async () => {
    const { host, entries } = createWriterHost([
      {
        uid: 9,
        comment: 'TavernDB-ACU-CustomExport-纪要索引',
        content: 'leaked',
        keys: [], secondaryKeys: [], constant: true, enabled: true,
        selective: false, order: 100, position: 'before_character_definition',
      },
    ]);
    const service = new VectorDomainService({
      settings: createFakeSettings({ raw: baseVectorConfig() }),
      host: host as never,
    });
    await service.writeCrossfireSummaryIndexToWorldbook({
      targetBook: 'Book',
      hits: [hit],
      totalRowCount: 10,
      isolationKey: 'slotB',
    });
    expect(host.createWorldbookEntries).not.toHaveBeenCalled();
    expect(entries[0]?.['comment']).toBe('ACU-[slotB]-TavernDB-ACU-CustomExport-纪要索引');
  });

  it('keeps an existing entry on empty results, but writes the placeholder for a fresh book', async () => {
    const existingHost = createWriterHost([
      {
        uid: 3,
        comment: 'TavernDB-ACU-CustomExport-纪要索引',
        content: 'previous-good',
        keys: [], secondaryKeys: [], constant: true, enabled: true,
        selective: false, order: 100, position: 'before_character_definition',
      },
    ]);
    const serviceA = new VectorDomainService({
      settings: createFakeSettings({ raw: baseVectorConfig() }),
      host: existingHost.host as never,
    });
    const kept = await serviceA.writeCrossfireSummaryIndexToWorldbook({
      targetBook: 'Book', hits: [], totalRowCount: 10,
    });
    expect(kept.skippedReason).toBe('empty_content');
    expect(existingHost.host.createWorldbookEntries).not.toHaveBeenCalled();
    expect(existingHost.host.setWorldbookEntries).not.toHaveBeenCalled();

    const freshHost = createWriterHost();
    const serviceB = new VectorDomainService({
      settings: createFakeSettings({ raw: baseVectorConfig() }),
      host: freshHost.host as never,
    });
    const created = await serviceB.writeCrossfireSummaryIndexToWorldbook({
      targetBook: 'Book', hits: [], totalRowCount: 10,
    });
    expect(created.ok).toBe(true);
    expect(String(freshHost.entries[0]?.['content'])).toContain('（无命中纪要）');
  });
});

// ─── Keyword generation pipeline ─────────────────────────────────────────────

describe('keyword generation pipeline', () => {
  it('parses <keywords> and 关键词： fallbacks and builds the baseline query text', () => {
    expect(parseKeywordsFromAiReply('<thinking>想法</thinking><keywords>怀表， 灯塔、约定</keywords>'))
      .toEqual(['怀表', '灯塔', '约定']);
    expect(parseKeywordsFromAiReply('分析完毕。\n关键词：甲，乙，甲')).toEqual(['甲', '乙']);
    expect(parseKeywordsFromAiReply('没有任何关键词')).toEqual([]);
    expect(buildKeywordsQueryText('去森林', ['怀表', '灯塔'])).toBe('去森林\n关键词：怀表，灯塔');
    expect(buildKeywordsQueryText('去森林', [])).toBe('去森林');
  });

  it('resolves the configured preset by name, substitutes prompt variables, and retries attempts', async () => {
    const preset = makeApiPreset('preset-1', '我的关键词预设');
    const replies = ['没有标签的回复', '<thinking>分析</thinking><keywords>银色怀表，码头约定</keywords>'];
    const complete = vi.fn(async (_request: unknown) => ({
      content: replies.shift() ?? '',
      model: 'gpt-test',
      protocol: 'openai' as const,
      durationMs: 1,
    }));
    const aiGateway = {
      complete,
      testConnection: vi.fn(async () => ({ ok: true, latencyMs: 1, model: 'm' })),
      fetchOpencodeGoUsage: vi.fn(async () => null),
      getCallLogs: () => [],
      clearCallLogs: () => {},
      dispose: () => {},
    } as unknown as IAiGateway;

    const service = new VectorDomainService({
      settings: createFakeSettings({
        raw: baseVectorConfig({
          keywordGenerationEnabled: true,
          keywordApiPreset: '我的关键词预设',
          keywordContextPairCount: 2,
          keywordGenerationMaxAttempts: 3,
          keywordPromptGroup: [
            { role: 'system', content: '你是关键词助手', deletable: false },
            { role: 'user', content: '上下文：\n$RECENT_CONTEXT\n输入：\n$USER_INPUT', deletable: true },
          ],
        }),
        apiPresets: [preset],
      }),
      aiGateway,
    });

    const keywords = await service.generateKeywords({
      userInput: '去码头赴约',
      recentContext: '用户: 在森林\nAI: 拾到怀表',
    });
    expect(keywords).toEqual(['银色怀表', '码头约定']);
    expect(complete).toHaveBeenCalledTimes(2);
    const firstRequest = complete.mock.calls[0]?.[0] as unknown as {
      namespace?: string;
      presetOverride?: ApiPresetConfig;
      messages: readonly { content: string }[];
    };
    expect(firstRequest.namespace).toBe('summary-vector-keywords');
    expect(firstRequest.presetOverride?.id).toBe('preset-1');
    const rendered = firstRequest.messages.map(m => m.content).join('\n');
    expect(rendered).toContain('上下文：\n用户: 在森林\nAI: 拾到怀表');
    expect(rendered).toContain('输入：\n去码头赴约');
    expect(rendered).not.toContain('$RECENT_CONTEXT');
  });

  it('disabled keyword generation never calls the AI gateway', async () => {
    const complete = vi.fn(async () => ({ content: '<keywords>x</keywords>', model: 'm', protocol: 'openai' as const, durationMs: 1 }));
    const aiGateway = {
      complete,
      testConnection: vi.fn(async () => ({ ok: true, latencyMs: 1, model: 'm' })),
      fetchOpencodeGoUsage: vi.fn(async () => null),
      getCallLogs: () => [],
      clearCallLogs: () => {},
      dispose: () => {},
    } as unknown as IAiGateway;
    const service = new VectorDomainService({
      settings: createFakeSettings({ raw: baseVectorConfig({ keywordGenerationEnabled: false }) }),
      aiGateway,
    });
    expect(await service.generateKeywords({ userInput: '你好' })).toEqual([]);
    expect(complete).not.toHaveBeenCalled();
  });

  it('search embeds userInput + keywords when enabled, and plain input without a gateway', async () => {
    const capturedInputs: string[][] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { input: string[] };
      capturedInputs.push(parsed.input);
      return jsonResponse({
        data: parsed.input.map((text, index) => ({ index, embedding: vectorForText(text) })),
      });
    });
    const httpClient = new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch });
    const complete = vi.fn(async () => ({
      content: '<keywords>银色怀表</keywords>',
      model: 'm', protocol: 'openai' as const, durationMs: 1,
    }));
    const aiGateway = {
      complete,
      testConnection: vi.fn(async () => ({ ok: true, latencyMs: 1, model: 'm' })),
      fetchOpencodeGoUsage: vi.fn(async () => null),
      getCallLogs: () => [],
      clearCallLogs: () => {},
      dispose: () => {},
    } as unknown as IAiGateway;
    const catalog = createRichCatalog([
      ['r1', '晨', '森林', '拾起怀表', 'E001', '主角拾起银色怀表', ''],
    ]);

    const withGateway = new VectorDomainService({
      settings: createFakeSettings({
        raw: baseVectorConfig({ keywordGenerationEnabled: true, keywordGenerationMaxAttempts: 1 }),
        apiPresets: [makeApiPreset('p1', '预设一')],
      }),
      httpClient,
      aiGateway,
    });
    await withGateway.syncChronicleIndex({ chatId: 'chat-kw', isolationKey: '', catalog });
    capturedInputs.length = 0;
    const searched = await withGateway.search({
      chatId: 'chat-kw', isolationKey: '', query: '去赴约', recentContext: '用户: 出发',
    });
    expect(searched.ok).toBe(true);
    expect(searched.hits[0]?.rowKey).toBe('r1');
    expect(capturedInputs.at(-1)?.[0]).toContain('去赴约\n关键词：银色怀表');

    const withoutGateway = new VectorDomainService({
      settings: createFakeSettings({
        raw: baseVectorConfig({ keywordGenerationEnabled: true, keywordGenerationMaxAttempts: 1 }),
      }),
      httpClient,
      indexStore: new VectorIndexStore({ externalStore: createFilesBackedStore().store }),
    });
    await withoutGateway.syncChronicleIndex({ chatId: 'chat-kw2', isolationKey: '', catalog });
    capturedInputs.length = 0;
    const plain = await withoutGateway.search({ chatId: 'chat-kw2', isolationKey: '', query: '去赴约' });
    expect(plain.ok).toBe(true);
    expect(capturedInputs.at(-1)?.[0]).toBe('去赴约');
  });
});

// ─── Min-rows gate, TopK budget, dedupe, forceRebuild ────────────────────────

describe('search gates and budgets', () => {
  function createEmbeddingFetch() {
    const inputs: string[][] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { input: string[] };
      inputs.push(parsed.input);
      return jsonResponse({
        data: parsed.input.map((text, index) => ({ index, embedding: vectorForText(text) })),
      });
    });
    return { fetchMock, inputs };
  }

  it('below min-rows returns below_min_rows without any embedding spend', async () => {
    const { fetchMock, inputs } = createEmbeddingFetch();
    const service = new VectorDomainService({
      settings: createFakeSettings({
        raw: baseVectorConfig({ summaryIndexKeywordMinRows: 5 }),
      }),
      httpClient: new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch }),
    });
    const catalog = createRichCatalog([
      ['r1', '晨', '森林', '拾起怀表', 'E001', '主角拾起银色怀表', ''],
      ['r2', '午', '酒馆', '馆中休憩', 'E002', '众人在老酒馆歇脚', ''],
    ]);
    await service.syncChronicleIndex({ chatId: 'chat-min', isolationKey: '', catalog });
    const callsAfterSync = inputs.length;
    const result = await service.search({ chatId: 'chat-min', isolationKey: '', query: '银色怀表' });
    expect(result.ok).toBe(true);
    expect(result.hits).toEqual([]);
    expect((result as { skippedReason?: string }).skippedReason).toBe('below_min_rows');
    expect(inputs.length).toBe(callsAfterSync);
  });

  it('excludeRowKeys keeps fixed rows out of ranking so they cannot consume TopK', async () => {
    const { fetchMock } = createEmbeddingFetch();
    const service = new VectorDomainService({
      settings: createFakeSettings({
        raw: baseVectorConfig({ topK: 1, minScore: 0 }),
      }),
      httpClient: new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch }),
    });
    const catalog = createRichCatalog([
      ['r1', '晨', '森林', '拾起怀表', 'E001', '主角拾起银色怀表', ''],
      ['r2', '午', '码头', '灯塔信号', 'E002', '海边灯塔亮起信号灯', ''],
    ]);
    await service.syncChronicleIndex({ chatId: 'chat-topk', isolationKey: '', catalog });
    // Dense best for 怀表 query is r1; excluding it (recent fixed) leaves r2
    // to fill the single TopK slot instead of the slot vanishing/shrinking.
    const result = await service.search({
      chatId: 'chat-topk', isolationKey: '', query: '银色怀表', excludeRowKeys: ['r1'],
    });
    expect(result.ok).toBe(true);
    expect(result.hits).toHaveLength(1);
    expect(result.hits.some(h => h.rowKey === 'r1')).toBe(false);
  });

  it('8s dedupe returns cached hits without a second embedding call; bypass re-embeds', async () => {
    const { fetchMock, inputs } = createEmbeddingFetch();
    let now = 10_000;
    const service = new VectorDomainService({
      settings: createFakeSettings({ raw: baseVectorConfig() }),
      httpClient: new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch }),
      clock: { now: () => now },
    });
    const catalog = createRichCatalog([
      ['r1', '晨', '森林', '拾起怀表', 'E001', '主角拾起银色怀表', ''],
    ]);
    await service.syncChronicleIndex({ chatId: 'chat-dedupe', isolationKey: '', catalog });
    const afterSync = inputs.length;
    const first = await service.search({ chatId: 'chat-dedupe', isolationKey: '', query: '银色怀表' });
    expect(first.hits[0]?.rowKey).toBe('r1');
    expect(inputs.length).toBe(afterSync + 1);

    now += 1000;
    const second = await service.search({ chatId: 'chat-dedupe', isolationKey: '', query: '银色怀表' });
    expect(second.hits.map(h => h.rowKey)).toEqual(first.hits.map(h => h.rowKey));
    expect(inputs.length).toBe(afterSync + 1);

    const bypassed = await service.search({
      chatId: 'chat-dedupe', isolationKey: '', query: '银色怀表', bypassDedupe: true,
    });
    expect(bypassed.ok).toBe(true);
    expect(inputs.length).toBe(afterSync + 2);
  });

  it('forceRebuild reuses unchanged vectors instead of re-embedding every row', async () => {
    const { fetchMock, inputs } = createEmbeddingFetch();
    const service = new VectorDomainService({
      settings: createFakeSettings({ raw: baseVectorConfig() }),
      httpClient: new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch }),
    });
    const catalog = createRichCatalog([
      ['r1', '晨', '森林', '拾起怀表', 'E001', '主角拾起银色怀表', ''],
      ['r2', '午', '码头', '灯塔信号', 'E002', '海边灯塔亮起信号灯', ''],
    ]);
    const first = await service.syncChronicleIndex({ chatId: 'chat-force', isolationKey: '', catalog });
    expect(first.indexedRows).toBe(2);
    const afterFirst = inputs.length;
    const rebuilt = await service.syncChronicleIndex({
      chatId: 'chat-force', isolationKey: '', catalog, forceRebuild: true,
    });
    expect(rebuilt.ok).toBe(true);
    expect(rebuilt.indexedRows).toBe(0);
    expect(rebuilt.skippedRows).toBe(2);
    expect(inputs.length).toBe(afterFirst);
  });
});

// ─── Archive sentence chunking + batch budgets ───────────────────────────────

describe('archive chunking and batch budgets', () => {
  it('chunkTextBySentenceCount groups sentences per baseline', () => {
    expect(chunkTextBySentenceCount('一。二！三？四；五', 2)).toEqual(['一。二！', '三？四；', '五']);
    expect(chunkTextBySentenceCount('', 2)).toEqual([]);
  });

  it('sentence chunking creates multiple chunks per row and maxRows budget splits requests', async () => {
    const batchSizes: number[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { input: string[] };
      batchSizes.push(parsed.input.length);
      return jsonResponse({
        data: parsed.input.map((text, index) => ({ index, embedding: vectorForText(text) })),
      });
    });
    const service = new VectorDomainService({
      settings: createFakeSettings({
        raw: baseVectorConfig({
          summaryIndexChunkChronicleBySentence: true,
          summaryChunkSentenceCount: 2,
          summaryIndexArchiveMaxConcurrency: 1,
          summaryIndexArchiveEmbeddingConcurrency: 1,
        }),
      }),
      httpClient: new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch }),
    });
    const catalog = createRichCatalog([
      ['r1', '晨', '森林', '摘要一', 'E001', '第一句。第二句。第三句。第四句。', ''],
    ]);
    const sync = await service.syncChronicleIndex({ chatId: 'chat-chunk', isolationKey: '', catalog });
    expect(sync.ok).toBe(true);
    const chunks = service.getScopeChunks('chat-chunk', '');
    // 概要 + 纪要正文 sentences grouped by 2 -> 3 chunks for the single row.
    expect(chunks.length).toBe(3);
    expect(new Set(chunks.map(c => c.rowKey))).toEqual(new Set(['r1']));
    expect(batchSizes).toEqual([1, 1, 1]);

    const searched = await service.search({ chatId: 'chat-chunk', isolationKey: '', query: '第三句' });
    expect(searched.hits.filter(h => h.rowKey === 'r1')).toHaveLength(1);
  });

  it('character budget splits embedding requests even when row budget allows more', async () => {
    const batchSizes: number[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { input: string[] };
      batchSizes.push(parsed.input.length);
      return jsonResponse({
        data: parsed.input.map((text, index) => ({ index, embedding: vectorForText(text) })),
      });
    });
    const service = new VectorDomainService({
      settings: createFakeSettings({
        raw: baseVectorConfig({
          summaryIndexArchiveMaxConcurrency: 30,
          summaryIndexArchiveMaxInputChars: 4,
          summaryIndexArchiveEmbeddingConcurrency: 1,
        }),
      }),
      httpClient: new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch }),
    });
    const catalog = createRichCatalog([
      ['r1', '晨', '森林', '拾起银色怀表', 'E001', '主角拾起银色怀表并立下约定', ''],
      ['r2', '午', '码头', '灯塔信号', 'E002', '海边灯塔亮起信号灯照亮航道', ''],
    ]);
    await service.syncChronicleIndex({ chatId: 'chat-chars', isolationKey: '', catalog });
    // Each labeled row text exceeds 4 chars, so each request holds one row.
    expect(batchSizes).toEqual([1, 1]);
  });
});

// ─── Long-query truncation retry ─────────────────────────────────────────────

describe('long query truncation retry', () => {
  it('embedding failure on a >300 char query retries truncated once and succeeds', async () => {
    const seenInputLengths: number[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { input: string[] };
      const first = parsed.input[0] ?? '';
      seenInputLengths.push(first.length);
      if (first.length > 300) {
        return new Response('input too long', { status: 400, statusText: 'Bad Request' });
      }
      return jsonResponse({
        data: parsed.input.map((text, index) => ({ index, embedding: vectorForText(text) })),
      });
    });
    const service = new VectorDomainService({
      settings: createFakeSettings({ raw: baseVectorConfig() }),
      httpClient: new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch }),
    });
    const catalog = createRichCatalog([
      ['r1', '晨', '灯塔', '灯塔信号', 'E001', '海边灯塔亮起信号灯', ''],
    ]);
    await service.syncChronicleIndex({ chatId: 'chat-long', isolationKey: '', catalog });
    seenInputLengths.length = 0;

    const longQuery = `去灯塔看看${'细节描写'.repeat(80)}`;
    expect(longQuery.length).toBeGreaterThan(300);
    const result = await service.search({ chatId: 'chat-long', isolationKey: '', query: longQuery });
    expect(result.ok).toBe(true);
    expect(seenInputLengths.length).toBeGreaterThanOrEqual(2);
    expect(seenInputLengths[seenInputLengths.length - 1]).toBeLessThanOrEqual(300);
    expect(result.hits[0]?.rowKey).toBe('r1');
  });

  it('rerank failure on a long query retries with the truncated query', async () => {
    const rerankQueryLengths: number[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/embeddings')) {
        const parsed = JSON.parse(String(init?.body)) as { input: string[] };
        return jsonResponse({
          data: parsed.input.map((text, index) => ({ index, embedding: vectorForText(text) })),
        });
      }
      const parsed = JSON.parse(String(init?.body)) as { query: string; documents: string[] };
      rerankQueryLengths.push(parsed.query.length);
      if (parsed.query.length > 300) {
        return new Response('query too long', { status: 400, statusText: 'Bad Request' });
      }
      return jsonResponse({
        results: parsed.documents.map((doc, index) => ({
          index,
          relevance_score: doc.includes('信号灯') ? 0.97 : 0.15,
        })),
      });
    });
    const service = new VectorDomainService({
      settings: createFakeSettings({
        raw: baseVectorConfig({
          topK: 1,
          rerankEnabled: true,
          rerankEndpoint: 'https://api.example.com/v1',
          rerankModel: 'rerank-v1',
        }),
      }),
      httpClient: new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch }),
    });
    const catalog = createRichCatalog([
      ['r1', '晨', '森林', '拾起怀表', 'E001', '主角拾起银色怀表', ''],
      ['r2', '夜', '灯塔', '灯塔信号', 'E002', '海边灯塔亮起信号灯', ''],
      ['r3', '夜', '灯塔', '旧码头', 'E003', '灯塔旁的旧码头', ''],
    ]);
    await service.syncChronicleIndex({ chatId: 'chat-rlong', isolationKey: '', catalog });
    const longQuery = `查灯塔${'背景信息'.repeat(80)}`;
    const result = await service.search({ chatId: 'chat-rlong', isolationKey: '', query: longQuery });
    expect(result.ok).toBe(true);
    expect(result.hits[0]?.rerankScore).toBeCloseTo(0.97, 6);
    expect(rerankQueryLengths[rerankQueryLengths.length - 1]).toBeLessThanOrEqual(300);
  });
});

// ─── BM25 sparse inclusion + config normalization ────────────────────────────

describe('BM25 and config normalization', () => {
  it('BM25-only matches survive the dense minScore gate through fusion', () => {
    const chunks: VectorChunkRecord[] = [
      {
        chunkId: 's:r1', rowKey: 'r1', rowOrder: 0,
        text: '主角在森林拾起银色怀表', textHash: 'h1',
        vector: new Float32Array([0, 1]),
      },
      {
        chunkId: 's:r2', rowKey: 'r2', rowOrder: 1,
        text: '完全无关的航海记录', textHash: 'h2',
        vector: new Float32Array([0, 1]),
      },
    ];
    const hits = rankHybridHits({
      query: '银色怀表',
      queryVector: new Float32Array([1, 0]),
      chunks,
      topK: 5,
      minScore: 0.9,
      vectorWeight: 0.7,
      lexicalWeight: 0.3,
    });
    expect(hits.map(h => h.rowKey)).toEqual(['r1']);
  });

  it('normalize clamps candidateLimit >= topK, minRows >= 1, and fills keyword/archive defaults', () => {
    const normalized = normalizeVectorMemoryConfig({
      topK: 300,
      recallCandidateLimit: 10,
      summaryIndexKeywordMinRows: 0,
      summaryIndexArchiveMaxInputChars: 999999999,
    });
    expect(normalized.recallCandidateLimit).toBe(300);
    expect(normalized.summaryIndexKeywordMinRows).toBe(1);
    expect(normalized.summaryIndexArchiveMaxInputChars).toBeLessThanOrEqual(1000000);
    expect(normalized.keywordGenerationEnabled).toBe(false);
    expect(normalized.keywordGenerationMaxAttempts).toBe(3);
    expect(normalized.keywordContextPairCount).toBe(1);
    expect(normalized.keywordPromptGroup.length).toBeGreaterThan(0);
    expect(normalized.bm25CandidateLimit).toBe(1000);
    expect(normalized.rrfK).toBe(60);
    expect(normalized.summaryChunkSentenceCount).toBe(2);
    expect(normalized.summaryIndexArchiveMaxConcurrency).toBe(30);
    expect(normalized.rerankInstruction).toContain('相关性');
    expect(validateVectorMemoryConfig(normalized)).not.toContain('recallCandidateLimit 不能小于 topK');

    const errors = validateVectorMemoryConfig(normalizeVectorMemoryConfig({
      enabled: true,
      rerankEndpoint: 'https://rerank.example.com/v1',
    }));
    expect(errors).toContain('缺少 embeddingEndpoint');
    expect(errors).toContain('rerankEndpoint 和 rerankModel 必须同时填写或同时留空');
  });

  it('non-default vectorNamespace partitions the scope while default keeps the legacy shape', () => {
    expect(normalizeVectorScope('chat-1', 'slotA')).toBe('chat-1::slotA');
    expect(normalizeVectorScope('chat-1', 'slotA', 'default')).toBe('chat-1::slotA');
    expect(normalizeVectorScope('chat-1', 'slotA', 'chat')).toBe('chat-1::slotA');
    expect(normalizeVectorScope('chat-1', 'slotA', 'archive')).toBe('archive::chat-1::slotA');
  });
});

// ─── Sheet selection and row counting ────────────────────────────────────────

describe('chronicle sheet selection', () => {
  it('prefers a coded custom sheet over a name-only outline sheet and counts only valid rows', () => {
    const outlineSheet = createEmptySheet({
      uid: 'sheet_outline',
      name: '大纲表',
      headers: ['row_id', '叙述'],
      orderNo: 0,
    });
    outlineSheet.content = [
      ['row_id', '叙述'],
      ['o1', '大纲内容不该被索引'],
    ];
    const customSheet = createEmptySheet({
      uid: 'sheet_custom',
      name: '编年记录',
      headers: ['row_id', '编码索引', '概要', '纪要'],
      orderNo: 1,
    });
    customSheet.content = [
      ['row_id', '编码索引', '概要', '纪要'],
      ['r1', 'E001', '拾起怀表', '主角拾起银色怀表'],
      ['r2', '', '', ''],
      ['r3', 'E003', '灯塔信号', '海边灯塔亮起信号灯'],
    ];
    const catalog: TableCatalog = {
      mate: {
        type: 'chatSheets',
        version: 1,
        updateConfigUiSentinel: -1,
        globalInjectionConfig: {
          readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
          wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 99 },
        },
      },
      sheet_outline: outlineSheet,
      sheet_custom: customSheet,
    };

    const extracted = extractChronicleRows(catalog);
    expect(extracted.sourceTableKey).toBe('sheet_custom');
    expect(extracted.rows.map(r => r.rowKey)).toEqual(['r1', 'r3']);
    expect(extracted.rows[0]?.summary).toBe('拾起怀表');
    expect(extracted.rows[0]?.indexCode).toBe('E001');
    expect(countChronicleRows(catalog)).toBe(2);
  });
});

// ─── Type-level sanity for extended config flowing into HTTP client ──────────

describe('extended config plumbing', () => {
  it('VectorMemoryConfig-typed client accepts the extended config shape', async () => {
    const config: VectorMemoryConfig = normalizeVectorMemoryConfig(baseVectorConfig());
    expect(config.topK).toBe(5);
    const client = new VectorHttpClient({
      fetchFn: (async () => jsonResponse({ data: [{ index: 0, embedding: [1, 0] }] })) as unknown as typeof fetch,
    });
    const vectors = await client.embedTexts(['x'], config);
    expect(vectors[0]?.length).toBe(2);
  });
});

// ─── Wave 6-F: ST remote files + dual-tier + legacy IDB migration + namespace ─

function decodeBase64Utf8(base64: string): string {
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

interface RecordedStCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

function createFakeStServer(): {
  files: Map<string, unknown>;
  calls: RecordedStCall[];
  fetchFn: StFilesFetchFn;
} {
  const files = new Map<string, unknown>();
  const calls: RecordedStCall[] = [];
  const fetchFn: StFilesFetchFn = async (input, init) => {
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined;
    calls.push({ url: input, method, headers, body });
    const url = new URL(input, 'http://localhost');
    if (method === 'POST' && url.pathname === '/api/files/upload') {
      const payload = body as { name: string; data: string };
      files.set(payload.name, JSON.parse(decodeBase64Utf8(payload.data)) as unknown);
      return new Response('{}', { status: 200 });
    }
    if (method === 'GET' && url.pathname.startsWith('/user/files/')) {
      const key = decodeURIComponent(url.pathname.slice('/user/files/'.length));
      if (!files.has(key)) return new Response('not found', { status: 404 });
      return new Response(JSON.stringify(files.get(key)), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (method === 'POST' && url.pathname === '/api/files/delete') {
      const payload = body as { path: string };
      const key = payload.path.replace(/^\//, '').replace(/^user\/files\//, '').replace(/^files\//, '');
      return files.delete(key) ? new Response('{}', { status: 200 }) : new Response('not found', { status: 404 });
    }
    return new Response('unhandled', { status: 500 });
  };
  return { files, calls, fetchFn };
}

function legacyChunkRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: 'idx-new::sheet:r1::ck1',
    chatKey: 'chat-1',
    isolationKey: 'default',
    sourceTableKey: 'sheet_custom',
    indexId: 'idx-new',
    checkpointId: 'cp1',
    writeGeneration: 'gen1',
    chunkKey: 'ck1',
    chunkId: 'sheet:r1',
    rowKey: 'r1',
    embeddingModel: 'embed-v1',
    dimension: 2,
    checksum: '',
    byteSize: 10,
    createdAt: 100,
    updatedAt: 200,
    lastAccessAt: 210,
    chunk: {
      chunkId: 'sheet:r1',
      rowKey: 'r1',
      rowOrder: 0,
      text: '银色怀表',
      vector: [1, 0],
      sequence: 0,
      textHash: 'h1',
    },
    ...overrides,
  };
}

describe('ST files vector external store', () => {
  it('uploads base64 JSON via /api/files/upload with host CSRF headers and downloads from /user/files', async () => {
    const server = createFakeStServer();
    const store = new StFilesVectorExternalStore({
      fetchFn: server.fetchFn,
      host: { getRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf-1' }) },
      now: () => 1234,
    });

    const data = { version: 1, chunks: [{ text: '中文纪要 🕰️' }] };
    const written = await store.writeJson('udb_vectors/packs/abc.json', data);
    expect(written.ok).toBe(true);
    expect(written.byteLength).toBeGreaterThan(0);

    const uploadCall = server.calls.find(call => call.url === '/api/files/upload');
    expect(uploadCall?.method).toBe('POST');
    expect(uploadCall?.headers['X-CSRF-Token']).toBe('csrf-1');
    expect(uploadCall?.headers['Content-Type']).toBe('application/json');
    const uploadBody = uploadCall?.body as { name: string; data: string };
    expect(uploadBody.name).toBe('udb_vectors/packs/abc.json');
    expect(JSON.parse(decodeBase64Utf8(uploadBody.data)) as unknown).toEqual(data);

    const readBack = await store.readJson('udb_vectors/packs/abc.json');
    expect(readBack).toEqual(data);
    const getCall = server.calls.find(call => call.method === 'GET');
    expect(getCall?.url).toBe('/user/files/udb_vectors/packs/abc.json?t=1234');
  });

  it('factory mirrors the class; getRequestHeaders callback works and defaults are sane', async () => {
    const server = createFakeStServer();
    const store = createStFilesVectorExternalStore({
      fetchFn: server.fetchFn,
      getRequestHeaders: () => ({ Authorization: 'Bearer x' }),
    });
    expect(store).toBeInstanceOf(StFilesVectorExternalStore);
    await store.writeJson('a/b.json', { ok: 1 });
    const uploadCall = server.calls[0];
    expect(uploadCall?.headers['Authorization']).toBe('Bearer x');

    const noHost = new StFilesVectorExternalStore({ fetchFn: server.fetchFn });
    await noHost.writeJson('a/c.json', { ok: 2 });
    const secondUpload = server.calls.filter(call => call.url === '/api/files/upload')[1];
    expect(secondUpload?.headers['Content-Type']).toBe('application/json');
    expect(secondUpload?.headers['X-CSRF-Token']).toBeUndefined();
  });

  it('reports upload/read failures without throwing (500, 404, malformed JSON)', async () => {
    const failing = new StFilesVectorExternalStore({
      fetchFn: async () => new Response('boom', { status: 500 }),
    });
    const written = await failing.writeJson('x/y.json', { a: 1 });
    expect(written.ok).toBe(false);
    expect(written.error).toContain('500');
    expect(await failing.readJson('x/y.json')).toBeNull();

    const malformed = new StFilesVectorExternalStore({
      fetchFn: async () => new Response('not json', { status: 200 }),
    });
    expect(await malformed.readJson('x/y.json')).toBeNull();

    const offline = new StFilesVectorExternalStore({
      fetchFn: async () => { throw new TypeError('network down'); },
    });
    expect((await offline.writeJson('x/y.json', { a: 1 })).ok).toBe(false);
    expect(await offline.readJson('x/y.json')).toBeNull();
    expect(await offline.deleteFile('x/y.json')).toBe(false);
  });

  it('deletes via /api/files/delete candidate bodies and only trusts probe-confirmed 404 absence', async () => {
    const server = createFakeStServer();
    const store = new StFilesVectorExternalStore({
      fetchFn: server.fetchFn,
      host: { getRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf-1' }) },
    });
    await store.writeJson('udb_vectors/packs/del.json', { v: 1 });
    expect(await store.deleteFile('udb_vectors/packs/del.json')).toBe(true);
    expect(server.files.has('udb_vectors/packs/del.json')).toBe(false);
    const deleteCalls = server.calls.filter(call => call.url === '/api/files/delete');
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]?.headers['X-CSRF-Token']).toBe('csrf-1');
    expect(deleteCalls[0]?.body).toEqual({ path: 'user/files/udb_vectors/packs/del.json' });

    // All delete candidates 404 + probe says the file is still there => must not claim success.
    const stillThere = new StFilesVectorExternalStore({
      fetchFn: async (_input, init) => {
        if ((init?.method ?? 'GET') === 'POST') return new Response('nope', { status: 404 });
        return new Response('{}', { status: 200 });
      },
    });
    expect(await stillThere.deleteFile('udb_vectors/packs/ghost.json')).toBe(false);

    // All delete candidates 404 + probe confirms absence => success.
    const gone = new StFilesVectorExternalStore({
      fetchFn: async () => new Response('nope', { status: 404 }),
    });
    expect(await gone.deleteFile('udb_vectors/packs/ghost.json')).toBe(true);
  });

  it('refuses unsafe paths without issuing requests', async () => {
    let fetchCount = 0;
    const store = new StFilesVectorExternalStore({
      fetchFn: async () => { fetchCount += 1; return new Response('{}', { status: 200 }); },
    });
    expect((await store.writeJson('../secret.json', { a: 1 })).ok).toBe(false);
    expect(await store.readJson('a/../b.json')).toBeNull();
    expect(await store.deleteFile('a\\b.json')).toBe(false);
    expect(fetchCount).toBe(0);
  });
});

describe('dual-tier vector storage (ST remote + local hot cache)', () => {
  const chunk: VectorChunkRecord = {
    chunkId: 'sheet:r1',
    rowKey: 'r1',
    rowOrder: 0,
    text: '银色怀表',
    vector: new Float32Array([1, 0]),
    textHash: 'h1',
  };

  it('VectorIndexStore persists to both ST remote files and the hot cache, then loads offline from hot', async () => {
    const server = createFakeStServer();
    const remote = new StFilesVectorExternalStore({ fetchFn: server.fetchFn, host: { getRequestHeaders: () => ({}) } });
    const hot = createInMemoryVectorFileStore();
    const writer = new VectorIndexStore({ externalStore: remote, hotCacheStore: hot });
    expect(writer.hasRemoteTier()).toBe(true);
    expect(writer.hasHotCacheTier()).toBe(true);

    await writer.upsertScopeState('chat-1::default', [chunk], 'sheet_custom');
    expect(Array.from(server.files.keys()).some(path => path.startsWith('udb_vectors/packs/'))).toBe(true);
    expect(Array.from(server.files.keys()).some(path => path.startsWith('udb_vectors/scopes/'))).toBe(true);
    expect(await hot.listPaths?.('udb_vectors/scopes/')).toEqual(
      expect.arrayContaining([expect.stringMatching(/^udb_vectors\/scopes\/.+\.json$/)]),
    );

    // Remote goes offline: a fresh store must still hydrate from the hot tier.
    const offlineRemote = new StFilesVectorExternalStore({
      fetchFn: async () => { throw new TypeError('offline'); },
    });
    const reader = new VectorIndexStore({ externalStore: offlineRemote, hotCacheStore: hot });
    const loaded = await reader.loadScopeFromExternalStore('chat-1::default');
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.textHash).toBe('h1');
  });

  it('remote failure during upsert degrades to the local hot cache instead of throwing', async () => {
    const offlineRemote = new StFilesVectorExternalStore({
      fetchFn: async () => { throw new TypeError('offline'); },
    });
    const hot = createInMemoryVectorFileStore();
    const indexStore = new VectorIndexStore({ externalStore: offlineRemote, hotCacheStore: hot });
    const mirror = await indexStore.upsertScopeState('chat-1::default', [chunk], 'sheet_custom');
    expect(mirror.packRefs).toHaveLength(1);
    expect(indexStore.getScopeChunks('chat-1::default')).toHaveLength(1);

    const reloaded = await new VectorIndexStore({ externalStore: offlineRemote, hotCacheStore: hot })
      .loadScopeFromExternalStore('chat-1::default');
    expect(reloaded).toHaveLength(1);
  });

  it('back-fills the hot cache from the remote tier on a hot miss', async () => {
    const server = createFakeStServer();
    const remote = new StFilesVectorExternalStore({ fetchFn: server.fetchFn });
    const writer = new VectorIndexStore({ externalStore: remote, hotCacheStore: createInMemoryVectorFileStore() });
    await writer.upsertScopeState('chat-1::default', [chunk], 'sheet_custom');

    const coldHot = createInMemoryVectorFileStore();
    const reader = new VectorIndexStore({ externalStore: remote, hotCacheStore: coldHot });
    const callsBefore = server.calls.filter(call => call.method === 'GET').length;
    const loaded = await reader.loadScopeFromExternalStore('chat-1::default');
    expect(loaded).toHaveLength(1);
    expect(server.calls.filter(call => call.method === 'GET').length).toBeGreaterThan(callsBefore);
    expect(await coldHot.listPaths?.('udb_vectors/scopes/')).toHaveLength(1);
  });

  it('auto-pairs an ST remote tier with an injected IndexedDB hot cache', async () => {
    const server = createFakeStServer();
    const { factory, backing } = createFakeIndexedDb();
    const remote = new StFilesVectorExternalStore({ fetchFn: server.fetchFn });
    const writer = new VectorIndexStore({ externalStore: remote, hotCacheIndexedDB: factory });
    expect(writer.hasHotCacheTier()).toBe(true);
    await writer.upsertScopeState('chat-1::default', [chunk], 'sheet_custom');
    expect(backing.size).toBeGreaterThan(0);
    expect(server.files.size).toBeGreaterThan(0);

    const offlineRemote = new StFilesVectorExternalStore({
      fetchFn: async () => { throw new TypeError('offline'); },
    });
    const loaded = await new VectorIndexStore({ externalStore: offlineRemote, hotCacheIndexedDB: factory })
      .loadScopeFromExternalStore('chat-1::default');
    expect(loaded).toHaveLength(1);
  });

  it('createDualTierVectorFileStore tolerates either tier failing on write/read/delete', async () => {
    const hot = createInMemoryVectorFileStore();
    const remoteDown: IExternalVectorFileStore = {
      async writeJson() { return { ok: false, byteLength: 0, error: 'remote down' }; },
      async readJson() { return null; },
      async deleteFile() { return false; },
    };
    const dual = createDualTierVectorFileStore(remoteDown, hot);
    expect(dual).toBeInstanceOf(Object);
    const written = await dual.writeJson('p/a.json', { v: 1 });
    expect(written.ok).toBe(true);
    expect(await dual.readJson('p/a.json')).toEqual({ v: 1 });
    expect(await dual.listPaths('p/')).toEqual(['p/a.json']);
    expect(await dual.deleteFile('p/a.json')).toBe(true);
    expect(await dual.deleteFile('p/a.json')).toBe(false);

    const remoteFiles = new Map<string, unknown>();
    const remoteOk: IExternalVectorFileStore = {
      async writeJson(path, data) { remoteFiles.set(path, data); return { ok: true, byteLength: 3 }; },
      async readJson<T = unknown>(path: string) { return (remoteFiles.get(path) as T | undefined) ?? null; },
      async deleteFile(path) { return remoteFiles.delete(path); },
    };
    const hotDown: IExternalVectorFileStore = {
      async writeJson() { return { ok: false, byteLength: 0, error: 'hot down' }; },
      async readJson() { return null; },
      async deleteFile() { return false; },
    };
    const dualRemoteOnly = createDualTierVectorFileStore(remoteOk, hotDown);
    expect((await dualRemoteOnly.writeJson('p/b.json', { v: 2 })).ok).toBe(true);
    expect(await dualRemoteOnly.readJson('p/b.json')).toEqual({ v: 2 });
    expect(await dualRemoteOnly.deleteFile('p/b.json')).toBe(true);

    const bothDown = createDualTierVectorFileStore(remoteDown, hotDown);
    const failed = await bothDown.writeJson('p/c.json', { v: 3 });
    expect(failed.ok).toBe(false);
    expect(failed.error).toBeTruthy();
  });
});

describe('legacy TavernDB_ACU_VectorHotCache read-only migration', () => {
  it('converts only scope-matching records from the newest generation, sorted and deduped', () => {
    const records: unknown[] = [
      // Older generation: must be excluded in favour of idx-new.
      legacyChunkRecord({
        key: 'idx-old::sheet:r1::ck1',
        indexId: 'idx-old',
        createdAt: 40,
        updatedAt: 50,
        lastAccessAt: 55,
        chunk: { chunkId: 'sheet:r1', rowKey: 'r1', rowOrder: 0, text: '旧版本', vector: [9, 9], textHash: 'hold' },
      }),
      legacyChunkRecord(),
      legacyChunkRecord({
        key: 'idx-new::sheet:r2::ck1',
        chunkId: 'sheet:r2',
        rowKey: 'r2',
        chunk: { chunkId: 'sheet:r2', rowKey: 'r2', rowOrder: 1, text: '第二行', vector: 'AAAAPwAAAAA=', sequence: 1 },
      }),
      // Other chat: excluded.
      legacyChunkRecord({ key: 'idx-new::sheet:r9::ck1', chatKey: 'chat-2' }),
      // Other isolation slot: excluded.
      legacyChunkRecord({ key: 'idx-new::sheet:r8::ck1', isolationKey: 'slotB' }),
    ];

    const converted = convertLegacyVectorHotCacheRecords(records, 'chat-1::default');
    expect(converted).not.toBeNull();
    expect(converted?.sourceTableKey).toBe('sheet_custom');
    expect(converted?.chunks.map(c => c.rowKey)).toEqual(['r1', 'r2']);
    expect(converted?.chunks[0]?.textHash).toBe('h1');
    expect(Array.from(converted?.chunks[0]?.vector ?? [])).toEqual([1, 0]);
    // r2 has no textHash in the legacy chunk: one is derived, vector f32b64 decoded.
    expect(converted?.chunks[1]?.textHash).toBeTruthy();
    expect(Array.from(converted?.chunks[1]?.vector ?? [])).toEqual([0.5, 0]);

    // Empty isolation in legacy records normalizes to the default slot.
    const emptyIso = convertLegacyVectorHotCacheRecords(
      [legacyChunkRecord({ isolationKey: '' })],
      'chat-1::default',
    );
    expect(emptyIso?.chunks).toHaveLength(1);

    // Namespaced scope parses back to its slot.
    const namespaced = convertLegacyVectorHotCacheRecords(
      [legacyChunkRecord({ isolationKey: 'slotA' })],
      'archive::chat-1::slotA',
    );
    expect(namespaced?.chunks).toHaveLength(1);

    expect(convertLegacyVectorHotCacheRecords([], 'chat-1::default')).toBeNull();
    expect(convertLegacyVectorHotCacheRecords(records, 'chat-unknown::default')).toBeNull();
  });

  it('migrates on read miss into the new hot cache exactly once and never touches legacy data', async () => {
    const legacyRecords: unknown[] = [legacyChunkRecord()];
    let legacyCalls = 0;
    const reader: LegacyVectorHotCacheReader = {
      async loadScopeChunks(scopeKey) {
        legacyCalls += 1;
        return convertLegacyVectorHotCacheRecords(legacyRecords, scopeKey);
      },
    };
    const hot = createInMemoryVectorFileStore();
    const indexStore = new VectorIndexStore({ hotCacheStore: hot, legacyHotCacheReader: reader });

    const loaded = await indexStore.loadScopeFromExternalStore('chat-1::default');
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.rowKey).toBe('r1');
    expect(legacyCalls).toBe(1);

    // Second load on the same instance hits the migrated manifest, not legacy again.
    await indexStore.loadScopeFromExternalStore('chat-1::default');
    expect(legacyCalls).toBe(1);

    // A fresh instance over the same hot cache hydrates from the migrated
    // manifest without consulting legacy at all.
    const fresh = new VectorIndexStore({ hotCacheStore: hot, legacyHotCacheReader: reader });
    const reloaded = await fresh.loadScopeFromExternalStore('chat-1::default');
    expect(reloaded).toHaveLength(1);
    expect(legacyCalls).toBe(1);

    // Legacy source records are untouched (read-only).
    expect(legacyRecords).toEqual([legacyChunkRecord()]);
  });

  it('does not consult legacy when the new store already has the scope', async () => {
    const hot = createInMemoryVectorFileStore();
    const writer = new VectorIndexStore({ hotCacheStore: hot });
    await writer.upsertScopeState('chat-1::default', [{
      chunkId: 'sheet:r1', rowKey: 'r1', rowOrder: 0, text: '已有', vector: new Float32Array([1, 0]), textHash: 'h1',
    }], 'sheet_custom');

    let legacyCalls = 0;
    const reader: LegacyVectorHotCacheReader = {
      async loadScopeChunks() { legacyCalls += 1; return null; },
    };
    const loaded = await new VectorIndexStore({ hotCacheStore: hot, legacyHotCacheReader: reader })
      .loadScopeFromExternalStore('chat-1::default');
    expect(loaded).toHaveLength(1);
    expect(legacyCalls).toBe(0);
  });

  it('survives a throwing legacy reader and an empty result', async () => {
    const throwing: LegacyVectorHotCacheReader = {
      async loadScopeChunks() { throw new Error('legacy boom'); },
    };
    const indexStore = new VectorIndexStore({
      hotCacheStore: createInMemoryVectorFileStore(),
      legacyHotCacheReader: throwing,
    });
    await expect(indexStore.loadScopeFromExternalStore('chat-1::default')).resolves.toEqual([]);
  });

  it('reads the legacy IndexedDB through a structural factory (databases() gate + getAllKeys scan)', async () => {
    const backing = new Map<string, unknown>();
    const seed = legacyChunkRecord();
    backing.set(String(seed['key']), seed);
    class LegacyFakeStore {
      get(key: string): VectorIdbRequestLike<unknown> {
        return new FakeIdbRequest<unknown>().succeed(backing.get(key));
      }
      put(value: unknown, key?: string): VectorIdbRequestLike<unknown> {
        const k = key ?? String((value as Record<string, unknown> | null)?.['key'] ?? '');
        backing.set(k, value);
        return new FakeIdbRequest<unknown>().succeed(k);
      }
      delete(key: string): VectorIdbRequestLike<undefined> {
        backing.delete(key);
        return new FakeIdbRequest<undefined>().succeed(undefined);
      }
      getAllKeys(): VectorIdbRequestLike<readonly string[]> {
        return new FakeIdbRequest<readonly string[]>().succeed(Array.from(backing.keys()));
      }
    }
    const legacyStore = new LegacyFakeStore();
    const legacyDb: VectorIdbDatabaseLike = {
      transaction: () => ({ objectStore: () => legacyStore }),
      createObjectStore: () => legacyStore,
    };
    let openCount = 0;
    const factory: VectorIndexedDbFactoryLike = {
      open: () => {
        openCount += 1;
        const request = new FakeIdbRequest<VectorIdbDatabaseLike>();
        request.result = legacyDb;
        queueMicrotask(() => request.onsuccess?.());
        return request;
      },
      databases: async () => [{ name: 'TavernDB_ACU_VectorHotCache' }],
    };

    const reader = createLegacyIndexedDbHotCacheReader({ indexedDB: factory });
    const data = await reader.loadScopeChunks('chat-1::default');
    expect(data?.chunks).toHaveLength(1);
    expect(data?.chunks[0]?.text).toBe('银色怀表');
    expect(openCount).toBe(1);
    // Read-only: the fake backing is byte-identical afterwards.
    expect(backing.get(String(seed['key']))).toEqual(seed);

    // End-to-end through VectorIndexStore.legacyIndexedDB.
    const indexStore = new VectorIndexStore({
      hotCacheStore: createInMemoryVectorFileStore(),
      legacyIndexedDB: factory,
    });
    const loaded = await indexStore.loadScopeFromExternalStore('chat-1::default');
    expect(loaded).toHaveLength(1);

    // databases() reporting absence must short-circuit without opening.
    const absentFactory: VectorIndexedDbFactoryLike = {
      open: () => { throw new Error('must not open'); },
      databases: async () => [{ name: 'some-other-db' }],
    };
    const absentReader = createLegacyIndexedDbHotCacheReader({ indexedDB: absentFactory });
    expect(await absentReader.loadScopeChunks('chat-1::default')).toBeNull();
  });
});

describe('vectorNamespace default chat/default unification', () => {
  it("DEFAULT_VECTOR_NAMESPACE is 'chat' (baseline d681465c)", () => {
    expect(DEFAULT_VECTOR_NAMESPACE).toBe('chat');
    expect(createDefaultVectorMemoryConfig().vectorNamespace).toBe('chat');
  });

  it("'chat', 'default' and empty all canonicalize to the same scope partition", () => {
    const canonical = 'chat-1::slotA';
    expect(normalizeVectorScope('chat-1', 'slotA')).toBe(canonical);
    expect(normalizeVectorScope('chat-1', 'slotA', '')).toBe(canonical);
    expect(normalizeVectorScope('chat-1', 'slotA', 'chat')).toBe(canonical);
    expect(normalizeVectorScope('chat-1', 'slotA', 'default')).toBe(canonical);
    expect(normalizeVectorScope('chat-1', 'slotA', '  chat  ')).toBe(canonical);
    expect(normalizeVectorScope('chat-1', 'slotA', '  default  ')).toBe(canonical);
    expect(normalizeVectorScope('chat-1', 'slotA', 'archive')).toBe('archive::chat-1::slotA');
  });

  it("config normalization maps legacy 'default' to 'chat' and preserves custom namespaces", () => {
    expect(normalizeVectorMemoryConfig({ vectorNamespace: 'default' }).vectorNamespace).toBe('chat');
    expect(normalizeVectorMemoryConfig({ vectorNamespace: 'chat' }).vectorNamespace).toBe('chat');
    expect(normalizeVectorMemoryConfig({ vectorNamespace: '  ' }).vectorNamespace).toBe('chat');
    expect(normalizeVectorMemoryConfig({}).vectorNamespace).toBe('chat');
    expect(normalizeVectorMemoryConfig({ vectorNamespace: ' archive ' }).vectorNamespace).toBe('archive');
    expect(canonicalVectorNamespace('default')).toBe('chat');
    expect(canonicalVectorNamespace('')).toBe('chat');
    expect(isDefaultVectorNamespace('default')).toBe(true);
    expect(isDefaultVectorNamespace('chat')).toBe(true);
    expect(isDefaultVectorNamespace('archive')).toBe(false);
  });
});

// ─── Wave 10-F: graceful skips, source text, rerank, retry/log, mirror, GC ───

describe('W10-F graceful search skips (PW-25/PW-26)', () => {
  it('unconfigured embedding endpoint/model returns skipped unconfigured without any HTTP spend', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ data: [] }));
    const service = new VectorDomainService({
      settings: createFakeSettings({
        raw: baseVectorConfig({ embeddingEndpoint: '', embeddingModel: '' }),
      }),
      httpClient: new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch }),
    });
    const result = await service.search({ chatId: 'chat-x', isolationKey: '', query: '银色怀表' });
    expect(result.ok).toBe(true);
    expect(result.hits).toEqual([]);
    expect((result as { skipped?: boolean }).skipped).toBe(true);
    expect((result as { skippedReason?: string }).skippedReason).toBe('unconfigured');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('missing embedding model alone also skips as unconfigured', async () => {
    const service = new VectorDomainService({
      settings: createFakeSettings({ raw: baseVectorConfig({ embeddingModel: '  ' }) }),
    });
    const result = await service.search({ chatId: 'chat-x', isolationKey: '', query: '银色怀表' });
    expect(result.ok).toBe(true);
    expect((result as { skippedReason?: string }).skippedReason).toBe('unconfigured');
  });

  it('empty (never-built) index returns skipped empty_index without any HTTP spend', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ data: [] }));
    const service = new VectorDomainService({
      settings: createFakeSettings({ raw: baseVectorConfig() }),
      httpClient: new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch }),
    });
    const result = await service.search({ chatId: 'chat-never-built', isolationKey: '', query: '银色怀表' });
    expect(result.ok).toBe(true);
    expect(result.hits).toEqual([]);
    expect((result as { skipped?: boolean }).skipped).toBe(true);
    expect((result as { skippedReason?: string }).skippedReason).toBe('empty_index');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('W10-F embedding source text (PW-28)', () => {
  it('builds source text from summary + chronicle only, capped at 1600 chars', () => {
    expect(buildSummaryVectorSourceText('  拾起怀表  ', '主角拾起银色怀表')).toBe('拾起怀表\n主角拾起银色怀表');
    expect(buildSummaryVectorSourceText('只有概要', '')).toBe('只有概要');
    const long = buildSummaryVectorSourceText('概'.repeat(10), '纪'.repeat(5000));
    expect(long.length).toBe(1600);
  });

  it('extraction excludes auxiliary columns and skips rows missing summary or index code', () => {
    const catalog = createRichCatalog([
      ['r1', '晨-timeonly', '森林-locationonly', '拾起怀表', 'E001', '主角拾起银色怀表', '对话-dialogueonly'],
      ['r2', '午', '酒馆', '', 'E002', '缺少概要的行', ''],
      ['r3', '夜', '码头', '灯塔信号', '', '缺少编码的行', ''],
      ['r4', '夜', '码头', '灯塔信号', 'E004', '海边灯塔亮起信号灯', ''],
    ]);
    const { rows } = extractChronicleRows(catalog);
    expect(rows.map(row => row.rowKey)).toEqual(['r1', 'r4']);
    expect(rows[0]?.text).toBe('拾起怀表\n主角拾起银色怀表');
    expect(rows[0]?.text).not.toContain('timeonly');
    expect(rows[0]?.text).not.toContain('dialogueonly');
    expect(countChronicleRows(catalog)).toBe(2);
    // Recent fixed rows share the same extraction, so fixed-row exclusion
    // keys can never point at unindexed rows.
    const fixed = extractRecentFixedChronicleRows(catalog, 1);
    expect(fixed.map(row => row.rowKey)).toEqual(['r4']);
  });
});

describe('W10-F rerank compatibility and coverage (PW-29)', () => {
  const rerankConfig = (): VectorMemoryConfig => normalizeVectorMemoryConfig({
    enabled: true,
    rerankEnabled: true,
    rerankEndpoint: 'https://api.example.com/v1',
    rerankModel: 'rerank-v1',
    rerankBatchSize: 2,
  });

  it('accepts document_index/rerank_score aliases and data.results envelopes', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({
        data: {
          results: [
            { document_index: 1, rerank_score: 0.9 },
            { documentIndex: 0, score: 0.1 },
          ],
        },
      }));
    const client = new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch });
    const scores = await client.rerankDocuments('query', ['alpha', 'beta'], rerankConfig());
    expect(scores).toEqual([0.1, 0.9]);
  });

  it('accepts a bare data array envelope', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        data: [
          { index: 0, relevanceScore: 0.3 },
          { index: 1, relevance_score: 0.8 },
        ],
      }));
    const client = new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch });
    const scores = await client.rerankDocuments('query', ['alpha', 'beta'], rerankConfig());
    expect(scores).toEqual([0.3, 0.8]);
  });

  it('truncates rerank documents to 2000 chars', async () => {
    const bodies: Array<{ documents: string[] }> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { documents: string[] };
      bodies.push(parsed);
      return jsonResponse({
        results: parsed.documents.map((_, index) => ({ index, relevance_score: 0.5 })),
      });
    });
    const client = new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch });
    const scores = await client.rerankDocuments('query', ['长'.repeat(5000)], rerankConfig());
    expect(scores).toEqual([0.5]);
    expect(bodies[0]?.documents[0]).toHaveLength(2000);
  });

  it('rejects incomplete rerank coverage so the caller falls back to embedding order', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ results: [{ index: 0, relevance_score: 0.99 }] }));
    const client = new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch });
    await expect(client.rerankDocuments('query', ['alpha', 'beta'], rerankConfig()))
      .rejects.toThrow(/Incomplete rerank response/);
  });

  it('service falls back to hybrid order when rerank coverage is incomplete', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/embeddings')) {
        const parsed = JSON.parse(String(init?.body)) as { input: string[] };
        return jsonResponse({
          data: parsed.input.map((text, index) => ({ index, embedding: vectorForText(text) })),
        });
      }
      // Rerank returns only the first document's score (top_n truncation).
      return jsonResponse({ results: [{ index: 0, relevance_score: 0.01 }] });
    });
    const service = new VectorDomainService({
      settings: createFakeSettings({
        raw: baseVectorConfig({
          topK: 1,
          minScore: 0,
          rerankEnabled: true,
          rerankEndpoint: 'https://api.example.com/v1',
          rerankModel: 'rerank-v1',
        }),
      }),
      httpClient: new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch }),
    });
    const catalog = createRichCatalog([
      ['r1', '晨', '森林', '拾起怀表', 'E001', '主角拾起银色怀表', ''],
      ['r2', '夜', '灯塔', '灯塔信号', 'E002', '海边灯塔亮起信号灯', ''],
    ]);
    await service.syncChronicleIndex({ chatId: 'chat-rerank-fallback', isolationKey: '', catalog });
    const result = await service.search({ chatId: 'chat-rerank-fallback', isolationKey: '', query: '银色怀表' });
    expect(result.ok).toBe(true);
    // Embedding order wins (r1 is the dense best match); the partial rerank
    // score of 0.01 for a different candidate must not reorder/drop it.
    expect(result.hits[0]?.rowKey).toBe('r1');
    expect(result.hits[0]?.rerankScore).toBeUndefined();
  });
});

describe('W10-F embedding retry, {embeddings} compat, logging, timeout (PW-31)', () => {
  const embedConfig = (): VectorMemoryConfig => normalizeVectorMemoryConfig({
    enabled: true,
    embeddingEndpoint: 'https://api.example.com/v1',
    embeddingModel: 'embed-v1',
    batchSize: 2,
  });

  it('defaults the embedding HTTP timeout to 45s', () => {
    expect(DEFAULT_VECTOR_HTTP_TIMEOUT_MS).toBe(45_000);
  });

  it('accepts {embeddings:[...]} responses including bare-vector items', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        embeddings: [
          [1, 0],
          { index: 1, embedding: [0, 1] },
        ],
      }));
    const client = new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch });
    const vectors = await client.embedTexts(['a', 'b'], embedConfig());
    expect(Array.from(vectors[0]!)).toEqual([1, 0]);
    expect(Array.from(vectors[1]!)).toEqual([0, 1]);
  });

  it('retries once on 429 (honoring Retry-After: 0) then succeeds', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('rate limited', {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'Retry-After': '0' },
        });
      }
      return jsonResponse({ data: [{ index: 0, embedding: [1, 2, 3] }] });
    });
    const client = new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch });
    const vectors = await client.embedTexts(['x'], embedConfig());
    expect(calls).toBe(2);
    expect(Array.from(vectors[0]!)).toEqual([1, 2, 3]);
  });

  it('does not retry non-retryable 400 responses', async () => {
    const fetchMock = vi.fn(async () =>
      new Response('bad request', { status: 400, statusText: 'Bad Request' }));
    const client = new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch });
    await expect(client.embedTexts(['x'], embedConfig())).rejects.toThrow(/400/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('forwards embedding calls to the API-call-log hooks with kind embedding', async () => {
    const starts: Array<Record<string, unknown>> = [];
    const finishes: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({ data: [{ index: 0, embedding: [1, 0] }] }));
    const client = new VectorHttpClient({
      fetchFn: fetchMock as unknown as typeof fetch,
      retryDelayMs: 0,
      onCallLogStart: event => { starts.push(event as unknown as Record<string, unknown>); },
      onCallLogFinish: event => { finishes.push(event as unknown as Record<string, unknown>); },
    });
    await client.embedTexts(['x'], embedConfig());
    expect(starts).toHaveLength(1);
    expect(starts[0]?.['kind']).toBe('embedding');
    expect(starts[0]?.['source']).toBe('向量化');
    expect(starts[0]?.['model']).toBe('embed-v1');
    expect(finishes).toHaveLength(1);
    expect(finishes[0]?.['status']).toBe('success');
    expect(finishes[0]?.['httpStatus']).toBe(200);
    expect(finishes[0]?.['logId']).toBe(starts[0]?.['logId']);
    expect(typeof finishes[0]?.['durationMs']).toBe('number');
  });

  it('forwards rerank calls to the API-call-log hooks with kind rerank', async () => {
    const starts: Array<Record<string, unknown>> = [];
    const finishes: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async () =>
      jsonResponse({ results: [{ index: 0, relevance_score: 0.7 }] }));
    const client = new VectorHttpClient({
      fetchFn: fetchMock as unknown as typeof fetch,
      onCallLogStart: event => { starts.push(event as unknown as Record<string, unknown>); },
      onCallLogFinish: event => { finishes.push(event as unknown as Record<string, unknown>); },
    });
    const config = normalizeVectorMemoryConfig({
      enabled: true,
      rerankEnabled: true,
      rerankEndpoint: 'https://api.example.com/v1',
      rerankModel: 'rerank-v1',
    });
    await client.rerankDocuments('query', ['doc'], config);
    expect(starts[0]?.['kind']).toBe('rerank');
    expect(finishes[0]?.['status']).toBe('success');
  });
});

describe('W10-F default keyword gate and prompt (PW-32)', () => {
  it('summaryIndexKeywordMinRows defaults to 200', () => {
    expect(DEFAULT_SUMMARY_INDEX_KEYWORD_MIN_ROWS).toBe(200);
    expect(createDefaultVectorMemoryConfig().summaryIndexKeywordMinRows).toBe(200);
    expect(normalizeVectorMemoryConfig({}).summaryIndexKeywordMinRows).toBe(200);
  });

  it('default keyword prompt has 3 segments ending with the USER_PREFILL segment', () => {
    const group = createDefaultVectorMemoryConfig().keywordPromptGroup;
    expect(group).toHaveLength(3);
    expect(group[2]?.role).toBe('user');
    expect(group[2]?.deletable).toBe(true);
    expect(group[2]?.content).toContain('我已经完成了思考。');
    expect(group[2]?.content).toContain('让我开始我的任务。');
  });
});

describe('W10-F vectorMirror recovery and chat-wide GC (PW-24/PR-13)', () => {
  it('cleanVectorChatName strips paths and .jsonl/.json extensions', () => {
    expect(cleanVectorChatName('chat-a.jsonl')).toBe('chat-a');
    expect(cleanVectorChatName('/data/chats/chat-a.json')).toBe('chat-a');
    expect(cleanVectorChatName('  chat-a  ')).toBe('chat-a');
    expect(cleanVectorChatName('')).toBe('');
    expect(cleanVectorChatName(null)).toBe('');
  });

  it('loadScopeFromMirrorRef recovers chunks into a fresh store from pack refs', async () => {
    const { store: externalStore } = createFilesBackedStore();
    const writer = new VectorIndexStore({ externalStore });
    const mirrorRef = await writer.upsertScopeState('chat-mirror::default', [
      {
        chunkId: 'sheet_summary:r1', rowKey: 'r1', rowOrder: 0,
        text: '主角拾起银色怀表', vector: new Float32Array([1, 0]), textHash: 'h1',
      },
    ], 'sheet_summary');
    expect(mirrorRef.packRefs?.length).toBe(1);

    const reader = new VectorIndexStore({ externalStore });
    const recovered = await reader.loadScopeFromMirrorRef('chat-mirror::default', mirrorRef);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.rowKey).toBe('r1');
    expect(Array.from(recovered[0]!.vector)).toEqual([1, 0]);
    expect(reader.getScopeChunks('chat-mirror::default')).toHaveLength(1);
  });

  it('sync recovers from vectorMirror when the scope pointer is absent (no re-embed)', async () => {
    const { store: externalStore, files } = createFilesBackedStore();
    const embeddingFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { input: string[] };
      return jsonResponse({
        data: parsed.input.map((text, index) => ({ index, embedding: vectorForText(text) })),
      });
    });
    const catalog = createRichCatalog([
      ['r1', '晨', '森林', '拾起怀表', 'E001', '主角拾起银色怀表', ''],
    ]);
    const first = new VectorDomainService({
      settings: createFakeSettings({ raw: baseVectorConfig() }),
      httpClient: new VectorHttpClient({ fetchFn: embeddingFetch as unknown as typeof fetch }),
      indexStore: new VectorIndexStore({ externalStore }),
    });
    const sync1 = await first.syncChronicleIndex({ chatId: 'chat-mig', isolationKey: '', catalog });
    expect(sync1.ok).toBe(true);
    expect(sync1.mirrorRef).not.toBeNull();
    const callsAfterSync1 = embeddingFetch.mock.calls.length;

    // Simulate a migrated chat: packs exist in the external store but the
    // new system's scope pointer does not (only the frame mirror survived).
    for (const path of Array.from(files.keys())) {
      if (path.includes('/scopes/')) files.delete(path);
    }

    const second = new VectorDomainService({
      settings: createFakeSettings({ raw: baseVectorConfig() }),
      httpClient: new VectorHttpClient({ fetchFn: embeddingFetch as unknown as typeof fetch }),
      indexStore: new VectorIndexStore({ externalStore }),
    });
    const sync2 = await second.syncChronicleIndex({
      chatId: 'chat-mig',
      isolationKey: '',
      catalog,
      vectorMirror: sync1.mirrorRef!,
    });
    expect(sync2.ok).toBe(true);
    expect(sync2.indexedRows).toBe(0);
    expect(sync2.skippedRows).toBe(1);
    expect(embeddingFetch.mock.calls.length).toBe(callsAfterSync1);
  });

  it('deleteChatIndexEverywhere removes all isolation slots for the normalized chat', async () => {
    const { store: externalStore, files } = createFilesBackedStore();
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { input: string[] };
      return jsonResponse({
        data: parsed.input.map((text, index) => ({ index, embedding: vectorForText(text) })),
      });
    });
    const service = new VectorDomainService({
      settings: createFakeSettings({ raw: baseVectorConfig() }),
      httpClient: new VectorHttpClient({ fetchFn: fetchMock as unknown as typeof fetch }),
      indexStore: new VectorIndexStore({ externalStore }),
    });
    const catalog = createRichCatalog([
      ['r1', '晨', '森林', '拾起怀表', 'E001', '主角拾起银色怀表', ''],
    ]);
    await service.syncChronicleIndex({ chatId: 'chat-del', isolationKey: '', catalog });
    await service.syncChronicleIndex({ chatId: 'chat-del', isolationKey: 'branch_a', catalog });
    await service.syncChronicleIndex({ chatId: 'chat-keep', isolationKey: '', catalog });
    expect(service.getScopeChunks('chat-del', '')).toHaveLength(1);
    expect(service.getScopeChunks('chat-del', 'branch_a')).toHaveLength(1);

    const deleted = await service.deleteChatIndexEverywhere('chat-del.jsonl', ['branch_a']);
    expect(deleted).toBe(true);
    expect(service.getScopeChunks('chat-del', '')).toEqual([]);
    expect(service.getScopeChunks('chat-del', 'branch_a')).toEqual([]);
    expect(service.getScopeChunks('chat-keep', '')).toHaveLength(1);
    const pointerPaths = Array.from(files.keys()).filter(path => path.includes('/scopes/'));
    expect(pointerPaths).toHaveLength(1);
  });
});
