// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { NOOP_LOGGER } from '@core/contracts';
import type { TableCatalog } from '@core/table-model';
import { createUdbAppRuntime } from '@app/runtime';
import { DEFAULT_CONTENT_OPTIMIZATION_PROMPT_GROUP } from '@domain/optimization';
import {
  bindUiBridge,
  buildTableCheckpoint,
  getUiLogBuffer,
  replaceChronicleContentsIfUnchanged,
  unbindUiBridge,
} from '@ui-bridge';
import { usePlotPresetStore, getDefaultPlotRateValueForV2 } from '../../src/presentation-v2/stores/plot-preset-store';
import { useApiPresetStore } from '../../src/presentation-v2/stores/api-preset-store';
import {
  useDecisionRecallStore,
  formatDecisionRecallTestOutput_ACU,
} from '../../src/presentation-v2/stores/decision-recall-store';
import { useContentReplaceStore } from '../../src/presentation-v2/stores/content-replace-store';
import { useSupportAssistantStore } from '../../src/presentation-v2/stores/support-assistant-store';
import { useDevOptionsStore } from '../../src/presentation-v2/stores/dev-options-store';
import { useToastStore } from '../../src/presentation-v2/stores/toast-store';
import { useVisualizerStore } from '../../src/presentation-v2/stores/visualizer-store';
import {
  apiPresetFromDraft,
  createEmptyApiPresetDraft,
} from '../../src/presentation-v2/composables/useApiPresetManagement';
import { useDashboardPage } from '../../src/presentation-v2/composables/useDashboardPage';
import { useDataManagement } from '../../src/presentation-v2/composables/useDataManagement';
import { useVectorApiConfig } from '../../src/presentation-v2/composables/useVectorApiConfig';
import { useVectorIndexConfig } from '../../src/presentation-v2/composables/useVectorIndexConfig';
import { buildDebugExportPayload_ACU } from '../../src/presentation-v2/composables/useDebugPanel';
import { useVisualizerSave } from '../../src/presentation-v2/composables/visualizer/useVisualizerSave';

