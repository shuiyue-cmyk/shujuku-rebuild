// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TableSheet } from '@core/table-model';
import { NOOP_LOGGER } from '@core/contracts';
import { createUdbAppRuntime } from '@app/runtime';
import type { AiCompletionResult } from '@domain/contracts';
import {
  bindUiBridge,
  buildTableCheckpoint,
  computeCheckpointPayloadHash,
  isValidTableCheckpointFile,
  listChronicleCompressionItems,
  parseTableCheckpointFile,
  previewTokenSavingsBatch,
  replaceChronicleContentsIfUnchanged,
  restoreTableCheckpointFile,
  unbindUiBridge,
  validateTableCheckpointFile,
  writeTokenSavingsSettingsSectionAsync,
} from '@ui-bridge';
import type { TokenSavingsPresets } from '@ui-bridge';

function createSheet(overrides: Partial<TableSheet> = {}): TableSheet {
  return {
    uid: 'sheet_test',
    name: 'TestSheet',
    content: [
      ['row_id', 'Name'],
      ['1', 'Alice'],
    ],
    sourceData: {
      note: '',
      initNode: '',
      deleteNode: '',
      updateNode: '',
      insertNode: '',
      ddl: 'CREATE TABLE test_sheet (row_id INTEGER PRIMARY KEY, name TEXT)',
    },
    updateConfig: {
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1,
    },
    exportConfig: {
      enabled: false,
      splitByRow: false,
      entryName: '',
      entryType: '',
      keywords: '',
      preventRecursion: false,
      injectionTemplate: '',
      extraIndexEnabled: false,
      extraIndexEntryName: '',
      extraIndexColumns: [],
      extraIndexColumnModes: {},
      extraIndexInjectionTemplate: '',
      entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
      extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
      fixedEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
      fixedIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
    },
    orderNo: 0,
    ...overrides,
  };
}

function findSheetKeyByName(
  catalog: Record<string, unknown>,
  name: string,
): string | null {
  for (const [key, entry] of Object.entries(catalog)) {
    if (entry && typeof entry === 'object' && (entry as TableSheet).name === name) return key;
  }
  return null;
}

/**
 * The bound runtime materializes the default template catalog on start, so
 * chronicle tests reuse its real 纪要表 (keeping its uid/DDL/headers) and
 * only replace the data rows with three known rows (ids '1'..'3').
 */
async function prepareDefaultChronicleRows(runtime: ReturnType<typeof createUdbAppRuntime>): Promise<string> {
  const table = runtime.services.table;
  const catalog = table.getCatalog() as Record<string, TableSheet>;
  const key = findSheetKeyByName(catalog, '纪要表');
  expect(key, 'default catalog should contain 纪要表').toBeTruthy();
  const sheet = catalog[key!]!;
  const headers = [...sheet.content[0]!] as unknown[];
  const normalizedHeaders = headers.map(h => String(h ?? '').replace(/\s+/g, ''));
  const chronicleIdx = ['纪要', '纪要正文', '纪要内容', '事件纪要', '详细纪要', '正文', 'chronicle_entry']
    .map(alias => normalizedHeaders.indexOf(alias))
    .find(idx => idx > 0);
  expect(chronicleIdx, 'default 纪要表 should have a chronicle column').toBeGreaterThan(0);
  const codeIdx = normalizedHeaders.indexOf('编码索引');
  const rows = [1, 2, 3].map(i => {
    const row: unknown[] = headers.map(() => 'x');
    row[0] = String(i);
    if (codeIdx > 0) row[codeIdx] = `AM000${i}`;
    row[chronicleIdx!] = `第${i}条纪要的完整正文内容，记录事件经过与人物状态变化情况，人物状态随事件推进而变化。`;
    return row as TableSheet['content'][number];
  });
  await table.upsertSheet(key!, { ...sheet, content: [headers as TableSheet['content'][number], ...rows] });
  return key!;
}

interface BoundRuntimeHarness {
  readonly runtime: ReturnType<typeof createUdbAppRuntime>;
  readonly chatMessages: Array<Record<string, unknown>>;
}

