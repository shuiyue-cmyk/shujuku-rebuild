/**
 * tests/service/decision-recall/decision-recall-plot-task.test.ts
 * 剧情推进任务改由决策召回执行的条件：任务标签恰好是一个 recall、没有注入专用标签。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const stateMocks = vi.hoisted(() => ({ settings_ACU: { decisionRecallSettings: {} as Record<string, unknown> } }));
vi.mock('../../../src/service/runtime/state-manager', () => stateMocks);

import {
  canPlotTaskUseDecisionRecall_ACU,
  isDecisionRecallPlotTask_ACU,
  runDecisionRecallForPlotTask_ACU,
} from '../../../src/service/decision-recall/decision-recall-plot-task';

const task = (patch: Record<string, unknown> = {}) => ({ extractTags: 'recall', extractInjectTags: '', ...patch });

describe('canPlotTaskUseDecisionRecall_ACU', () => {
  it('多任务预设里标签恰好是 recall 的任务可以替换（大小写、首尾空白不影响）', () => {
    expect(canPlotTaskUseDecisionRecall_ACU(task())).toBe(true);
    expect(canPlotTaskUseDecisionRecall_ACU(task({ extractTags: ' Recall ' }))).toBe(true);
  });

  it('单任务按标签替换，忽略名字并跳过停用任务', () => {
    expect(canPlotTaskUseDecisionRecall_ACU(task({ name: '旧事检索' }))).toBe(true);
    expect(canPlotTaskUseDecisionRecall_ACU(task({ enabled: false }))).toBe(false);
    expect(canPlotTaskUseDecisionRecall_ACU(task({ name: '记忆召回', extractTags: 'plot' }))).toBe(false);
  });

  it('标签不止 recall、标签不是 recall、或带注入专用标签时不能替换', () => {
    expect(canPlotTaskUseDecisionRecall_ACU(task({ extractTags: 'recall,match' }))).toBe(false);
    expect(canPlotTaskUseDecisionRecall_ACU(task({ extractTags: 'plot' }))).toBe(false);
    expect(canPlotTaskUseDecisionRecall_ACU(task({ extractTags: '' }))).toBe(false);
    expect(canPlotTaskUseDecisionRecall_ACU(task({ extractInjectTags: 'analysis' }))).toBe(false);
    expect(canPlotTaskUseDecisionRecall_ACU(null)).toBe(false);
  });
});

describe('isDecisionRecallPlotTask_ACU', () => {
  beforeEach(() => {
    stateMocks.settings_ACU.decisionRecallSettings = { enabled: true, mode: 'plot_task', replacePlotRecallTasks: true };
  });

  it('剧情推进页的开关开着时自动匹配标签只有 recall 的任务；标签不符时照常调模型', () => {
    expect(isDecisionRecallPlotTask_ACU(task())).toBe(true);
    expect(isDecisionRecallPlotTask_ACU(task())).toBe(true);
    expect(isDecisionRecallPlotTask_ACU(task({ extractTags: 'plot' }))).toBe(false);
  });

  it('剧情推进页的开关没开、决策召回总开关关着、或用法是单独召回时不替换', () => {
    stateMocks.settings_ACU.decisionRecallSettings = { enabled: true, mode: 'plot_task', replacePlotRecallTasks: false };
    expect(isDecisionRecallPlotTask_ACU(task())).toBe(false);
    stateMocks.settings_ACU.decisionRecallSettings = { enabled: false, mode: 'plot_task', replacePlotRecallTasks: true };
    expect(isDecisionRecallPlotTask_ACU(task())).toBe(false);
    stateMocks.settings_ACU.decisionRecallSettings = { enabled: true, mode: 'standalone', replacePlotRecallTasks: true };
    expect(isDecisionRecallPlotTask_ACU(task())).toBe(false);
    stateMocks.settings_ACU.decisionRecallSettings = { enabled: true, replacePlotRecallTasks: true };
    expect(isDecisionRecallPlotTask_ACU(task())).toBe(false);
  });
});

describe('runDecisionRecallForPlotTask_ACU', () => {
  it('本地替换直接返回原大小写的标签与编码，不读取模型或交火', async () => {
    stateMocks.settings_ACU.decisionRecallSettings = { enabled: true, engine: 'local', mode: 'plot_task', replacePlotRecallTasks: true, localFixedCount: 0 };
    const fetch = vi.fn();
    const external = vi.fn();
    const result = await runDecisionRecallForPlotTask_ACU(task({ name: '自定义', extractTags: ' Recall ' }), { userInput: '那块怀表' }, {
      fetch, sources: {
        loadRows: async () => ({ rows: [{ rowKey: '1', indexCode: 'AM0010', summary: '银色怀表', chronicleText: '', location: '', rowOrder: 0, timeSpan: '' }], error: '' }),
        loadChat: () => [], loadCrossfireIndexContent: external, loadWorldbookContent: external,
      },
    });
    expect(result).toMatchObject({ kind: 'done', rawResponse: '<Recall>\nAM0010\n</Recall>' });
    expect(fetch).not.toHaveBeenCalled();
    expect(external).not.toHaveBeenCalled();
  });

  it('纪要表一条纪要都没有时不发请求，任务照常完成且不产出空标签', async () => {
    const fetch = vi.fn();
    const outcome = await runDecisionRecallForPlotTask_ACU(task(), { userInput: '你好' }, {
      fetch: fetch as any,
      sources: { loadRows: async () => ({ rows: [], error: '' }), loadChat: () => [], loadCrossfireIndexContent: async () => null, loadWorldbookContent: async () => '' },
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ kind: 'done', rawResponse: '', result: { status: 'skipped', reason: 'no_rows' } });
  });
});
