/**
 * tests/presentation/optimization-ui-exec-decision-gate.test.ts
 * 正文替换「替换前判定」接线：决策模型判「好」才替换，判「不好」保持原文；判定失败照常替换。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const chat: any[] = [];
  const processed = new Map<string, string>();
  const hash = (value: string) => `sha:${value.length}:${value}`;
  const perform = vi.fn(async (_content: string, _options: any) => ({
    success: true,
    optimizations: [{ type: 'replace', original: '夜色漫过屋檐', optimized: '夜色漫过窗台', plan: '改写' }],
    summary: '一处改进',
    optimizedContent: '',
  }));
  const record = vi.fn((payload: any) => {
    const messageId = payload?.messageId;
    const content = payload?.content;
    if (messageId === null || messageId === undefined) return null;
    if (typeof content !== 'string' || !content) return null;
    processed.set(String(messageId), hash(content));
    return { messageId: String(messageId), contentHash: hash(content) };
  });
  const shouldSkip = vi.fn((messageId: any, content: any) => {
    if (messageId === null || messageId === undefined) return false;
    if (typeof content !== 'string' || !content) return false;
    return processed.get(String(messageId)) === hash(content);
  });
  const replace = vi.fn(async (messageIndex: number, newContent: string) => {
    const message = chat[messageIndex];
    if (!message) return false;
    message.mes = newContent;
    return true;
  });
  return {
    chat,
    processed,
    hash,
    perform,
    record,
    shouldSkip,
    replace,
    setLastBase: vi.fn(),
    logDebug: vi.fn(),
    logError: vi.fn(),
    toast: vi.fn(),
    showResultDialog: vi.fn(),
    showResultToast: vi.fn(),
    showDiffDialogForLoop: vi.fn(),
    triggerAutoUpdate: vi.fn(async () => undefined),
    judge: vi.fn(async (_text: string): Promise<any> => ({ kind: 'disabled' })),
    showOverlay: vi.fn(),
    hideOverlay: vi.fn(),
    ensureNotCancelled: vi.fn(),
    abortSignal: new AbortController().signal,
    releaseAbort: vi.fn(),
  };
});

vi.mock('../../src/service/plot/plot-state', () => ({
  _set_currentEditablePlotPresetState_ACU: vi.fn(),
  _set_activePlotEditorSettings_ACU: vi.fn(),
  _set_currentPlotTaskEditorId_ACU: vi.fn(),
}));
vi.mock('../../src/presentation/theme/toast', () => ({ showToastr_ACU: h.toast }));
vi.mock('../../src/data/gateways/chat-gateway', () => ({ getChatArray_ACU: () => h.chat }));
vi.mock('../../src/service/chat/chat-service', () => ({
  getChatArray_ACU: () => h.chat,
  replaceChatMessage_ACU: (...args: any[]) => h.replace(...(args as [number, string])),
  getOriginalContent_ACU: (index: number) => h.chat[index]?.extra?._acu_original_content || null,
}));
vi.mock('../../src/presentation/dom-utils', () => ({
  jQuery_API_ACU: (() => {
    const api: any = () => api;
    api.append = () => api;
    api.on = () => api;
    api.off = () => api;
    api.prop = () => api;
    api.text = () => api;
    api.remove = () => api;
    return api;
  })(),
}));
vi.mock('../../src/service/runtime/state-manager', () => ({
  currentChatFileIdentifier_ACU: 'chat-test',
  settings_ACU: {
    dataIsolationCode: '',
    decisionApiPresets: [
      { id: 'dp_or', name: 'OR', provider: 'openrouter', apiKey: 'sk-or-test', model: '~typesafe/jev-latest' },
      { id: 'dp_sf', name: 'SF', provider: 'siliconflow', apiKey: 'sk-sf', model: 'SemIf' },
      { id: 'dp_local', name: 'Local', provider: 'custom', customUrl: 'http://127.0.0.1:8080/v1/systemone', apiKey: '', model: 'local-m' },
    ],
    decisionApiPresetsMigrationVersion: 1,
    contentOptimizationSettings: {},
  },
}));
vi.mock('../../src/shared/html-helpers', () => ({ escapeHtml_ACU: (value: any) => String(value) }));
vi.mock('../../src/shared/utils', async importOriginal => ({
  ...(await importOriginal<any>()),
  logDebug_ACU: h.logDebug,
  logError_ACU: h.logError,
}));
vi.mock('../../src/presentation/triggers/settings-ui-sync', () => ({
  triggerAutomaticUpdateIfNeeded_ACU: (...args: any[]) => h.triggerAutoUpdate(...(args as [])),
}));
vi.mock('../../src/service/optimization/content-optimization', () => ({
  contentOptimizationAbortRequested_ACU: false,
  ensureOptimizationNotCancelled_ACU: (...args: any[]) => h.ensureNotCancelled(...(args as [])),
  trackContentOptimizationAbort_ACU: () => ({ signal: h.abortSignal, release: h.releaseAbort }),
  performContentOptimization_ACU: (...args: any[]) => h.perform(...(args as [string, any])),
  setLastOptimizationBase_ACU: (...args: any[]) => h.setLastBase(...(args as [any])),
  shouldSkipDuplicateAutoContentOptimization_ACU: (...args: any[]) => h.shouldSkip(...(args as [any, any])),
  recordAutoContentOptimizationProcessed_ACU: (...args: any[]) => h.record(...(args as [any])),
  _set_optimizationProgressToast_ACU: vi.fn(),
  _set_contentOptimizationAbortRequested_ACU: vi.fn(),
}));
vi.mock('../../src/service/runtime/helpers-remaining', () => ({
  applyContextTagFilters_ACU: (text: string) => text,
}));
vi.mock('../../src/presentation/components/optimization-ui/optimization-ui-overlay', () => ({
  showOptimizationOverlay_ACU: (...args: any[]) => h.showOverlay(...(args as [])),
  hideOptimizationOverlay_ACU: (...args: any[]) => h.hideOverlay(...(args as [])),
  showOptimizationProgressToast_ACU: vi.fn(),
  hideOptimizationProgressToast_ACU: vi.fn(),
}));
vi.mock('../../src/service/optimization/decision-gate', async importOriginal => ({
  hasActiveDecisionKey_ACU: (await importOriginal<any>()).hasActiveDecisionKey_ACU,
  judgeContentForAutoReplace_ACU: (...args: any[]) => h.judge(...(args as [string])),
}));
vi.mock('../../src/presentation/components/optimization-ui/optimization-ui-diff', () => ({
  showOptimizationDiffDialogForLoop_ACU: h.showDiffDialogForLoop,
  showOptimizationResultDialog_ACU: h.showResultDialog,
  showOptimizationResultToast_ACU: h.showResultToast,
}));

import { settings_ACU } from '../../src/service/runtime/state-manager';
import { executeContentOptimization_ACU } from '../../src/presentation/components/optimization-ui/optimization-ui-exec';

const ORIGINAL = '夜色漫过屋檐，她收起最后一封信，站在阶前听雨。';
const OPTIMIZED = '夜色漫过窗台，她收起最后一封信，站在阶前听雨。';

function useSettings(overrides: Record<string, any> = {}) {
  (settings_ACU as any).contentOptimizationSettings = {
    enabled: true,
    seamlessMode: true,
    autoApply: true,
    showDiff: false,
    minLength: 1,
    loopCount: 1,
    extractTags: '',
    extractRules: [],
    excludeTags: '',
    excludeRules: [],
    decisionGate: { enabled: true, decisionPresetId: 'dp_or' },
    ...overrides,
  };
}

beforeEach(() => {
  h.chat.length = 0;
  h.chat.push(
    { is_user: true, message_id: 10, mes: '玩家：推门而入' },
    { is_user: false, message_id: 11, mes: ORIGINAL },
  );
  h.processed.clear();
  for (const fn of [h.perform, h.replace, h.record, h.shouldSkip, h.setLastBase, h.toast, h.triggerAutoUpdate, h.judge, h.showOverlay, h.hideOverlay, h.showDiffDialogForLoop, h.releaseAbort]) fn.mockClear();
  h.ensureNotCancelled.mockReset();
  h.perform.mockImplementation(async () => ({
    success: true,
    optimizations: [{ type: 'replace', original: '夜色漫过屋檐', optimized: '夜色漫过窗台', plan: '改写' }],
    summary: '一处改进',
    optimizedContent: OPTIMIZED,
  }));
  h.judge.mockImplementation(async () => ({ kind: 'disabled' }));
  useSettings();
});

describe('替换前判定（executeContentOptimization_ACU）', () => {
  it('判「好」→ 照常替换，判定看的是本楼正文', async () => {
    h.judge.mockResolvedValue({ kind: 'decided', replace: true, choice: '好', goodProbability: 0.9, model: 'm' });

    expect(await executeContentOptimization_ACU(1)).toBe(true);

    expect(h.judge).toHaveBeenCalledWith(ORIGINAL, expect.anything());
    expect(h.perform).toHaveBeenCalledTimes(1);
    expect(h.replace).toHaveBeenCalledWith(1, OPTIMIZED, expect.anything());
  });

  it('判「不好」→ 不调替换模型、不写回，登记本楼已处理并提示', async () => {
    h.judge.mockResolvedValue({ kind: 'decided', replace: false, choice: '不好', goodProbability: 0.2, model: 'm' });

    expect(await executeContentOptimization_ACU(1)).toBe(true);

    expect(h.perform).not.toHaveBeenCalled();
    expect(h.replace).not.toHaveBeenCalled();
    expect(h.chat[1].mes).toBe(ORIGINAL);
    // 同一楼再收到重复的生成结束事件时不再重复判定
    expect(h.record).toHaveBeenCalledWith(expect.objectContaining({ messageId: 11, content: ORIGINAL }));
    expect(h.toast).toHaveBeenCalledWith('info', expect.stringContaining('不替换'));
  });

  it('判定失败 → 照常替换并提示原因', async () => {
    h.judge.mockResolvedValue({ kind: 'error', message: 'HTTP 401：User not found.' });

    expect(await executeContentOptimization_ACU(1)).toBe(true);

    expect(h.perform).toHaveBeenCalledTimes(1);
    expect(h.replace).toHaveBeenCalledTimes(1);
    expect(h.toast).toHaveBeenCalledWith('warning', expect.stringContaining('401'));
  });

  it('判定未开启 → 不发判定、行为与原来一致', async () => {
    useSettings({ decisionGate: { enabled: false } });
    expect(await executeContentOptimization_ACU(1)).toBe(true);
    expect(h.judge).not.toHaveBeenCalled();
    expect(h.perform).toHaveBeenCalledTimes(1);
    expect(h.toast).not.toHaveBeenCalledWith('info', expect.stringContaining('不替换'));
  });

  it('绑定免密合法自定义预设时照常参与判定；未绑定或预设缺失视同未开启，不闪「正在判定」', async () => {
    h.judge.mockResolvedValue({ kind: 'decided', replace: true, choice: '好', goodProbability: 0.9, model: 'm' });
    useSettings({ decisionGate: { enabled: true, decisionPresetId: 'dp_local' } });
    await executeContentOptimization_ACU(1);
    expect(h.judge).toHaveBeenCalledTimes(1);

    h.judge.mockClear();
    h.showOverlay.mockClear();
    useSettings({ decisionGate: { enabled: true, decisionPresetId: 'missing' } });
    await executeContentOptimization_ACU(1);
    expect(h.judge).not.toHaveBeenCalled();
    expect(h.showOverlay).not.toHaveBeenCalledWith(expect.stringContaining('判定'));
  });

  it('无感模式下判定期间遮住本楼', async () => {
    h.judge.mockResolvedValue({ kind: 'decided', replace: false, choice: '不好', goodProbability: 0.1, model: 'm' });
    await executeContentOptimization_ACU(1);
    expect(h.showOverlay).toHaveBeenCalledWith(expect.stringContaining('判定'));
  });

  it('判定时把取消信号交给请求；判定期间按了取消：不再继续替换、不提示、不触发填表，并撤掉遮罩', async () => {
    useSettings({ seamlessMode: false, autoApply: false });
    h.judge.mockResolvedValue({ kind: 'decided', replace: false, choice: '不好', goodProbability: 0.1, model: 'm' });
    h.ensureNotCancelled.mockImplementation(() => { throw new Error('用户终止正文优化'); });

    expect(await executeContentOptimization_ACU(1)).toBe(false);

    expect(h.judge).toHaveBeenCalledWith(ORIGINAL, { signal: h.abortSignal });
    expect(h.releaseAbort).toHaveBeenCalled();
    expect(h.perform).not.toHaveBeenCalled();
    expect(h.record).not.toHaveBeenCalled();
    expect(h.toast).not.toHaveBeenCalled();
    expect(h.triggerAutoUpdate).not.toHaveBeenCalled();
  });

  it('判「不好」时不自己触发填表（任何模式的填表都由调度层在本函数返回后负责）', async () => {
    useSettings({ seamlessMode: false, autoApply: false });
    h.judge.mockResolvedValue({ kind: 'decided', replace: false, choice: '不好', goodProbability: 0.1, model: 'm' });

    expect(await executeContentOptimization_ACU(1)).toBe(true);

    expect(h.perform).not.toHaveBeenCalled();
    expect(h.triggerAutoUpdate).not.toHaveBeenCalled();
  });

  it('判「不好」登记判定时的正文（指纹本身不含 MVU 变量块）；判定期间被续写的内容不会被误登记为已处理', async () => {
    h.judge.mockImplementation(async () => {
      h.chat[1].mes = `${ORIGINAL}她又回头看了一眼。`;
      return { kind: 'decided', replace: false, choice: '不好', goodProbability: 0.2, model: 'm' };
    });

    await executeContentOptimization_ACU(1);

    expect(h.record).not.toHaveBeenCalled();
  });

  it('判「不好」或取消时不把本楼设为「重新优化」的目标（基准只在真正进入替换时才记）', async () => {
    h.judge.mockResolvedValue({ kind: 'decided', replace: false, choice: '不好', goodProbability: 0.2, model: 'm' });
    await executeContentOptimization_ACU(1);
    expect(h.setLastBase).not.toHaveBeenCalled();

    h.processed.clear();
    h.judge.mockResolvedValue({ kind: 'decided', replace: true, choice: '好', goodProbability: 0.9, model: 'm' });
    await executeContentOptimization_ACU(1);
    expect(h.setLastBase).toHaveBeenCalledTimes(1);
  });

  it('取消以自己的请求信号为准：别的流程已把全局取消标志复位，也不会误当成「判定失败照常替换」', async () => {
    const controller = new AbortController();
    h.abortSignal = controller.signal;
    h.judge.mockImplementation(async () => {
      controller.abort();
      return { kind: 'error', message: '决策模型已取消' };
    });
    const onCancelled = vi.fn();

    expect(await executeContentOptimization_ACU(1, { onCancelled })).toBe(false);

    expect(onCancelled).toHaveBeenCalledTimes(1);
    expect(h.perform).not.toHaveBeenCalled();
    expect(h.toast).not.toHaveBeenCalled();
    h.abortSignal = new AbortController().signal;
  });

  it('替换途中取消同样通知调用方（MVU 早跑据此不再让正常轮重跑）', async () => {
    h.judge.mockResolvedValue({ kind: 'decided', replace: true, choice: '好', goodProbability: 0.9, model: 'm' });
    h.perform.mockImplementation(async () => { throw new Error('用户终止正文优化'); });
    const onCancelled = vi.fn();

    expect(await executeContentOptimization_ACU(1, { onCancelled })).toBe(false);
    expect(onCancelled).toHaveBeenCalledTimes(1);
  });

  it('开了判定但未选择预设：不闪「正在判定」，直接替换', async () => {
    useSettings({ decisionGate: { enabled: true, decisionPresetId: '' } });

    await executeContentOptimization_ACU(1);

    expect(h.judge).not.toHaveBeenCalled();
    expect(h.showOverlay).not.toHaveBeenCalledWith(expect.stringContaining('判定'));
    expect(h.perform).toHaveBeenCalledTimes(1);
  });

  it('判定返回 cancelled（预设变更/删除/取消）：停止本楼处理，不触发自动替换', async () => {
    h.judge.mockResolvedValue({ kind: 'cancelled' });
    const onCancelled = vi.fn();
    expect(await executeContentOptimization_ACU(1, { onCancelled })).toBe(false);
    expect(onCancelled).toHaveBeenCalledTimes(1);
    expect(h.perform).not.toHaveBeenCalled();
    expect(h.toast).not.toHaveBeenCalled();
  });
});