async function createBoundRuntime(chatId = 'w9d-chat'): Promise<BoundRuntimeHarness> {
  const chatMessages: Array<Record<string, unknown>> = [
    { name: 'System', is_system: true, mes: 'system prompt' },
  ];
  const store: Record<string, unknown> = {};
  const win: Record<string, unknown> = {
    SillyTavern: {
      getContext: () => ({
        chat: chatMessages,
        chatId,
        characterId: 0,
        characters: [{ avatar: 'char-A.png', name: 'W9D Test' }],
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
        saveChat: async () => true,
      }),
    },
  };
  const runtime = createUdbAppRuntime({
    getWindow: () => win,
    mountGlobalApi: false,
    logger: NOOP_LOGGER,
  });
  await runtime.start();
  bindUiBridge(runtime);
  return { runtime, chatMessages };
}

function aiResult(content: string): AiCompletionResult {
  return {
    content,
    model: 'w9d-stub-model',
    protocol: 'openai',
    durationMs: 1,
    logId: 'w9d-stub',
  };
}

const nullPresets: TokenSavingsPresets = {
  compression: {
    presetName: '',
    resolved: true,
    apiConfig: { url: 'https://example.com', model: 'stub' },
    preset: null,
  },
  audit: {
    presetName: '',
    resolved: true,
    apiConfig: { url: 'https://example.com', model: 'stub' },
    preset: null,
  },
};

async function setSheetLocks(
  runtime: ReturnType<typeof createUdbAppRuntime>,
  chatId: string,
  sheetKey: string,
  bucket: unknown,
): Promise<void> {
  const settings = runtime.services.settings;
  const scopeKey = `${chatId}::${settings.getActiveIsolationCode()}`;
  await settings.withWrite(draft => {
    const profile = draft.profiles[settings.getActiveIsolationCode()]!;
    const locks = profile.tableUpdateLocks as unknown as Record<string, Record<string, unknown>>;
    if (!locks[scopeKey]) locks[scopeKey] = {};
    locks[scopeKey]![sheetKey] = bucket;
  });
}

