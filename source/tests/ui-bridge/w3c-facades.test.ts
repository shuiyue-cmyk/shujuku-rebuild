// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TableSheet } from '@core/table-model';
import { NOOP_LOGGER, type ChatMessageRecord } from '@core/contracts';
import { createUdbAppRuntime } from '@app/runtime';
import type { AiCompletionResult } from '@domain/contracts';
import { extractCharacterRecallWorldbookConfig } from '@domain/recall/recall-settings';
import { UdbChatMetaStore } from '@infra/persistence/chat-meta-store';
import {
  assertSafeHttpEndpoint,
  bindUiBridge,
  buildSupportConnectionTestResult,
  buildTableCheckpoint,
  clearVectorTempCacheLive,
  collectRecentSupportOfflineErrors,
  computeCheckpointPayloadHash,
  deleteVectorIndexLive,
  getCurrentDecisionRecallWorldbookConfig,
  getContinuationMaterialSnapshotLive,
  getDecisionRecallWorldbookConfigForEngine,
  getTokenSavingsSettingsWriteError,
  getUiLogger,
  hasManualOptimizationReviewHandler,
  listContinuationSessionsLive,
  notifyManualOptimizationReview,
  onManualOptimizationReview,
  parseTableCheckpointFile,
  previewTokenSavingsBatch,
  readSectionFromSettings,
  readTokenSavingsSettingsLive,
  resolveCurrentRecallCharacterKey,
  resolveSupportApiTargetLive,
  restoreTableCheckpointFile,
  saveDecisionRecallWorldbookConfig,
  subscribeContinuationChangesLive,
  unbindUiBridge,
  writeTokenSavingsSettingsSection,
  writeTokenSavingsSettingsSectionAsync,
} from '@ui-bridge';
import type { TokenSavingsPresets, TokenSavingsItem } from '@ui-bridge';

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

interface BoundRuntimeHarness {
  readonly runtime: ReturnType<typeof createUdbAppRuntime>;
  setChatId(chatId: string): void;
  setAvatar(avatar: string): void;
  readonly chatMessages: Array<Record<string, unknown>>;
}

