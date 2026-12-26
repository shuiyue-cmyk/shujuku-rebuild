// @vitest-environment jsdom
/**
 * W11-E: TB-05 applied-review dialog, TB-07 manual re-optimize/per-loop +
 * full (untruncated) diff, TB-08 persisted-extra rediscovery/fallback.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { NOOP_LOGGER } from '../../src/core/contracts';
import { createUdbAppRuntime } from '../../src/app/runtime';
import { bindUiBridge, unbindUiBridge } from '../../src/ui-bridge';
import {
  buildManualOptimizationDiffMessage_ACU,
  buildOptimizationResultReviewMessage_ACU,
  useContentReplaceStore,
} from '../../src/presentation-v2/stores/content-replace-store';
import { useDialogStore } from '../../src/presentation-v2/stores/dialog-store';

function createHostWindow(chatId = 'w11e-chat', chat: unknown[] = []): Record<string, unknown> {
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

describe('W11-E content-replace store', () => {
  let activeRuntime: Awaited<ReturnType<typeof createUdbAppRuntime>> | null = null;

  beforeEach(() => {
    setActivePinia(createPinia());
    try { localStorage.clear(); } catch { /* jsdom */ }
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

  async function setupRuntime(chatId = 'w11e-chat', chat: unknown[] = []) {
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

  describe('TB-07 full manual diff (no 1200-char truncation)', () => {
    it('preserves the full original and optimized text beyond 1200 chars', () => {
      const original = `原文开头${'甲'.repeat(1500)}原文结尾标记`;
      const optimized = `优化开头${'乙'.repeat(1500)}优化结尾标记`;
      const shown = buildManualOptimizationDiffMessage_ACU(original, optimized, true);
      expect(shown).toContain('原文结尾标记');
      expect(shown).toContain('优化结尾标记');
      expect(shown).not.toContain('已截断');
      const result = buildOptimizationResultReviewMessage_ACU(original, optimized, 3);
      expect(result).toContain('原文结尾标记');
      expect(result).toContain('累计 3 处改进');
    });

    it('labels the current loop in multi-loop manual review', () => {
      const shown = buildManualOptimizationDiffMessage_ACU('原文', '优化', true, { currentLoop: 1, totalLoops: 3 });
      expect(shown).toContain('第 1/3 轮优化');
    });
  });

  describe('TB-07 manual review re-optimize + per-loop actions', () => {
    it('重新优化 re-runs the optimization and re-prompts with the fresh result', async () => {
      await setupRuntime();
      const store = useContentReplaceStore();
      store.refreshFromSettings();
      const dialog = useDialogStore();
      let runs = 0;
      const pending = store.handleManualOptimizationReview({
        floorIndex: 1,
        message: { mes: '原始正文' },
        recentContext: '',
        showDiff: true,
        originalContent: '原始正文',
        runOptimization: async () => {
          runs += 1;
          return runs === 1 ? '第一版优化正文' : '第二版优化正文';
        },
      } as never);
      await flush();
      expect(dialog.active?.message).toContain('第一版优化正文');
      expect(dialog.active?.actions?.map(a => a.value)).toContain('reoptimize');
      dialog.submitActive('reoptimize');
      await flush();
      expect(runs).toBe(2);
      expect(dialog.active?.message).toContain('第二版优化正文');
      dialog.submitActive('apply');
      await expect(pending).resolves.toEqual({ action: 'apply', content: '第二版优化正文' });
    });

    it('multi-loop manual review shows 应用并继续 / 跳过本轮 for a non-final loop', async () => {
      await setupRuntime();
      const store = useContentReplaceStore();
      store.refreshFromSettings();
      const dialog = useDialogStore();
      const pending = store.handleManualOptimizationReview({
        floorIndex: 1,
        message: { mes: '原始正文' },
        recentContext: '',
        showDiff: true,
        originalContent: '原始正文',
        currentLoop: 1,
        totalLoops: 2,
        loopCount: 2,
        runOptimization: async () => '优化后正文',
      } as never);
      await flush();
      expect(dialog.active?.message).toContain('第 1/2 轮优化');
      const apply = dialog.active?.actions?.find(a => a.value === 'apply');
      expect(apply?.label).toBe('应用并继续');
      expect(dialog.active?.actions?.map(a => a.value)).toEqual(expect.arrayContaining(['apply', 'skip', 'reoptimize']));
      dialog.submitActive('skip');
      await expect(pending).resolves.toBe('skip');
    });
  });

  describe('TB-05 applied review handler', () => {
    it('showDiff&&!seamless presents read-only review with 重新优化 and stores it', async () => {
      await setupRuntime();
      const store = useContentReplaceStore();
      store.refreshFromSettings();
      store.message = { kind: 'info', text: '旧反馈', at: 1 };
      const dialog = useDialogStore();
      const longOriginal = `原文${'子'.repeat(1300)}原文尾`;
      const pending = store.handleOptimizationApplied({
        floorIndex: 4,
        originalContent: longOriginal,
        optimizedContent: '优化后正文',
        showDiff: true,
        seamlessMode: false,
        improvementCount: 3,
      });
      await flush();
      expect(dialog.active?.title).toBe('正文替换完成');
      expect(dialog.active?.message).toContain('原文尾');
      expect(dialog.active?.message).toContain('累计 3 处改进');
      expect(dialog.active?.actions?.map(a => a.label)).toEqual(expect.arrayContaining(['重新优化', '关闭']));
      expect(store.lastAppliedReview).toMatchObject({ floorIndex: 4, improvementCount: 3 });
      expect(store.lastOptimizedMessageIndex).toBe(4);
      expect(store.message).toBeNull();
      dialog.submitActive('close');
      await pending;
    });

    it('seamless stores without presenting until openReview (查看对比 click)', async () => {
      await setupRuntime();
      const store = useContentReplaceStore();
      store.refreshFromSettings();
      const dialog = useDialogStore();
      await store.handleOptimizationApplied({
        floorIndex: 2,
        originalContent: '原文',
        optimizedContent: '优化',
        showDiff: true,
        seamlessMode: true,
        improvementCount: 1,
      });
      expect(dialog.active).toBeNull();
      expect(store.lastAppliedReview?.floorIndex).toBe(2);

      const pending = store.handleOptimizationApplied({
        floorIndex: 2,
        originalContent: '原文',
        optimizedContent: '优化',
        showDiff: true,
        seamlessMode: true,
        improvementCount: 1,
        openReview: true,
      });
      await flush();
      expect(dialog.active?.title).toBe('正文替换完成');
      dialog.submitActive('close');
      await pending;
    });

    it('install registers on the event router and dispose unregisters', async () => {
      const runtime = await setupRuntime();
      const store = useContentReplaceStore();
      const eventRouter = runtime.services.eventRouter as unknown as {
        setOptimizationAppliedHandler: (handler: unknown) => void;
      };
      const spy = vi.spyOn(eventRouter, 'setOptimizationAppliedHandler');
      const dispose = store.installOptimizationAppliedHandler();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(typeof spy.mock.calls[0]?.[0]).toBe('function');
      // Idempotent per runtime.
      store.installOptimizationAppliedHandler();
      expect(spy).toHaveBeenCalledTimes(1);
      dispose();
      expect(spy.mock.calls.at(-1)?.[0]).toBeNull();
    });
  });

  describe('TB-08 persisted extra rediscovery + re-optimize fallback', () => {
    it('refreshFromSettings rediscovers the last optimized floor from extra after reload', async () => {
      await setupRuntime('w11e-chat', [
        { is_user: true, mes: '用户消息' },
        { is_user: false, mes: '优化后的正文', extra: { _acu_original_content: '最初原文', _acu_last_optimized_at: 42 } },
      ]);
      const store = useContentReplaceStore();
      expect(store.lastOptimizedMessageIndex).toBe(-1);
      store.refreshFromSettings();
      expect(store.lastOptimizedMessageIndex).toBe(1);
      expect(store.lastOptimizedChatId).toBe('w11e-chat');
      expect(store.lastOptimizedLabel).toContain('第 2 条消息');
    });

    it('reoptimizeLatest falls back to extra original when the cache is cold and preserves it on write-back', async () => {
      const runtime = await setupRuntime('w11e-chat', [
        { is_user: true, mes: '用户消息' },
        { is_user: false, mes: '已优化正文', extra: { _acu_original_content: '最初原文' } },
      ]);
      const optimizeSpy = vi.spyOn(runtime.services.optimization, 'optimizeContent').mockResolvedValue({
        status: 'ok',
        originalContent: '最初原文',
        candidates: [],
        selectedContent: '重新优化后的正文',
        appliedCount: 2,
      } as never);
      vi.spyOn(runtime.services.optimization, 'getCachedOriginal').mockReturnValue(null);
      const setSpy = vi.spyOn(runtime.services.host, 'setChatMessages').mockResolvedValue(true as never);
      const store = useContentReplaceStore();
      store.refreshFromSettings();
      store.enabled = true;
      expect(store.lastOptimizedMessageIndex).toBe(1);

      await store.reoptimizeLatest();

      expect(optimizeSpy).toHaveBeenCalledWith(expect.objectContaining({ content: '最初原文' }));
      const written = (setSpy.mock.calls[0]?.[0] as Array<Record<string, unknown>>)[1];
      expect(written?.['mes']).toBe('重新优化后的正文');
      expect(written?.['extra']).toMatchObject({ _acu_original_content: '最初原文' });
      expect(typeof (written?.['extra'] as Record<string, unknown>)['_acu_last_optimized_at']).toBe('number');
    });
  });
});