describe('W9-D P0-12/TB-03 listChronicleCompressionItems priority + locks', () => {
  afterEach(() => {
    unbindUiBridge();
    vi.restoreAllMocks();
  });

  it('selects 纪要表 over 总结表/总体大纲 regardless of catalog enumeration order', async () => {
    const harness = await createBoundRuntime();
    try {
      const table = harness.runtime.services.table;
      const catalogBefore = table.getCatalog() as Record<string, TableSheet>;
      const outlineKey = findSheetKeyByName(catalogBefore, '总体大纲');
      const summaryKey = findSheetKeyByName(catalogBefore, '总结表');
      const chronicleKey = findSheetKeyByName(catalogBefore, '纪要表');
      expect(chronicleKey).toBeTruthy();
      // Adversarial enumeration: 总体大纲 first, then 总结表, then 纪要表.
      const originals = new Map<string, TableSheet>();
      for (const key of [outlineKey, summaryKey, chronicleKey]) {
        if (key && catalogBefore[key]) originals.set(key, catalogBefore[key]!);
      }
      for (const key of originals.keys()) {
        await table.dropSheet(key);
      }
      for (const key of [...originals.keys()]) {
        await table.upsertSheet(key, originals.get(key)!);
      }
      await prepareDefaultChronicleRows(harness.runtime);

      const listed = listChronicleCompressionItems();
      expect(listed).not.toBeNull();
      expect(listed?.scope.sheetKey).toBe(chronicleKey);
      expect(listed?.items).toHaveLength(3);
      expect(listed?.items.every(item => item.blocked === undefined)).toBe(true);
    } finally {
      await harness.runtime.dispose();
    }
  });

  it('returns null when only 总体大纲 exists among priority sheets', async () => {
    const harness = await createBoundRuntime();
    try {
      const table = harness.runtime.services.table;
      const catalogBefore = table.getCatalog() as Record<string, TableSheet>;
      for (const name of ['纪要表', '总结表']) {
        const key = findSheetKeyByName(catalogBefore, name);
        if (key) await table.dropSheet(key);
      }
      if (!findSheetKeyByName(table.getCatalog() as Record<string, unknown>, '总体大纲')) {
        await table.upsertSheet('sheet_outline_w9d', createSheet({
          uid: 'sheet_outline_w9d',
          name: '总体大纲',
          content: [['row_id', '标题', '大纲内容'], ['1', '总纲', '大纲正文内容记录。']],
          sourceData: {
            note: '',
            initNode: '',
            deleteNode: '',
            updateNode: '',
            insertNode: '',
            ddl: 'CREATE TABLE outline_w9d (row_id INTEGER PRIMARY KEY, title TEXT, outline TEXT)',
          },
        }));
      }
      expect(findSheetKeyByName(table.getCatalog() as Record<string, unknown>, '总体大纲')).toBeTruthy();
      expect(listChronicleCompressionItems()).toBeNull();
    } finally {
      await harness.runtime.dispose();
    }
  });

  it('marks row-locked and cell-locked rows blocked=纪要已锁定', async () => {
    const harness = await createBoundRuntime();
    try {
      const sheetKey = await prepareDefaultChronicleRows(harness.runtime);
      const column = listChronicleCompressionItems()?.scope.column;
      expect(column).toBeTruthy();
      await setSheetLocks(harness.runtime, 'w9d-chat', sheetKey, {
        v: 2,
        rowIds: ['2'],
        colNames: [],
        cells: [['3', column]],
      });

      const listed = listChronicleCompressionItems();
      expect(listed?.items.find(item => item.id === '1')?.blocked).toBeUndefined();
      expect(listed?.items.find(item => item.id === '2')?.blocked).toBe('纪要已锁定');
      expect(listed?.items.find(item => item.id === '3')?.blocked).toBe('纪要已锁定');
    } finally {
      await harness.runtime.dispose();
    }
  });

  it('marks every row blocked when the chronicle column is locked, and honours legacy positional buckets', async () => {
    const harness = await createBoundRuntime();
    try {
      const sheetKey = await prepareDefaultChronicleRows(harness.runtime);
      const column = listChronicleCompressionItems()?.scope.column;
      expect(column).toBeTruthy();
      await setSheetLocks(harness.runtime, 'w9d-chat', sheetKey, {
        v: 2,
        rowIds: [],
        colNames: [column],
        cells: [],
      });
      const byColumn = listChronicleCompressionItems();
      expect(byColumn?.items.every(item => item.blocked === '纪要已锁定')).toBe(true);

      await setSheetLocks(harness.runtime, 'w9d-chat', sheetKey, {
        rows: [0],
        cols: [],
        cells: [],
      });
      const byLegacy = listChronicleCompressionItems();
      expect(byLegacy?.items.find(item => item.id === '1')?.blocked).toBe('纪要已锁定');
      expect(byLegacy?.items.find(item => item.id === '2')?.blocked).toBeUndefined();
    } finally {
      await harness.runtime.dispose();
    }
  });

  it('refuses write-back for rows locked after listing (replaceChronicleContentsIfUnchanged)', async () => {
    const harness = await createBoundRuntime();
    try {
      const table = harness.runtime.services.table;
      const sheetKey = await prepareDefaultChronicleRows(harness.runtime);
      const listed = listChronicleCompressionItems();
      expect(listed).not.toBeNull();
      const first = listed!.items[0]!;
      await setSheetLocks(harness.runtime, 'w9d-chat', sheetKey, {
        v: 2,
        rowIds: [first.id],
        colNames: [],
        cells: [],
      });

      await expect(replaceChronicleContentsIfUnchanged(listed!.scope, [
        { id: first.id, original: first.original, replacement: '不应写入的替换文本。' },
      ])).rejects.toThrow(/纪要已锁定/);

      const sheet = table.getCatalog()?.[sheetKey] as TableSheet;
      const columnIndex = (sheet.content[0] as unknown[]).findIndex(h => String(h ?? '') === listed!.scope.column);
      expect(String((sheet.content[1] as unknown[])[columnIndex])).toBe(first.original);
    } finally {
      await harness.runtime.dispose();
    }
  });
});