function createHostWindow(chatId = 'wave22-chat', chat: unknown[] = []): Record<string, unknown> {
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

const flush = () => new Promise(resolve => setTimeout(resolve, 10));

describe('Wave 2-2 regressions', () => {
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

  async function setupRuntime(chatId = 'wave22-chat', chat: unknown[] = []) {
    const win = createHostWindow(chatId, chat);
    const runtime = createUdbAppRuntime({
      getWindow: () => win,
      mountGlobalApi: false,
      logger: NOOP_LOGGER,
    });
    await runtime.start();
    bindUiBridge(runtime);
    activeRuntime = runtime;
    return runtime;
  }

  it('replaceChronicleContentsIfUnchanged uses batchUpdateRows and syncs worldbook/vector', async () => {
    const runtime = await setupRuntime('chron-chat');
    const catalog: TableCatalog = {
      mate: { type: 'chatSheets', version: 1 },
      sheet_chronicle: {
        uid: 'sheet_chronicle',
        name: '纪要表',
        orderNo: 0,
        content: [
          ['row_id', '编码索引', '纪要'],
          ['1', 'AM0001', '旧纪要一'],
          ['2', 'AM0002', '旧纪要二'],
        ],
        sourceData: {
          note: '',
          initNode: '',
          deleteNode: '',
          updateNode: '',
          insertNode: '',
          ddl: 'CREATE TABLE chronicle (row_id INTEGER PRIMARY KEY, code_index TEXT, chronicle_entry TEXT)',
        },
      } as never,
    };
    vi.spyOn(runtime.services.table, 'getCatalog').mockReturnValue(catalog);
    const batchSpy = vi.spyOn(runtime.services.table, 'batchUpdateRows').mockResolvedValue({} as never);
    const syncVecSpy = vi.spyOn(runtime.services.vector, 'syncChronicleIndex').mockResolvedValue({
      ok: true,
      indexedRows: 2,
      skippedRows: 0,
      pausedByRecall: false,
    } as never);

    await replaceChronicleContentsIfUnchanged(
      { chatKey: 'chron-chat', isolationKey: '', sheetKey: 'sheet_chronicle', column: '纪要' },
      [
        { id: '1', original: '旧纪要一', replacement: '新纪要一' },
        { id: '2', original: '旧纪要二', replacement: '新纪要二' },
      ],
    );

    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(batchSpy.mock.calls[0]?.[1]).toHaveLength(2);
    expect(syncVecSpy).toHaveBeenCalledTimes(1);
  });

  it('plot-preset-store honors globalMeta.plotEnabledGlobal, rateCuckold=1, legacy bindings, rollback, and featurePresetIds.plot', async () => {
    const runtime = await setupRuntime('plot-chat');
    expect(getDefaultPlotRateValueForV2('rateCuckold')).toBe(1);

    await runtime.services.settings.withWrite(draft => {
      draft.globalMeta.plotEnabledGlobal = true;
      draft.profiles['']!.sections['plotSettings'] = {
        enabled: false,
        promptPresets: [{ name: 'P1', plotTasks: [] }],
      };
      draft.profiles['']!.sections['plotPresetBindings'] = {
        'plot-chat': 'P1',
      };
    });

    const plotStore = usePlotPresetStore();
    plotStore.refreshFromSettings();
    expect(plotStore.enabled).toBe(true);
    expect(plotStore.activePresetName).toBe('P1');

    plotStore.setPageApiPreset('api-plot');
    await flush();
    expect(runtime.services.settings.getActiveProfile().featurePresetIds.plot).toBe('api-plot');

    const ok = await plotStore.setEnabled(false);
    expect(ok).toBe(true);
    expect(runtime.services.settings.getSnapshot().globalMeta.plotEnabledGlobal).toBe(false);
    expect((runtime.services.settings.getActiveProfile().sections['plotSettings'] as Record<string, unknown>)['enabled']).toBe(false);

    // Simulate settings write failure -> rollback + error toast
    vi.spyOn(runtime.services.settings, 'withWrite').mockResolvedValueOnce({
      ok: false,
      error: 'disk full',
    } as never);
    const toast = useToastStore();
    const errSpy = vi.spyOn(toast, 'error');
    const saved = await plotStore.setPendingDisguiseEnabled(true);
    expect(saved).toBe(false);
    expect(plotStore.pendingDisguiseEnabled).toBe(false);
    expect(errSpy).toHaveBeenCalled();
  });

  it('api-preset-store & useApiPresetManagement preserve empty promptPostProcessing, unlimited maxConcurrency, defaults, and underscore headers', async () => {
    const runtime = await setupRuntime('api-chat');
    const draft = createEmptyApiPresetDraft();
    expect(draft.streamingEnabled).toBe(false);
    expect(draft.max_tokens).toBe(60000);
    expect(draft.temperature).toBe(1);

    draft.name = 'CustomPreset';
    draft.url = 'https://example.com/v1';
    draft.model = 'gpt-test';
    draft.promptPostProcessing = '';
    draft.maxConcurrency = '';
    draft.uniqueSessionHeaderEnabled = true;
    draft.uniqueSessionHeaderName = 'x_custom_session';

    const converted = apiPresetFromDraft(draft);
    expect(converted.apiConfig.uniqueSessionHeaderName).toBe('x_custom_session');
    expect(converted.apiConfig.promptPostProcessing).toBe('');

    const store = useApiPresetStore();
    store.savePreset(converted);
    await flush();

    const stored = runtime.services.settings.listApiPresets().find(p => p.name === 'CustomPreset');
    expect(stored?.promptPostProcessing).toBe('');
    expect(stored?.maxConcurrency).toBe(0);
    expect(stored?.uniqueSessionHeaderName).toBe('x_custom_session');
  });

  it('decision-recall-store defaults to full scoring, fetches decisions endpoint, formats 1-5 labels, and passes cleaned recentMessages', async () => {
    const chat = [
      { is_user: true, is_system: false, mes: 'hello' },
      { is_user: false, is_system: false, mes: '<thinking>secret</thinking>林风前往北城。' },
      { is_user: false, is_system: false, mes: '<UpdateVariable>skip</UpdateVariable>遇见苏晚。' },
    ];
    const runtime = await setupRuntime('recall-chat', chat);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: 'jev-1', name: 'Jev 1' }] }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const store = useDecisionRecallStore();
    expect(store.settings.scoringContent).toBe('full');

    store.patch({ engine: 'model', provider: 'openrouter' });
    await store.loadModels();
    expect(fetchMock).toHaveBeenCalledWith(
      'https://openrouter.ai/api/v1/models?output_modalities=decisions',
      expect.objectContaining({ credentials: 'omit', redirect: 'error' }),
    );

    const runRecallSpy = vi.spyOn(runtime.services.recall, 'runRecall').mockResolvedValue({
      status: 'ok',
      engine: 'model',
      selected: [
        {
          row: {
            rowIndex: 0,
            rowId: 'r1',
            indexCode: 'AM0001',
            summary: '关键事件',
            chronicle: '',
            dialogue: '',
            recallTags: '',
            timeSpan: '',
            location: '',
          },
          score: 4.1,
          pinned: false,
          reasons: [],
        },
      ],
      codes: ['AM0001'],
      formattedBlock: '',
      durationMs: 10,
    });

    store.setTestInput('接下来去哪里');
    await store.runTest();
    const callArgs = runRecallSpy.mock.calls[0]?.[0];
    expect(callArgs?.recentMessages).toEqual(['林风前往北城。', '遇见苏晚。']);

    const formatted = formatDecisionRecallTestOutput_ACU({
      status: 'ok',
      candidateCount: 1,
      batchCount: 1,
      selected: [{ row: { rowId: 'r1', indexCode: 'AM0001', summary: 'test' } }],
      scored: [{ row: { rowId: 'r1', indexCode: 'AM0001', summary: 'test' }, score: 4.0 }],
    });
    expect(formatted).toContain('较相关');
  });

  it('content-replace-store uses domain default prompts, aligned gate defaults, and fetch timeout/security options', async () => {
    await setupRuntime('cr-chat');
    const store = useContentReplaceStore();
    store.refreshFromSettings();
    expect(store.decisionGate.model).toBe('~typesafe/jev-latest');
    expect(store.decisionGate.siliconflowModel).toBe('SemIf');
    expect(store.decisionGate.threshold).toBe(50);
    expect(store.promptGroup.length).toBe(DEFAULT_CONTENT_OPTIMIZATION_PROMPT_GROUP.length);

    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        answers: { quality: { choice: '好', probabilities: { 好: 0.9, 不好: 0.1 } } },
      }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    store.setDecisionGate({ apiKey: 'sk-test-123' });
    store.setString('testInput', '这是一段足够长用于测试决策门控的正文。');
    await store.runDecisionTest();

    expect(fetchMock).toHaveBeenCalledWith(
      'https://openrouter.ai/api/alpha/decisions',
      expect.objectContaining({
        credentials: 'omit',
        redirect: 'error',
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('support-assistant-store forwards sendChannel/customApiFormat and dev-options-store toggles warn capture', async () => {
    const runtime = await setupRuntime('sup-chat');
    const testSpy = vi.spyOn(runtime.services.ai, 'testConnection').mockResolvedValue({
      ok: true,
      latencyMs: 12,
      model: 'claude-test',
    });

    const sup = useSupportAssistantStore();
    sup.updateSettings({ apiSource: 'custom' });
    sup.updateCustomApiConfig({
      url: 'https://example.com',
      model: 'claude-test',
      sendChannel: 'direct',
      customApiFormat: 'claude_messages',
    });
    await sup.testConnection();
    const testedPreset = testSpy.mock.calls[0]?.[0];
    expect(testedPreset?.sendChannel).toBe('direct');
    expect(testedPreset?.customApiFormat).toBe('claude_messages');

    const dev = useDevOptionsStore();
    const buf = getUiLogBuffer();
    dev.setWarnLogEnabled(false);
    expect(buf.isWarnCaptureEnabled()).toBe(false);
    dev.setWarnLogEnabled(true);
    expect(buf.isWarnCaptureEnabled()).toBe(true);
  });

  it('useDashboardPage calls transitionFlightMode and syncs vectorMemoryConfigGlobal.enabled', async () => {
    const runtime = await setupRuntime('dash-chat');
    vi.spyOn(runtime.services.table, 'transitionFlightMode').mockResolvedValue({
      ok: false,
      state: runtime.services.table.getFlightModeState(),
      reason: 'too_many_visible_chronicle_rows',
      visibleCount: 22,
    });

    const dashboard = useDashboardPage();
    const res = await dashboard.setFlightMode(true);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('too_many_visible_chronicle_rows');

    await dashboard.setToggle('summaryVectorIndexModeEnabled', true);
    const vecGlobal = runtime.services.settings.getSnapshot().globalMeta.vectorMemoryConfigGlobal as Record<string, unknown>;
    expect(vecGlobal?.['enabled']).toBe(true);
  });

  it('useDataManagement fills checkpoint source.storageMode and dual-writes retainRecentLayers', async () => {
    const runtime = await setupRuntime('dm-chat');
    const dm = useDataManagement();
    // P0-16: bare sheet JSON without valid checkpoint format/integrity must be rejected.
    const bareFile = new File(
      [JSON.stringify({ sheet_a: { uid: 'sheet_a', name: 'A', content: [['row_id', 'x']] } })],
      'bare.json',
      { type: 'application/json' },
    );
    expect(await dm.parseTableCheckpoint(bareFile)).toBeNull();

    // A properly built & signed checkpoint parses cleanly with storageMode='sqlite'.
    const built = buildTableCheckpoint();
    expect(built).not.toBeNull();
    const signedFile = new File([JSON.stringify(built)], 'cp.json', { type: 'application/json' });
    const parsed = await dm.parseTableCheckpoint(signedFile);
    expect(parsed?.source.storageMode).toBe('sqlite');

    dm.setRetainRecentLayers(42);
    await flush();
    const sections = runtime.services.settings.getActiveProfile().sections;
    expect(sections['retainRecentLayers']).toBe(42);
    expect((sections['dataManagement'] as Record<string, unknown>)['retainRecentLayers']).toBe(42);
  });

  it('useVectorApiConfig syncs rerankEnabled and useVectorIndexConfig.deleteCurrentIndex calls deleteScopeIndex', async () => {
    const runtime = await setupRuntime('vec-chat');
    const apiCfg = useVectorApiConfig();
    apiCfg.form.embeddingEndpoint = 'https://api.example.com/v1/embeddings';
    apiCfg.form.embeddingModel = 'text-embed';
    apiCfg.form.rerankEndpoint = 'https://api.example.com/v1/rerank';
    apiCfg.form.rerankModel = 'rerank-1';
    expect(apiCfg.save()).toBe(true);
    await flush();
    expect((runtime.services.settings.getSnapshot().globalMeta.vectorMemoryConfigGlobal as Record<string, unknown>)['rerankEnabled']).toBe(true);

    apiCfg.form.rerankEndpoint = '';
    apiCfg.form.rerankModel = '';
    expect(apiCfg.save()).toBe(true);
    await flush();
    expect((runtime.services.settings.getSnapshot().globalMeta.vectorMemoryConfigGlobal as Record<string, unknown>)['rerankEnabled']).toBe(false);

    const deleteSpy = vi.spyOn(runtime.services.vector, 'deleteScopeIndex').mockResolvedValue(true);
    const idxCfg = useVectorIndexConfig();
    await idxCfg.deleteCurrentIndex();
    expect(deleteSpy).toHaveBeenCalledWith('vec-chat', '');
  });

  it('useDebugPanel reads real formFillPromptLength, nonPrefillSupport, and worldbookSource', async () => {
    const runtime = await setupRuntime('dbg-chat');
    await runtime.services.settings.withWrite(draft => {
      draft.profiles['']!.apiPresets = [
        {
          id: 'p1',
          name: 'P1',
          protocol: 'openai',
          endpoint: 'https://api.example.com/v1',
          apiKey: 'sk-secret',
          model: 'm1',
          stream: false,
          reasoningEffort: 'medium',
          temperature: 1,
          maxTokens: 4000,
          contextLimitTokens: 0,
          maxConcurrency: 0,
          rateLimitRpm: 0,
          customHeaders: {},
          extraPrompts: { scopeGuardTargets: [], safetyReviewTargets: [] },
          nonPrefillSupport: true,
        },
      ];
      draft.profiles['']!.activeApiPresetId = 'p1';
      draft.profiles['']!.sections['charCardPrompt'] = 'abcdef';
      draft.profiles['']!.sections['worldbookConfig'] = { source: 'manual' };
    });

    const fullPayload = buildDebugExportPayload_ACU([]) as unknown as {
      env: { formFillPromptLength: number; nonPrefillSupport: boolean; worldbookSource: string };
    };
    expect(fullPayload.env.formFillPromptLength).toBe(6);
    expect(fullPayload.env.nonPrefillSupport).toBe(true);
  });

  it('useVisualizerSave confirms destructive column removal and aborts when cancelled', async () => {
    const runtime = await setupRuntime('viz-chat');
    const upsertSpy = vi.spyOn(runtime.services.table, 'upsertSheet').mockResolvedValue({} as never);
    const viz = useVisualizerStore();
    viz.loadSnapshot(
      {
        mate: { type: 'chatSheets', version: 1 },
        sheet_a: {
          uid: 'sheet_a',
          name: '角色表',
          orderNo: 0,
          content: [
            ['row_id', '姓名', '秘密'],
            ['1', '林风', '重要数据'],
          ],
        },
      },
      ['sheet_a'],
      'viz-chat::',
    );
    // Drop the non-empty column "秘密"
    viz.tempData!['sheet_a'].content = [
      ['row_id', '姓名'],
      ['1', '林风'],
    ];

    const confirmSpy = vi.fn().mockResolvedValue(false);
    const saver = useVisualizerSave({ confirmDestructiveSchemaChange: confirmSpy });
    const ok = await saver.saveDataToCurrentMessage();

    expect(ok).toBe(false);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy.mock.calls[0]?.[0].sheets[0].droppedColumns[0].displayHeader).toBe('秘密');
    expect(upsertSpy).not.toHaveBeenCalled();
  });
});