async function createBoundRuntime(chatId = 'w3c-chat', avatar = 'char-A.png'): Promise<BoundRuntimeHarness> {
  let activeChatId = chatId;
  let activeAvatar = avatar;
  const chatMessages: Array<Record<string, unknown>> = [
    { name: 'System', is_system: true, mes: 'system prompt' },
  ];
  const store: Record<string, unknown> = {};
  const win: Record<string, unknown> = {
    SillyTavern: {
      getContext: () => ({
        chat: chatMessages,
        get chatId() {
          return activeChatId;
        },
        characterId: 0,
        characters: [{ avatar: activeAvatar, name: 'W3C Test' }],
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
  return {
    runtime,
    chatMessages,
    setChatId(id) {
      activeChatId = id;
    },
    setAvatar(next) {
      activeAvatar = next;
    },
  };
}

function aiResult(content: string): AiCompletionResult {
  return {
    content,
    model: 'w3c-stub-model',
    protocol: 'openai',
    durationMs: 1,
    logId: 'w3c-stub',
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

describe('W7-E assertSafeHttpEndpoint LAN relaxation (Wave-6 protocol-adapter parity)', () => {
  it('rejects dangerous schemes, cloud metadata, reserved ranges, and embedded credentials', () => {
    const rejected = [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/plain;base64,SGVsbG8=',
      'vbscript:msgbox(1)',
      'ftp://example.com/v1',
      'http://169.254.169.254/latest/meta-data/',
      'https://169.254.169.254/v1',
      'http://metadata.google.internal/computeMetadata/v1/',
      'https://metadata.google.internal./v1',
      'http://[::ffff:169.254.169.254]/v1',
      // NAT64 embedding of the metadata address (169.254.169.254 = a9fe:a9fe).
      'http://[64:ff9b::a9fe:a9fe]/v1',
      'http://0.0.0.0/v1',
      'http://224.0.0.1/v1',
      'https://[ff02::1]/v1',
      'https://[2001:db8::1]/v1',
      'https://[::]/v1',
      '//evil.example.com/v1',
      '',
      // Embedded credentials stay blocked at the ui-bridge facade even
      // though the domain layer tolerates them (redacted in call logs).
      'https://user:pass@api.example.com/v1',
      'https://user@api.example.com/v1',
      'http://user:pass@192.168.1.10:3000/v1',
    ];
    for (const url of rejected) {
      expect(() => assertSafeHttpEndpoint(url), url).toThrow();
    }
  });

  it('allows LAN / loopback / .local / .lan / ULA / link-local http relays and public hosts', () => {
    const allowed = [
      'http://192.168.1.10:3000/v1',
      'http://10.0.0.5:8080/v1',
      'http://172.16.0.2:11434/v1',
      'http://172.31.255.254:11434/v1',
      'https://192.168.1.5/v1',
      'https://10.0.0.1/v1',
      'http://my-relay.example.com/v1',
      'http://localhost:8080/v1',
      'http://127.0.0.1:11434/v1',
      'http://printer.local:3000/v1',
      'http://relay.lan/v1',
      'http://[::1]:8080/v1',
      'http://[fd00::1]:8080/v1',
      'http://[fc00::1234]:8080/v1',
      'https://[fe80::1]/v1',
      'http://[::ffff:192.168.1.10]:3000/v1',
      'https://[2606:4700:4700::1111]/v1',
      'https://api.example.com/v1',
      'https://8.8.8.8/v1',
      '/api/relative',
      './relative/path',
    ];
    for (const url of allowed) {
      expect(() => assertSafeHttpEndpoint(url), url).not.toThrow();
    }
  });
});

describe('W3-C token savings manual preview delegates to guarded domain pipeline', () => {
  afterEach(() => {
    unbindUiBridge();
    vi.restoreAllMocks();
  });

  async function setupAiStub(compress: (call: number) => string, audit: string) {
    const harness = await createBoundRuntime();
    let compressCalls = 0;
    const completeSpy = vi.spyOn(harness.runtime.services.ai, 'complete').mockImplementation(async request => {
      const system = request.messages[0]?.content ?? '';
      if (system.includes('保真复核员')) {
        return aiResult(audit);
      }
      compressCalls += 1;
      return aiResult(compress(compressCalls));
    });
    return { harness, completeSpy };
  }

  it('unwraps {text} JSON and returns clean candidate text (never the JSON shell)', async () => {
    const { harness } = await setupAiStub(
      () => JSON.stringify({ text: '短候选文本' }),
      JSON.stringify({ equivalent: true }),
    );
    try {
      const item: TokenSavingsItem = {
        id: '1',
        label: '条目1',
        original: '这是一段相当长的纪要原文，用于验证手动预览会先解包 JSON 外壳而不是把外壳当正文。',
      };
      const results = await previewTokenSavingsBatch(
        [item], 'chronicle', nullPresets, new AbortController().signal, 1,
      );
      expect(results).toHaveLength(1);
      expect(results[0]?.candidate?.text).toBe('短候选文本');
      expect(results[0]?.candidate?.text).not.toContain('{');
      expect(results[0]?.candidate?.after).toBeLessThan(results[0]?.candidate?.before ?? 0);
      expect(results[0]?.skipped).toBeUndefined();
    } finally {
      await harness.runtime.dispose();
    }
  });

  it('treats plain-text (non-JSON) compression replies as failure, never as candidate', async () => {
    const { harness } = await setupAiStub(
      () => '这不是 JSON 的裸回复文本，长度足够却不应被当成候选。',
      JSON.stringify({ equivalent: true }),
    );
    try {
      const item: TokenSavingsItem = {
        id: '1',
        label: '条目1',
        original: '这是一段相当长的纪要原文，用于验证裸文本回复会被拒绝而不是原样写回。',
      };
      const results = await previewTokenSavingsBatch(
        [item], 'chronicle', nullPresets, new AbortController().signal, 1,
      );
      expect(results[0]?.candidate).toBeUndefined();
      expect(results[0]?.skipped).toBeTruthy();
    } finally {
      await harness.runtime.dispose();
    }
  });

  it('rejects loose PASS audit text (strict {equivalent:true} only)', async () => {
    const { harness } = await setupAiStub(
      () => JSON.stringify({ text: '短候选' }),
      'PASS',
    );
    try {
      const item: TokenSavingsItem = {
        id: '1',
        label: '条目1',
        original: '这是一段相当长的纪要原文，候选虽然更短，但宽松的 PASS 复核结论不应放行。',
      };
      const results = await previewTokenSavingsBatch(
        [item], 'chronicle', nullPresets, new AbortController().signal, 1,
      );
      expect(results[0]?.candidate).toBeUndefined();
      expect(results[0]?.skipped).toContain('复核');
    } finally {
      await harness.runtime.dispose();
    }
  });

  it('rejects candidates that drop numeric anchors', async () => {
    const { harness } = await setupAiStub(
      () => JSON.stringify({ text: '候选丢掉了数字' }),
      JSON.stringify({ equivalent: true }),
    );
    try {
      const item: TokenSavingsItem = {
        id: '1',
        label: '条目1',
        original: '事件发生在第 42 天傍晚，主角带着一封没有署名的长信离开了小镇，剩下的人在河边等待。',
      };
      const results = await previewTokenSavingsBatch(
        [item], 'chronicle', nullPresets, new AbortController().signal, 1,
      );
      expect(results[0]?.candidate).toBeUndefined();
      expect(results[0]?.skipped).toBeTruthy();
    } finally {
      await harness.runtime.dispose();
    }
  });

  it('skips without calling the gateway when the signal is already aborted', async () => {
    const { harness, completeSpy } = await setupAiStub(
      () => JSON.stringify({ text: '短' }),
      JSON.stringify({ equivalent: true }),
    );
    try {
      const controller = new AbortController();
      controller.abort();
      const item: TokenSavingsItem = { id: '1', label: 'x', original: '原文内容足够长用于测试中止分支是否生效。' };
      const results = await previewTokenSavingsBatch([item], 'chronicle', nullPresets, controller.signal, 1);
      expect(results[0]?.skipped).toBe('已停止压缩');
      expect(results[0]?.candidate).toBeUndefined();
      expect(completeSpy).not.toHaveBeenCalled();
    } finally {
      await harness.runtime.dispose();
    }
  });
});

describe('W3-C tokenSavings settings write honesty', () => {
  afterEach(() => {
    unbindUiBridge();
    vi.restoreAllMocks();
  });

  it('async writer returns real failure, rolls back optimistic value, and records the error', async () => {
    const harness = await createBoundRuntime();
    try {
      const settings = harness.runtime.services.settings;
      const saved = await writeTokenSavingsSettingsSectionAsync({
        enabled: true,
        autoChronicle: false,
        concurrency: 3,
        compressionPreset: '',
        auditPreset: '',
      });
      expect(saved.ok).toBe(true);
      expect(readTokenSavingsSettingsLive().concurrency).toBe(3);

      const failingWrite = vi.spyOn(settings, 'withWrite').mockResolvedValue({
        ok: false,
        persisted: false,
        snapshot: settings.getSnapshot(),
        error: 'quota exceeded',
      });
      const failed = await writeTokenSavingsSettingsSectionAsync({
        enabled: false,
        autoChronicle: false,
        concurrency: 9,
        compressionPreset: '',
        auditPreset: '',
      });
      expect(failed.ok).toBe(false);
      expect(failed.message).toContain('保存失败');
      expect(getTokenSavingsSettingsWriteError()).toBeTruthy();
      expect(readTokenSavingsSettingsLive().concurrency).toBe(3);
      failingWrite.mockRestore();

      const syncQueued = writeTokenSavingsSettingsSection({
        enabled: true,
        autoChronicle: true,
        concurrency: 5,
        compressionPreset: '',
        auditPreset: '',
      });
      expect(syncQueued.ok).toBe(true);
      expect(readTokenSavingsSettingsLive().concurrency).toBe(5);
    } finally {
      await harness.runtime.dispose();
    }
  });
});

describe('W3-C decision recall worldbook config isolation + engine alignment', () => {
  afterEach(() => {
    unbindUiBridge();
  });

  it('isolates cache by isolation code and character, and exposes engine provider', async () => {
    const harness = await createBoundRuntime('chat-iso-1', 'iso-char.png');
    try {
      expect(resolveCurrentRecallCharacterKey()).toBe('iso-char.png');
      expect(getDecisionRecallWorldbookConfigForEngine()).toBeUndefined();

      await saveDecisionRecallWorldbookConfig({
        source: 'manual',
        manualSelection: ['BookA'],
        enabledEntries: { BookA: [3] },
      });
      expect(getCurrentDecisionRecallWorldbookConfig().manualSelection).toEqual(['BookA']);
      expect(getDecisionRecallWorldbookConfigForEngine()?.manualSelection).toEqual(['BookA']);

      const sections = harness.runtime.services.settings.getActiveProfile().sections;
      const extracted = extractCharacterRecallWorldbookConfig(sections, resolveCurrentRecallCharacterKey());
      expect(extracted?.manualSelection).toEqual(['BookA']);

      await harness.runtime.services.settings.switchIsolationCode('w3c-iso-b');
      expect(getCurrentDecisionRecallWorldbookConfig()).toEqual({
        source: 'active',
        manualSelection: [],
        enabledEntries: {},
      });

      await harness.runtime.services.settings.switchIsolationCode('');
      expect(getCurrentDecisionRecallWorldbookConfig().manualSelection).toEqual(['BookA']);

      harness.setAvatar('other-char.png');
      expect(getCurrentDecisionRecallWorldbookConfig().manualSelection).toEqual([]);
    } finally {
      await harness.runtime.dispose();
    }
  });

  it('reads legacy char:-prefixed characterSettings keys', async () => {
    const harness = await createBoundRuntime('chat-legacy', 'legacy-char.png');
    try {
      await harness.runtime.services.settings.withWrite(draft => {
        draft.profiles['']!.sections['characterSettings'] = {
          'char:legacy-char.png': {
            decisionRecallWorldbookConfig: {
              source: 'character',
              manualSelection: ['LegacyBook'],
              enabledEntries: { LegacyBook: [7] },
            },
          },
        };
      });
      expect(getCurrentDecisionRecallWorldbookConfig().manualSelection).toEqual(['LegacyBook']);
      expect(getDecisionRecallWorldbookConfigForEngine()?.source).toBe('character');
    } finally {
      await harness.runtime.dispose();
    }
  });
});

describe('W3-C manual optimization review bridge hook', () => {
  afterEach(() => {
    unbindUiBridge();
  });

  it('dispatches to all handlers, isolates failures, and reports handled state', async () => {
    const harness = await createBoundRuntime();
    try {
      const event = {
        floorIndex: 4,
        message: { mes: '生成的正文', is_user: false },
        recentContext: '前文',
      };
      expect(hasManualOptimizationReviewHandler()).toBe(false);
      await expect(notifyManualOptimizationReview(event)).resolves.toBe(false);

      const good = vi.fn();
      const bad = vi.fn(() => {
        throw new Error('review UI boom');
      });
      const offBad = onManualOptimizationReview(bad);
      const offGood = onManualOptimizationReview(good);
      expect(hasManualOptimizationReviewHandler()).toBe(true);

      await expect(notifyManualOptimizationReview(event)).resolves.toBe(true);
      expect(bad).toHaveBeenCalledTimes(1);
      expect(good).toHaveBeenCalledTimes(1);
      expect(good).toHaveBeenCalledWith(event);

      offBad();
      await notifyManualOptimizationReview(event);
      expect(bad).toHaveBeenCalledTimes(1);
      expect(good).toHaveBeenCalledTimes(2);

      offGood();
      await expect(notifyManualOptimizationReview(event)).resolves.toBe(false);
    } finally {
      await harness.runtime.dispose();
    }
  });
});

describe('W3-C continuation / vector / support facades', () => {
  afterEach(() => {
    unbindUiBridge();
    vi.restoreAllMocks();
  });

  it('continuation live facades: snapshot shape, session list, state subscription', async () => {
    const harness = await createBoundRuntime('cont-chat', 'char-A.png');
    try {
      const snapshot = getContinuationMaterialSnapshotLive();
      expect(snapshot).not.toBeNull();
      expect(snapshot?.materialCompletion).toBeTruthy();
      expect(Array.isArray(snapshot?.pendingFixes)).toBe(true);

      const seen: string[] = [];
      const unsubscribe = subscribeContinuationChangesLive(state => {
        seen.push(state.sessionId);
      });
      const session = harness.runtime.services.continuation.createSession({ chatId: 'cont-chat' });
      expect(seen).toContain(session.sessionId);
      const listed = listContinuationSessionsLive('cont-chat');
      expect(listed.some(s => s.sessionId === session.sessionId)).toBe(true);
      expect(listContinuationSessionsLive('other-chat')).toHaveLength(0);
      unsubscribe();
    } finally {
      await harness.runtime.dispose();
    }
  });

  it('vector temp-cache clear and destructive delete are separate facades', async () => {
    const harness = await createBoundRuntime('vec-chat', 'char-A.png');
    try {
      const clearSpy = vi.spyOn(harness.runtime.services.vector, 'clearScopeCache');
      expect(clearVectorTempCacheLive()).toBe(true);
      expect(clearSpy).toHaveBeenCalledWith(
        'vec-chat',
        harness.runtime.services.settings.getActiveIsolationCode(),
      );

      const vectorWithDelete = harness.runtime.services.vector as {
        deleteScopeIndex: (chatId: string, isolationKey: string) => Promise<boolean>;
      };
      const deleteSpy = vi.spyOn(vectorWithDelete, 'deleteScopeIndex').mockResolvedValue(true);
      await expect(deleteVectorIndexLive()).resolves.toBe(true);
      expect(deleteSpy).toHaveBeenCalledTimes(1);
    } finally {
      await harness.runtime.dispose();
    }
  });

  it('support target resolution never reports a dead preset as ready; test result shape carries reply', async () => {
    const harness = await createBoundRuntime();
    try {
      const missing = resolveSupportApiTargetLive({
        ...harness.runtime.services.supportAssistant.getSettings(),
        apiSource: 'preset',
        apiPresetName: 'definitely-missing-preset',
      });
      expect(missing.ok).toBe(false);

      const customEmpty = resolveSupportApiTargetLive({
        ...harness.runtime.services.supportAssistant.getSettings(),
        apiSource: 'custom',
        customApiConfig: {
          url: '',
          apiKey: '',
          model: '',
          customApiFormat: 'openai_compat',
          maxTokens: 1024,
          temperature: 0.7,
        },
      });
      expect(customEmpty.ok).toBe(false);

      getUiLogger().error('support-probe-error');
      const offline = collectRecentSupportOfflineErrors(3);
      expect(offline.length).toBeGreaterThanOrEqual(1);
      expect(offline[0]?.tag).toBe('运行日志');
      expect(offline[0]?.message).toContain('support-probe-error');

      const ok = buildSupportConnectionTestResult({ ok: true, elapsedMs: 12, model: 'm1', reply: '你好' });
      expect(ok.reply).toBe('你好');
      expect(ok.note).toBe('连接正常（12ms）');
      const failed = buildSupportConnectionTestResult({ ok: false, elapsedMs: 5, model: 'm1', error: 'boom' });
      expect(failed.ok).toBe(false);
      expect(failed.error).toBe('boom');
      expect(failed.reply).toBe('');
    } finally {
      await harness.runtime.dispose();
    }
  });
});

describe('W3-C checkpoint facades', () => {
  afterEach(() => {
    unbindUiBridge();
  });

  function makeSignedLegacyCheckpoint(
    tableSnapshot: Record<string, unknown>,
    templateSnapshot: { data: Record<string, unknown>; presetName: string },
    guideSnapshot: { data: Record<string, unknown> },
    createdAt = 1700000000000,
  ): Record<string, unknown> {
    const payload = {
      format: 'acu-table-checkpoint',
      version: 1,
      createdAt,
      source: { storageMode: 'sqlite' },
      tableSnapshot,
      templateSnapshot,
      guideSnapshot,
    };
    return {
      ...payload,
      integrity: { algorithm: 'fnv1a', payloadHash: computeCheckpointPayloadHash(payload) },
    };
  }

  it('parses signed legacy acu-table-checkpoint files; rejects bare catalogs, tampered hashes, and dangerous keys', () => {
    const sheet = createSheet();
    const blankSheet = createSheet({ content: [['row_id', 'Name']] });
    const legacy = parseTableCheckpointFile(makeSignedLegacyCheckpoint(
      { mate: { type: 'chatSheets', version: 1 }, sheet_test: sheet },
      { data: { mate: { type: 'chatSheets', version: 1 }, sheet_test: blankSheet }, presetName: 'LegacyPreset' },
      { data: { mate: { type: 'chatSheets', version: 1 }, sheet_test: blankSheet } },
    ));
    expect(legacy.format).toBe('udb_v3_checkpoint');
    expect(legacy.templateSnapshot.presetName).toBe('LegacyPreset');
    expect(Object.keys(legacy.catalog)).toContain('sheet_test');
    // W7-E #10: legacy guideSnapshot.data converts into a v3 meta guide
    // (blank: headers + config only, data rows are not seed rows).
    expect(legacy.guideSnapshot.guide).not.toBeNull();
    expect(legacy.guideSnapshot.guide?.version).toBe(1);
    expect(legacy.guideSnapshot.guide?.updatedAt).toBe(1700000000000);
    expect(legacy.guideSnapshot.guide?.sheets).toHaveLength(1);
    const guideSheet = legacy.guideSnapshot.guide?.sheets[0];
    expect(guideSheet?.sheetKey).toBe('sheet_test');
    expect(guideSheet?.uid).toBe('sheet_test');
    expect(guideSheet?.name).toBe('TestSheet');
    expect(guideSheet?.headers).toEqual(['row_id', 'Name']);
    expect(guideSheet?.ddl).toContain('CREATE TABLE test_sheet');
    expect(guideSheet?.seedRows).toBeUndefined();

    // P0-16: bare catalogs and tampered hashes must be rejected before any purge/restore.
    expect(() => parseTableCheckpointFile({ sheet_test: sheet })).toThrow();

    const dangerous: unknown = JSON.parse('{"catalog":{"sheet_test":{}},"__proto__":{"polluted":true}}');
    expect(() => parseTableCheckpointFile(dangerous)).toThrow(/危险键/);
    expect(() => parseTableCheckpointFile({ hello: 'world' })).toThrow();
    expect(() => parseTableCheckpointFile('not-an-object')).toThrow();
  });

  it('converts legacy guide variants: explicit _seedRows kept, missing/malformed integrity or guide rejected', () => {
    const sheet = createSheet();
    const blankSheet = createSheet({ content: [['row_id', 'Name']] });

    // Explicit legacy _seedRows survive as v3 seedRows; plain data rows do not.
    const withSeed = parseTableCheckpointFile(makeSignedLegacyCheckpoint(
      { mate: { type: 'chatSheets', version: 1 }, sheet_test: sheet },
      { data: { mate: { type: 'chatSheets', version: 1 }, sheet_test: blankSheet }, presetName: 'P' },
      {
        data: {
          mate: { type: 'chatSheets', version: 1 },
          sheet_test: { ...blankSheet, _seedRows: [['seed-1', 'SeedRow']] },
        },
      },
    ));
    expect(withSeed.guideSnapshot.guide?.sheets[0]?.seedRows).toEqual([['seed-1', 'SeedRow']]);
    expect(withSeed.guideSnapshot.guide?.mate).toMatchObject({ type: 'chatSheets' });

    // Missing source/integrity or malformed guide data fails loudly.
    expect(() => parseTableCheckpointFile({
      format: 'acu-table-checkpoint',
      version: 1,
      createdAt: 1700000000000,
      tableSnapshot: { sheet_test: sheet },
    })).toThrow();
    expect(() => parseTableCheckpointFile({
      catalog: { sheet_test: sheet },
      guideSnapshot: { data: { sheet_test: { name: 'NoContent' } } },
    })).toThrow();
    expect(() => parseTableCheckpointFile({
      catalog: { sheet_test: sheet },
      guideSnapshot: { data: 'not-a-catalog' },
    })).toThrow();
  });

  it('restoring a legacy checkpoint persists the converted blank guide into chat meta', async () => {
    const harness = await createBoundRuntime('ckpt-legacy-guide', 'char-A.png');
    try {
      const sheet = createSheet();
      const blankSheet = createSheet({ content: [['row_id', 'Name']] });
      const legacy = parseTableCheckpointFile(makeSignedLegacyCheckpoint(
        { mate: { type: 'chatSheets', version: 1 }, sheet_test: sheet },
        { data: { mate: { type: 'chatSheets', version: 1 }, sheet_test: blankSheet }, presetName: 'LegacyPreset' },
        { data: { mate: { type: 'chatSheets', version: 1 }, sheet_test: blankSheet } },
      ));
      const result = await restoreTableCheckpointFile(legacy);
      expect(result.guideRestored).toBe(true);
      expect(result.restoredSheets).toBe(1);

      const metaStore = new UdbChatMetaStore();
      const guide = metaStore.getSheetGuide(
        harness.chatMessages as unknown as ChatMessageRecord[],
        harness.runtime.services.settings.getActiveIsolationCode(),
      );
      expect(guide).not.toBeNull();
      expect(guide?.sheets).toHaveLength(1);
      expect(guide?.sheets[0]?.sheetKey).toBe('sheet_test');
      expect(guide?.sheets[0]?.headers).toEqual(['row_id', 'Name']);
      expect(guide?.sheets[0]?.seedRows).toBeUndefined();
    } finally {
      await harness.runtime.dispose();
    }
  });

  it('builds a full checkpoint (catalog + template + guide) and restores it after mutation', async () => {
    const harness = await createBoundRuntime('ckpt-chat', 'char-A.png');
    try {
      const table = harness.runtime.services.table;
      // Establish a single-sheet catalog (fresh chats auto-materialize default sheets per P0-02).
      await (table as unknown as { applyTemplateCatalog(c: unknown): Promise<unknown> }).applyTemplateCatalog({
        mate: { type: 'chatSheets', version: 1 },
        sheet_test: createSheet(),
      });

      const metaStore = new UdbChatMetaStore();
      const guide = {
        version: 1,
        updatedAt: 123,
        sheets: [{
          sheetKey: 'sheet_test',
          uid: 'sheet_test',
          name: 'TestSheet',
          headers: ['row_id', 'Name'],
        }],
      };
      expect(metaStore.setSheetGuide(
        harness.chatMessages as unknown as ChatMessageRecord[],
        harness.runtime.services.settings.getActiveIsolationCode(),
        guide,
      )).toBe(true);
      await harness.runtime.services.settings.withWrite(draft => {
        draft.profiles['']!.sections['chatTemplateOverrides'] = { 'ckpt-chat': 'PresetA' };
      });

      const built = buildTableCheckpoint();
      expect(built).not.toBeNull();
      expect(built?.templateSnapshot.chatOverridePresetName).toBe('PresetA');
      expect(built?.guideSnapshot.guide?.sheets).toHaveLength(1);
      expect(Object.keys(built?.catalog ?? {})).toContain('sheet_test');

      await table.upsertSheet('sheet_test', createSheet({
        name: 'MutatedSheet',
        content: [['row_id', 'Name'], ['1', 'Bob']],
      }));
      await harness.runtime.services.settings.withWrite(draft => {
        draft.profiles['']!.sections['chatTemplateOverrides'] = { 'ckpt-chat': 'PresetB' };
      });

      const result = await restoreTableCheckpointFile(built!);
      expect(result.restoredSheets).toBe(1);
      expect(result.templateRestored).toBe(true);
      expect(result.guideRestored).toBe(true);

      const catalog = table.getCatalog();
      const restoredSheet = catalog?.['sheet_test'] as TableSheet | undefined;
      expect(restoredSheet?.name).toBe('TestSheet');
      expect(readSectionFromSettings<Record<string, unknown>>('chatTemplateOverrides', {})).toMatchObject({
        'ckpt-chat': 'PresetA',
      });
    } finally {
      await harness.runtime.dispose();
    }
  });
});