describe('W9-D P0-25 facade preview uses real host token counts (strict rejection)', () => {
  afterEach(() => {
    unbindUiBridge();
    vi.restoreAllMocks();
  });

  async function setupAiStub(compressText: string) {
    const harness = await createBoundRuntime();
    let auditCalls = 0;
    const completeSpy = vi.spyOn(harness.runtime.services.ai, 'complete').mockImplementation(async request => {
      const system = request.messages[0]?.content ?? '';
      if (system.includes('保真复核员')) {
        auditCalls += 1;
        return aiResult(JSON.stringify({ equivalent: true }));
      }
      return aiResult(JSON.stringify({ text: compressText }));
    });
    return { harness, completeSpy, auditCalls: () => auditCalls };
  }

  it('rejects a shorter-in-chars but heavier-in-tokens candidate as 未节省 Token', async () => {
    const original = '这是一段相当长的纪要原文，用于验证宿主分词器计数会拒绝更短但 token 更重的候选文本。';
    const { harness, auditCalls } = await setupAiStub('abc');
    try {
      vi.spyOn(harness.runtime.services.host, 'getTokenCountAsync').mockImplementation(
        async (text: string) => (text === original ? 5 : 50),
      );
      const results = await previewTokenSavingsBatch(
        [{ id: 'r1', label: '条目1', original }],
        'chronicle',
        nullPresets,
        new AbortController().signal,
        1,
      );
      expect(results[0]?.candidate).toBeUndefined();
      expect(results[0]?.skipped).toBe('未节省 Token');
      expect(auditCalls()).toBe(0);
    } finally {
      await harness.runtime.dispose();
    }
  });

  it('blocks script/template chronicle candidates for the chronicle source too', async () => {
    const original = '这是一段相当长的纪要原文，用于验证脚本模板类候选会受到通用保护而被拒绝替换。';
    const { harness } = await setupAiStub('{{template}} 短');
    try {
      const results = await previewTokenSavingsBatch(
        [{ id: 'r1', label: '条目1', original }],
        'chronicle',
        nullPresets,
        new AbortController().signal,
        1,
      );
      expect(results[0]?.candidate).toBeUndefined();
      expect(results[0]?.skipped).toBeTruthy();
    } finally {
      await harness.runtime.dispose();
    }
  });

  it('auto-compression domain refuses settings-locked rows end to end', async () => {
    const harness = await createBoundRuntime();
    try {
      const settings = harness.runtime.services.settings;
      await writeTokenSavingsSettingsSectionAsync({
        enabled: true,
        autoChronicle: true,
        concurrency: 1,
        compressionPreset: '',
        auditPreset: '',
      });
      await setSheetLocks(harness.runtime, 'w9d-chat', 'sheet_chronicle', {
        v: 2,
        rowIds: ['r1'],
        colNames: [],
        cells: [],
      });
      const completeSpy = vi.spyOn(harness.runtime.services.ai, 'complete').mockImplementation(async request => {
        const system = request.messages[0]?.content ?? '';
        if (system.includes('保真复核员')) return aiResult('{"equivalent":true}');
        return aiResult(JSON.stringify({ text: 'Brief.' }));
      });

      const result = await harness.runtime.services.optimization.compressChronicleEntries({
        entries: [
          { rowId: 'r1', text: 'locked long chronicle entry text here' },
          { rowId: 'r2', text: 'free long chronicle entry text here' },
        ],
        chatId: 'w9d-chat',
      } as Parameters<typeof harness.runtime.services.optimization.compressChronicleEntries>[0]);
      const outputs = (result as { outputs: ReadonlyArray<{ rowId: string; compressedText: string; auditPassed: boolean; skipReason?: string }> }).outputs;
      expect(outputs.find(o => o.rowId === 'r1')?.skipReason).toBe('纪要已锁定');
      expect(outputs.find(o => o.rowId === 'r1')?.compressedText).toBe('locked long chronicle entry text here');
      expect(outputs.find(o => o.rowId === 'r2')?.auditPassed).toBe(true);
      // locked row: no AI traffic; free row: compress + audit = 2 calls.
      expect(completeSpy).toHaveBeenCalledTimes(2);
    } finally {
      await harness.runtime.dispose();
    }
  });
});

