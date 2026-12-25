// @vitest-environment jsdom
/**
 * W4-D regressions: content-replace key isolation + decision-test protocol,
 * manual Diff review wiring, save-failure propagation/rollback, cross-chat
 * re-optimize guard, decision-recall test-recall passthrough + detail
 * formatting, and token-savings async save + preset id/name canonicalization.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { NOOP_LOGGER } from '../../src/core/contracts';
import { createUdbAppRuntime } from '../../src/app/runtime';
import {
  bindUiBridge,
  readTokenSavingsSettingsLive,
  unbindUiBridge,
} from '../../src/ui-bridge';
import {
  buildManualOptimizationDiffMessage_ACU,
  installManualOptimizationReviewHandlerAtBoot_ACU,
  useContentReplaceStore,
} from '../../src/presentation-v2/stores/content-replace-store';
import { useDialogStore } from '../../src/presentation-v2/stores/dialog-store';
import {
  setContentReplaceEnabledBySettingsAsync,
  isContentReplaceEnabledBySettings,
} from '../../src/presentation-v2/stores/content-replace-gate';
import {
  formatDecisionRecallTestOutput_ACU,
  useDecisionRecallStore,
} from '../../src/presentation-v2/stores/decision-recall-store';
import { useToastStore } from '../../src/presentation-v2/stores/toast-store';
import {
  canonicalTokenSavingsPresetName,
  updateTokenSavingsSettingsAsync_UB,
} from '../../src/presentation-v3/composables/token-savings-settings';

function createHostWindow(chatId = 'w4d-chat', chat: unknown[] = []): Record<string, unknown> {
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

describe('W4-D content replace / token savings / decision recall UI', () => {
  let activeRuntime: Awaited<ReturnType<typeof createUdbAppRuntime>> | null = null;

  beforeEach(() => {
    setActivePinia(createPinia());
    try { localStorage.clear(); } catch { /* jsdom always provides it */ }
    useDialogStore().__resetForTests();
  });

  afterEach(async () => {
    useDialogStore().__resetForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    unbindUiBridge();
    if (activeRuntime) {
      await activeRuntime.dispose();
      activeRuntime = null;
    }
    setActivePinia(createPinia());
  });

  async function setupRuntime(chatId = 'w4d-chat', chat: unknown[] = []) {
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

  function failNextWrite(runtime: Awaited<ReturnType<typeof createUdbAppRuntime>>): void {
    vi.spyOn(runtime.services.settings, 'withWrite').mockResolvedValueOnce({
      ok: false,
      error: 'disk full',
    } as never);
  }

  describe('P0-B4 decision key isolation + decision-test protocol', () => {
    it('siliconflow with empty SF key never falls back to the OpenRouter key', async () => {
      await setupRuntime();
      const store = useContentReplaceStore();
      store.refreshFromSettings();
      const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
      vi.stubGlobal('fetch', fetchMock);
      await store.setDecisionGate({ provider: 'siliconflow', apiKey: 'sk-or-secret', siliconflowApiKey: '' });
      store.setString('testInput', '这是一段足够长用于判定测试的正文内容。');
      await store.runDecisionTest();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(store.message?.text).toContain('硅基流动');
    });

    it('siliconflow test sends SF key with legacy state/instructions/criteria body and tag filtering', async () => {
      await setupRuntime();
      const store = useContentReplaceStore();
      store.refreshFromSettings();
      let capturedBody: Record<string, unknown> | null = null;
      let capturedInit: Record<string, unknown> | null = null;
      const fetchMock = vi.fn(async (_url: string, init?: Record<string, unknown>) => {
        capturedBody = JSON.parse(String(init?.['body'] ?? '{}')) as Record<string, unknown>;
        capturedInit = init ?? null;
        return {
          ok: true,
          status: 200,
          json: async () => ({ answers: { quality: { choice: '好', probabilities: { '好': 0.9, '不好': 0.1 } } } }),
        };
      });
      vi.stubGlobal('fetch', fetchMock);
      await store.setDecisionGate({ provider: 'siliconflow', apiKey: 'sk-or-secret', siliconflowApiKey: 'sk-sf-key', siliconflowModel: 'SemIf' });
      store.excludeTags = 'think';
      store.setString('testInput', '<think>SECRET_BLOCK</think>这是足够长的正文内容用于判定测试。');
      await store.runDecisionTest();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const headers = (capturedInit?.['headers'] ?? {}) as Record<string, string>;
      expect(headers['Authorization']).toBe('Bearer sk-sf-key');
      expect(capturedBody?.['state']).toContain('这是足够长的正文内容');
      expect(String(capturedBody?.['state'] ?? '')).not.toContain('SECRET_BLOCK');
      expect(capturedBody?.['input']).toBeUndefined();
      const quality = ((capturedBody?.['questions'] as Record<string, unknown>)?.['quality'] ?? {}) as Record<string, unknown>;
      expect(quality['instructions']).toBe('这篇文章写得好不好？');
      expect(quality['criteria']).toMatchObject({ '好': '这篇文章写得好', '不好': '这篇文章写得不好' });
      expect(store.testOutput).toContain('会替换');
    });

    it('openrouter decision model list marks free models and keeps decision-capable ones', async () => {
      await setupRuntime();
      const store = useContentReplaceStore();
      store.refreshFromSettings();
      vi.stubGlobal('fetch', vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: 'free-model', name: 'Free Model', architecture: { output_modalities: ['decisions'] }, pricing: { prompt: '0', completion: '0' } },
            { id: 'paid-model', name: 'Paid Model', architecture: { output_modalities: ['decisions'] }, pricing: { prompt: '0.1', completion: '0' } },
            { id: 'chat-model', name: 'Chat Model', architecture: { output_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' } },
          ],
        }),
      })));
      await store.loadDecisionModels();
      expect(store.decisionModels.map(m => m.id)).toEqual(['free-model', 'paid-model']);
      expect(store.decisionModels[0]?.free).toBe(true);
      expect(store.decisionModels[0]?.name).toBe('Free Model');
      expect(store.decisionModels[1]?.free).toBe(false);
    });
  });

  describe('P0-G1 manual Diff review', () => {
    it('builds diff message only when showDiff is on', () => {
      const shown = buildManualOptimizationDiffMessage_ACU('原始正文', '优化正文', true);
      expect(shown).toContain('原始正文');
      expect(shown).toContain('优化正文');
      const hidden = buildManualOptimizationDiffMessage_ACU('原始正文', '优化正文', false);
      expect(hidden).not.toContain('原始正文');
      expect(hidden).not.toContain('优化正文');
    });

    it('approve returns the reviewed content; cancel returns cancel', async () => {
      await setupRuntime();
      const store = useContentReplaceStore();
      store.refreshFromSettings();
      const dialog = useDialogStore();
      const event = {
        floorIndex: 3,
        message: { mes: '原始正文' },
        recentContext: '',
        showDiff: true,
        originalContent: '原始正文',
        runOptimization: async () => '优化后正文',
      };
      const pending = store.handleManualOptimizationReview(event as never);
      await flush();
      expect(dialog.active?.kind).toBe('choice');
      expect(dialog.active?.message).toContain('原始正文');
      expect(dialog.active?.message).toContain('优化后正文');
      dialog.submitActive('apply');
      await expect(pending).resolves.toEqual({ action: 'apply', content: '优化后正文' });

      const pending2 = store.handleManualOptimizationReview(event as never);
      await flush();
      dialog.cancelActive();
      await expect(pending2).resolves.toBe('cancel');
    });

    it('no-change optimization skips without opening a dialog', async () => {
      await setupRuntime();
      const store = useContentReplaceStore();
      store.refreshFromSettings();
      const dialog = useDialogStore();
      const result = await store.handleManualOptimizationReview({
        floorIndex: 1,
        message: { mes: '一样' },
        recentContext: '',
        originalContent: '一样',
        runOptimization: async () => '一样',
      } as never);
      expect(result).toBe('skip');
      expect(dialog.active).toBeNull();
    });

    it('install registers on the runtime setter and dispose unregisters', async () => {
      const runtime = await setupRuntime();
      const store = useContentReplaceStore();
      const spy = vi.spyOn(runtime, 'setManualOptimizationReviewHandler');
      const dispose = store.installManualOptimizationReviewHandler();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(typeof spy.mock.calls[0]?.[0]).toBe('function');
      // Idempotent per runtime: second install does not re-register.
      store.installManualOptimizationReviewHandler();
      expect(spy).toHaveBeenCalledTimes(1);
      dispose();
      expect(spy.mock.calls.at(-1)?.[0]).toBeNull();
    });

    it('W7-E boot helper registers the handler without visiting ContentReplacePage and routes reviews to the dialog', async () => {
      const runtime = await setupRuntime();
      const spy = vi.spyOn(runtime, 'setManualOptimizationReviewHandler');
      const dialog = useDialogStore();
      // This is the exact call root mount (mount.ts / App.vue) makes at
      // startup; ContentReplacePage is never mounted in this test.
      const dispose = installManualOptimizationReviewHandlerAtBoot_ACU();
      expect(spy).toHaveBeenCalledTimes(1);
      const handler = spy.mock.calls[0]?.[0] as
        | ((event: unknown) => Promise<unknown>)
        | null
        | undefined;
      expect(typeof handler).toBe('function');
      // Idempotent: a second boot install (App.vue onMounted after
      // mount.ts) must not register again.
      installManualOptimizationReviewHandlerAtBoot_ACU();
      expect(spy).toHaveBeenCalledTimes(1);

      const pending = (handler as (event: unknown) => Promise<unknown>)({
        floorIndex: 2,
        message: { mes: '原始正文' },
        recentContext: '',
        showDiff: true,
        originalContent: '原始正文',
        runOptimization: async () => '优化后正文',
      });
      await flush();
      expect(dialog.active?.kind).toBe('choice');
      expect(dialog.active?.message).toContain('优化后正文');
      dialog.submitActive('apply');
      await expect(pending).resolves.toEqual({ action: 'apply', content: '优化后正文' });

      dispose();
      expect(spy.mock.calls.at(-1)?.[0]).toBeNull();
    });

    it('W7-E root sources wire boot registration in mount.ts and App.vue script only', async () => {
      const { readFileSync } = await import('node:fs');
      const { resolve } = await import('node:path');
      const mountSrc = readFileSync(
        resolve(process.cwd(), 'src/presentation-v2/bootstrap/mount.ts'),
        'utf8',
      );
      const appSrc = readFileSync(
        resolve(process.cwd(), 'src/presentation-v3/App.vue'),
        'utf8',
      );
      expect(mountSrc).toContain('installManualOptimizationReviewHandlerAtBoot_ACU(pinia)');
      const scriptStart = appSrc.indexOf('<script setup');
      const scriptEnd = appSrc.indexOf('</script>');
      expect(scriptStart).toBeGreaterThanOrEqual(0);
      expect(scriptEnd).toBeGreaterThan(scriptStart);
      const script = appSrc.slice(scriptStart, scriptEnd);
      expect(script).toContain('useContentReplaceStore().installManualOptimizationReviewHandler()');
      const template = appSrc.slice(0, scriptStart);
      expect(template).not.toContain('installManualOptimizationReviewHandler');
    });

    it('W7-E root mount registers the manual review handler without opening ContentReplacePage', { timeout: 60000 }, async () => {
      const { mountV3, flush: harnessFlush } = await import('../presentation-v3/v3-harness');
      let registerSpy: ReturnType<typeof vi.spyOn> | null = null;
      const mounted = await mountV3({
        onRuntimeReady: runtime => {
          // The harness `createUdbApp` wrapper omits the runtime-level
          // setter, so the store registers via the event-router setter.
          const eventRouter = runtime.services.eventRouter as unknown as {
            setManualOptimizationReviewHandler: (handler: unknown) => void;
          };
          registerSpy = vi.spyOn(eventRouter, 'setManualOptimizationReviewHandler');
        },
      });
      try {
        await harnessFlush(6);
        expect(registerSpy).not.toBeNull();
        expect(registerSpy).toHaveBeenCalled();
        expect(typeof registerSpy?.mock.calls[0]?.[0]).toBe('function');
        // Root mount lands on the dashboard — the content-replace page was
        // never opened, yet the handler is already registered.
        expect(mounted.router.activePageId).toBe('dashboard');
      } finally {
        mounted.mount.__resetAcuV2MountForTests();
        await mounted.disposeRuntime();
      }
    });
  });

  describe('save failure propagation', () => {
    it('content prompt save failure returns false, keeps error message, and does not persist', async () => {
      const runtime = await setupRuntime();
      const store = useContentReplaceStore();
      store.refreshFromSettings();
      store.updatePromptSegment(0, { content: '新提示词 $CONTENT' });
      failNextWrite(runtime);
      const saved = await store.savePromptGroup();
      expect(saved).toBe(false);
      expect(store.message?.kind).toBe('error');
      const section = runtime.services.settings.getActiveProfile().sections['contentOptimizationSettings'] as Record<string, unknown> | undefined;
      const persistedGroup = section?.['promptGroup'] as Array<{ content?: string }> | undefined;
      expect(persistedGroup?.[0]?.content).not.toBe('新提示词 $CONTENT');
    });

    it('decision-recall patch failure rolls back settings and reports false', async () => {
      const runtime = await setupRuntime();
      const store = useDecisionRecallStore();
      store.refreshFromSettings();
      const before = store.settings.provider;
      failNextWrite(runtime);
      const ok = await store.patch({ provider: 'openrouter' });
      expect(ok).toBe(false);
      expect(store.settings.provider).toBe(before);
    });

    it('decision-recall patch success persists', async () => {
      const runtime = await setupRuntime();
      const store = useDecisionRecallStore();
      store.refreshFromSettings();
      const ok = await store.patch({ provider: 'openrouter' });
      expect(ok).toBe(true);
      await flush();
      const section = runtime.services.settings.getActiveProfile().sections['decisionRecallSettings'] as Record<string, unknown>;
      expect(section['provider']).toBe('openrouter');
    });

    it('token-savings async update propagates failure and success honestly', async () => {
      const runtime = await setupRuntime();
      const before = readTokenSavingsSettingsLive().concurrency;
      failNextWrite(runtime);
      const failed = await updateTokenSavingsSettingsAsync_UB({ concurrency: before + 5 });
      expect(failed.ok).toBe(false);
      expect(readTokenSavingsSettingsLive().concurrency).toBe(before);
      const succeeded = await updateTokenSavingsSettingsAsync_UB({ concurrency: before + 2 });
      expect(succeeded.ok).toBe(true);
      expect(readTokenSavingsSettingsLive().concurrency).toBe(before + 2);
    });

    it('content-replace gate async setter rolls back on failure', async () => {
      const runtime = await setupRuntime();
      failNextWrite(runtime);
      const failedResult = await setContentReplaceEnabledBySettingsAsync(true);
      expect(failedResult).toBe(false);
      expect(isContentReplaceEnabledBySettings()).toBe(false);
      const okResult = await setContentReplaceEnabledBySettingsAsync(true);
      expect(okResult).toBe(true);
      await flush();
      expect(isContentReplaceEnabledBySettings()).toBe(true);
    });
  });

  describe('api preset id/name canonicalization', () => {
    it('stored preset id resolves to canonical name in content-replace store', async () => {
      const runtime = await setupRuntime();
      await runtime.services.settings.withWrite(draft => {
        const profile = draft.profiles['']!;
        profile.sections['apiPresets'] = [{ id: 'preset_fast', name: 'fast' }];
        profile.sections['contentOptimizationSettings'] = { apiPreset: 'preset_fast' };
      });
      const store = useContentReplaceStore();
      store.refreshFromSettings();
      expect(store.apiPreset).toBe('fast');
      expect(store.apiPresetNames).toEqual(['fast']);
    });

    it('canonicalTokenSavingsPresetName matches by id and by name', () => {
      const refs = [{ id: 'preset_fast', name: 'fast' }, { id: 'preset_slow', name: 'slow' }];
      expect(canonicalTokenSavingsPresetName('preset_fast', refs)).toBe('fast');
      expect(canonicalTokenSavingsPresetName('fast', refs)).toBe('fast');
      expect(canonicalTokenSavingsPresetName('gone', refs)).toBe('gone');
      expect(canonicalTokenSavingsPresetName('', refs)).toBe('');
      expect(canonicalTokenSavingsPresetName(undefined, refs)).toBe('');
    });
  });

  describe('cross-chat re-optimize guard', () => {
    it('reoptimize refuses a floor recorded in another chat', async () => {
      const runtime = await setupRuntime('chat-a', [
        { is_user: false, is_system: false, mes: '已优化正文' },
      ]);
      const optimizeSpy = vi.spyOn(runtime.services.optimization, 'optimizeContent');
      const store = useContentReplaceStore();
      store.refreshFromSettings();
      store.enabled = true;
      store.lastOptimizedMessageIndex = 0;
      store.lastOptimizedChatId = 'chat-other';
      await store.reoptimizeLatest();
      expect(optimizeSpy).not.toHaveBeenCalled();
      expect(store.message?.text).toContain('已切换聊天');
      expect(store.lastOptimizedMessageIndex).toBe(-1);
    });

    it('optimize-current with no applied change skips writeback', async () => {
      const runtime = await setupRuntime('chat-a', [
        { is_user: false, is_system: false, mes: '原文正文' },
      ]);
      vi.spyOn(runtime.services.optimization, 'optimizeContent').mockResolvedValue({
        status: 'ok',
        originalContent: '原文正文',
        candidates: [],
        selectedContent: '原文正文',
      } as never);
      const setSpy = vi.spyOn(runtime.services.host, 'setChatMessages').mockResolvedValue(true as never);
      const store = useContentReplaceStore();
      store.refreshFromSettings();
      store.enabled = true;
      await store.optimizeCurrentContent();
      await flush();
      expect(setSpy).not.toHaveBeenCalled();
      expect(store.lastOptimizedMessageIndex).toBe(0);
      expect(store.lastOptimizedChatId).toBe('chat-a');
    });
  });

  describe('P0-F6 decision recall test-recall', () => {
    it('passes openrouter provider (not default_preset) with character worldbook config and surfaces detail', async () => {
      const runtime = await setupRuntime('recall-chat', []);
      await runtime.services.settings.withWrite(draft => {
        const profile = draft.profiles['']!;
        profile.sections['characterSettings'] = {
          __default__: {
            decisionRecallWorldbookConfig: {
              source: 'manual',
              manualSelection: ['Lore'],
              enabledEntries: { Lore: [7] },
            },
          },
        };
      });
      const row = (rowId: string, indexCode: string, summary: string) => ({
        rowIndex: 0, rowId, indexCode, summary, chronicle: '', dialogue: '', recallTags: '', timeSpan: '', location: '',
      });
      const runSpy = vi.spyOn(runtime.services.recall, 'runRecall').mockResolvedValue({
        status: 'ok',
        engine: 'model',
        selected: [
          { row: row('r1', 'AM0001', '关键事件'), score: 4.1, pinned: false, reasons: [] },
          { row: row('r2', 'AM0002', '未打分的条目'), score: 5, pinned: false, reasons: [] },
          { row: row('r3', 'AM0003', '固定条目'), score: 0, pinned: true, reasons: ['最新固定'] },
        ],
        codes: ['AM0001', 'AM0002', 'AM0003'],
        formattedBlock: '',
        durationMs: 10,
        candidateSource: 'all',
        candidateCount: 9,
        scored: [{ row: row('r1', 'AM0001', '关键事件'), score: 4.1, pinned: false, reasons: [] }],
        unscored: [{ row: row('r2', 'AM0002', '未打分的条目'), score: 5, pinned: false, reasons: [] }],
        fixed: [{ row: row('r3', 'AM0003', '固定条目'), score: 0, pinned: true, reasons: ['最新固定'] }],
        batchCount: 2,
        failedBatchCount: 1,
        failedRunCount: 0,
        worldbookChars: 42,
        missingKey: false,
        warning: '决策召回有 1/2 组打分失败，已跳过这些组，从其余纪要里选取。',
        errors: [],
      } as never);

      const store = useDecisionRecallStore();
      store.refreshFromSettings();
      await store.patch({ provider: 'openrouter', openrouterApiKey: 'sk-or-test', contextAiFloors: 0 });
      store.setTestInput('接下来去哪里');
      await store.runTest();

      const callArgs = runSpy.mock.calls[0]?.[0] as unknown as {
        settingsOverride?: Record<string, unknown>;
      };
      expect(callArgs.settingsOverride?.['provider']).toBe('openrouter');
      expect(callArgs.settingsOverride?.['providerRaw']).toBe('openrouter');
      expect(callArgs.settingsOverride?.['decisionRecallWorldbookConfig']).toMatchObject({
        source: 'manual',
        manualSelection: ['Lore'],
        enabledEntries: { Lore: [7] },
      });
      expect(store.testOutput).toContain('候选 9 条');
      expect(store.testOutput).toContain('分 2 组打分');
      expect(store.testOutput).toContain('失败 1 组');
      expect(store.testOutput).toContain('附带世界书 42 字');
      expect(store.testOutput).toContain('1/2 组打分失败');
      expect(store.testOutput).toContain('未打分');
      expect(store.testOutput).toContain('固定');
      expect(useToastStore).toBeTypeOf('function');
    });

    it('formatter labels local pinned rows as 近期固定 and surfaces missing-key notes', () => {
      const local = formatDecisionRecallTestOutput_ACU({
        status: 'ok',
        candidateSource: 'local',
        candidateCount: 4,
        selected: [{ row: { rowId: 'r1', indexCode: 'AM0001', summary: '固定纪要' } }],
        fixed: [{ rowId: 'r1' }],
        scored: [{ row: { rowId: 'r1', indexCode: 'AM0001', summary: '固定纪要' }, score: 0, reasons: ['最新固定'], pinned: true }],
      });
      expect(local).toContain('近期固定');
      expect(local).not.toContain('0.00 分');

      const missing = formatDecisionRecallTestOutput_ACU({
        status: 'ok',
        candidateSource: 'all',
        candidateCount: 3,
        batchCount: 0,
        missingKey: true,
        selected: [{ row: { rowId: 'r9', indexCode: 'AM0009', summary: '最新一条' } }],
        fixed: [{ rowId: 'r9' }],
        scored: [],
      });
      expect(missing).toContain('还没填');
      expect(missing).toContain('未打分'.length > 0 ? '固定' : '');

      const skipped = formatDecisionRecallTestOutput_ACU({
        status: 'skipped',
        error: '纪要表还没有纪要。',
      });
      expect(skipped).toContain('原样发送');
    });

    it('openrouter model list marks free models', async () => {
      await setupRuntime();
      vi.stubGlobal('fetch', vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: 'free-one', name: 'Free One', architecture: { output_modalities: ['decisions'] }, pricing: { prompt: '0', completion: '0' } },
            { id: 'paid-one', name: 'Paid One', architecture: { output_modalities: ['decisions'] }, pricing: { prompt: '0.2', completion: '0' } },
          ],
        }),
      })));
      const store = useDecisionRecallStore();
      store.refreshFromSettings();
      await store.patch({ provider: 'openrouter' });
      await store.loadModels();
      expect(store.openrouterModels.map(m => m.id)).toEqual(['free-one', 'paid-one']);
      expect(store.openrouterModels[0]?.free).toBe(true);
      expect(store.openrouterModels[1]?.free).toBe(false);
    });
  });
});