describe('W9-D P0-16/PR-22 strict checkpoint validation & live template export', () => {
  afterEach(() => {
    unbindUiBridge();
    vi.restoreAllMocks();
  });

  function legacySheet(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      uid: 'sheet_0',
      name: '表',
      content: [['row_id', '名称'], ['1', '数据']],
      ...overrides,
    };
  }

  function signLegacy(payload: Record<string, unknown>): Record<string, unknown> {
    return {
      ...payload,
      integrity: { algorithm: 'fnv1a', payloadHash: computeCheckpointPayloadHash(payload) },
    };
  }

  function legacyPayload(sheet: Record<string, unknown>): Record<string, unknown> {
    const snapshot = () => JSON.parse(JSON.stringify({ mate: { type: 'acu', version: 1 }, sheet_0: sheet })) as Record<string, unknown>;
    return {
      format: 'acu-table-checkpoint',
      version: 1,
      createdAt: 1700000000000,
      source: { storageMode: 'sqlite' },
      tableSnapshot: snapshot(),
      templateSnapshot: { data: snapshot(), presetName: 'LegacyPreset' },
      guideSnapshot: { data: snapshot() },
    };
  }

  it('buildTableCheckpoint exports the live catalog template (not only the global preset) with integrity', async () => {
    const harness = await createBoundRuntime();
    try {
      const settings = harness.runtime.services.settings;
      await settings.upsertTemplatePreset({
        name: 'ChatPreset',
        templateJson: JSON.stringify({ sheet_test: createSheet({ name: 'OverrideSheet' }) }),
        updatedAt: 1,
      });
      await settings.upsertTemplatePreset({
        name: 'GlobalPreset',
        templateJson: JSON.stringify({ sheet_global: createSheet({ uid: 'sheet_global', name: 'GlobalSheet' }) }),
        updatedAt: 1,
      });
      await settings.withWrite(draft => {
        const profile = draft.profiles[settings.getActiveIsolationCode()]!;
        profile.activeTemplatePresetName = 'GlobalPreset';
        profile.sections['chatTemplateOverrides'] = { 'w9d-chat': 'ChatPreset' };
      });
      await harness.runtime.services.table.upsertSheet('sheet_test', createSheet());

      const built = buildTableCheckpoint();
      expect(built).not.toBeNull();
      expect(built?.templateSnapshot.chatOverridePresetName).toBe('ChatPreset');
      expect(built?.templateSnapshot.presetName).toBe('GlobalPreset');
      expect(built?.integrity?.algorithm).toBe('fnv1a');
      expect(built?.integrity?.payloadHash).toBeTruthy();
      const template = JSON.parse(built!.templateSnapshot.templateJson) as Record<string, TableSheet>;
      // Live catalog structure wins over both preset JSONs.
      expect(template['sheet_test']?.name).toBe('TestSheet');
      expect(template['sheet_test']?.content).toEqual([['row_id', 'Name']]);
      expect(JSON.stringify(template)).not.toContain('GlobalSheet');

      // Roundtrip through the strict parser.
      const roundtripped = parseTableCheckpointFile(JSON.parse(JSON.stringify(built)) as unknown);
      expect(roundtripped.format).toBe('udb_v3_checkpoint');
      expect(Object.keys(roundtripped.catalog)).toContain('sheet_test');
      expect(isValidTableCheckpointFile(JSON.parse(JSON.stringify(built)) as unknown)).toBe(true);
    } finally {
      await harness.runtime.dispose();
    }
  });

  it('rejects bare fragments, plain template JSONs, wrappers, and wrong versions before any restore', () => {
    const sheet = createSheet();
    expect(() => parseTableCheckpointFile({ sheet_test: sheet })).toThrow(/不支持的 Checkpoint 格式/);
    expect(() => parseTableCheckpointFile({ mate: { type: 'chatSheets' }, sheet_test: sheet })).toThrow(/不支持的 Checkpoint 格式/);
    expect(() => parseTableCheckpointFile({ catalog: { sheet_test: sheet } })).toThrow(/不支持的 Checkpoint 格式/);
    expect(() => parseTableCheckpointFile({ format: 'something-else', version: 1 })).toThrow(/不支持的 Checkpoint 格式/);
    expect(() => validateTableCheckpointFile({ sheet_test: sheet })).toThrow();
    expect(isValidTableCheckpointFile({ sheet_test: sheet })).toBe(false);
  });

  it('rejects tampered v3 files whose integrity no longer matches', async () => {
    const harness = await createBoundRuntime();
    try {
      await harness.runtime.services.table.upsertSheet('sheet_test', createSheet());
      const built = buildTableCheckpoint();
      expect(built).not.toBeNull();
      const tampered = JSON.parse(JSON.stringify(built)) as Record<string, Record<string, unknown>>;
      const sheet = tampered['catalog']!['sheet_test'] as { content: string[][] };
      sheet.content[1]![1] = 'HACKED';
      expect(() => parseTableCheckpointFile(tampered)).toThrow(/完整性校验失败/);

      const wrongVersion = JSON.parse(JSON.stringify(built)) as Record<string, unknown>;
      wrongVersion['version'] = 2;
      expect(() => parseTableCheckpointFile(wrongVersion)).toThrow(/版本/);
    } finally {
      await harness.runtime.dispose();
    }
  });

  it('accepts correctly signed legacy checkpoints and converts the guide', () => {
    const signed = signLegacy(legacyPayload(legacySheet()));
    const parsed = parseTableCheckpointFile(signed);
    expect(parsed.format).toBe('udb_v3_checkpoint');
    expect(parsed.templateSnapshot.presetName).toBe('LegacyPreset');
    expect(Object.keys(parsed.catalog)).toContain('sheet_0');
    expect(parsed.guideSnapshot.guide?.sheets).toHaveLength(1);
    expect(parsed.guideSnapshot.guide?.sheets[0]?.headers).toEqual(['row_id', '名称']);
    expect(parsed.templateSnapshot.data).toBeDefined();
  });

  it('rejects legacy files with bad integrity, schema mismatch, or non-canonical rows', () => {
    const sheet = legacySheet();
    const badHash = { ...signLegacy(legacyPayload(sheet)), integrity: { algorithm: 'fnv1a', payloadHash: 'bad' } };
    expect(() => parseTableCheckpointFile(badHash)).toThrow(/完整性校验失败/);

    const mismatchedPayload = legacyPayload(sheet);
    (mismatchedPayload['guideSnapshot'] as { data: Record<string, Record<string, unknown>> }).data['sheet_0'] = legacySheet({
      content: [['row_id', '名称', '额外列']],
    });
    expect(() => parseTableCheckpointFile(signLegacy(mismatchedPayload))).toThrow(/表头/);

    const widePayload = legacyPayload(legacySheet({ content: [['row_id', '名称'], ['1', '数据', 'manual']] }));
    expect(() => parseTableCheckpointFile(signLegacy(widePayload))).toThrow(/宽度/);

    const unsigned = legacyPayload(sheet);
    expect(() => parseTableCheckpointFile(unsigned)).toThrow(/完整性/);
  });

  it('repairs historic auto_merged tails only after integrity verification', () => {
    const sheet = legacySheet({ content: [['row_id', '内容'], ['1', '旧纪要', 'auto_merged']] });
    const parsed = parseTableCheckpointFile(signLegacy(legacyPayload(sheet)));
    const restored = parsed.catalog['sheet_0'] as TableSheet;
    expect(restored.content).toEqual([['row_id', '内容'], ['1', '旧纪要']]);
  });

  it('restore rejects a tampered checkpoint before purge and leaves the catalog untouched', async () => {
    const harness = await createBoundRuntime();
    try {
      const table = harness.runtime.services.table;
      await table.upsertSheet('sheet_test', createSheet());
      const built = buildTableCheckpoint();
      expect(built).not.toBeNull();
      const tampered = JSON.parse(JSON.stringify(built)) as typeof built;
      (tampered.catalog['sheet_test'] as TableSheet).content[1]![1] = 'HACKED';

      const upsertSpy = vi.spyOn(table, 'upsertSheet');
      const dropSpy = vi.spyOn(table, 'dropSheet');
      await expect(restoreTableCheckpointFile(tampered)).rejects.toThrow(/完整性校验失败/);
      expect(upsertSpy).not.toHaveBeenCalled();
      expect(dropSpy).not.toHaveBeenCalled();
      const sheet = table.getCatalog()?.['sheet_test'] as TableSheet;
      expect(sheet.name).toBe('TestSheet');
      expect(sheet.content[1]?.[1]).toBe('Alice');
    } finally {
      await harness.runtime.dispose();
    }
  });

  it('restore accepts a freshly built checkpoint (roundtrip)', async () => {
    const harness = await createBoundRuntime();
    try {
      const table = harness.runtime.services.table;
      await table.upsertSheet('sheet_test', createSheet());
      const built = buildTableCheckpoint();
      expect(built).not.toBeNull();
      await table.upsertSheet('sheet_test', createSheet({
        name: 'MutatedSheet',
        content: [['row_id', 'Name'], ['1', 'Bob']],
      }));
      const result = await restoreTableCheckpointFile(built!);
      expect(result.restoredSheets).toBe(
        Object.keys(built!.catalog).filter(key => key.startsWith('sheet_')).length,
      );
      const sheet = table.getCatalog()?.['sheet_test'] as TableSheet;
      expect(sheet.name).toBe('TestSheet');
      expect(sheet.content[1]?.[1]).toBe('Alice');
    } finally {
      await harness.runtime.dispose();
    }
  });
});
