/**
 * tests/service/decision-recall/decision-recall-settings.test.ts
 * 决策召回设置的规整与统一预设解析。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  settings: {
    dataIsolationCode: '',
    decisionApiPresets: [] as any[],
    decisionApiPresetsMigrationVersion: 1,
  },
}));
vi.mock('../../../src/service/runtime/state-manager', () => ({ settings_ACU: h.settings }));

import {
  isDecisionRecallReplacingPlotTasks_ACU,
  isDecisionRecallStandaloneActive_ACU,
  isDecisionRecallTaskModeActive_ACU,
  normalizeDecisionRecallSettings_ACU,
  resolveDecisionRecallEndpoint_ACU,
} from '../../../src/service/decision-recall/decision-recall-settings';
import { DECISION_API_URL_ACU, SILICONFLOW_DECISION_API_URL_ACU } from '../../../src/service/optimization/decision-gate';
import {
  DEFAULT_DECISION_RECALL_DIRECTIVE_ACU,
  DECISION_RECALL_MAX_COUNT_ACU,
} from '../../../src/shared/decision-recall-defaults';

beforeEach(() => {
  h.settings.dataIsolationCode = '';
  h.settings.decisionApiPresets = [];
  h.settings.decisionApiPresetsMigrationVersion = 1;
});

describe('normalizeDecisionRecallSettings_ACU', () => {
  it('缺省时关闭、单独召回、未绑定决策预设、召回 20 条、看概要加正文、重试 2 次、默认注入指令', () => {
    expect(normalizeDecisionRecallSettings_ACU(undefined)).toEqual({
      enabled: false,
      engine: 'model',
      localFixedCount: 5,
      mode: 'standalone',
      replacePlotRecallTasks: false,
      decisionPresetId: '',
      recallCount: 20,
      contextAiFloors: 2,
      batchSize: 20,
      judgeRuns: 1,
      concurrency: 3,
      scoringContent: 'full',
      maxRetries: 2,
      directive: DEFAULT_DECISION_RECALL_DIRECTIVE_ACU,
    });
  });

  it('召回条数夹到 1–45 并取整：固定 5 条加上它合计不超过 50', () => {
    expect(DECISION_RECALL_MAX_COUNT_ACU).toBe(45);
    expect(normalizeDecisionRecallSettings_ACU({ recallCount: 80 }).recallCount).toBe(45);
    expect(normalizeDecisionRecallSettings_ACU({ recallCount: 0 }).recallCount).toBe(1);
    expect(normalizeDecisionRecallSettings_ACU({ recallCount: '12.6' }).recallCount).toBe(13);
  });

  it('清空召回条数或重试次数时回到默认值，而不是被当成 0', () => {
    expect(normalizeDecisionRecallSettings_ACU({ recallCount: '' }).recallCount).toBe(20);
    expect(normalizeDecisionRecallSettings_ACU({ maxRetries: '' }).maxRetries).toBe(2);
    expect(normalizeDecisionRecallSettings_ACU({ maxRetries: null }).maxRetries).toBe(2);
  });

  it('每组条数夹到 1–50、判定次数夹到 1–10、并发数夹到 1–100，清空回到默认', () => {
    const n = normalizeDecisionRecallSettings_ACU;
    expect(n({ batchSize: 80 }).batchSize).toBe(50);
    expect(n({ batchSize: 0 }).batchSize).toBe(1);
    expect(n({ batchSize: '' }).batchSize).toBe(20);
    expect(n({ judgeRuns: 30 }).judgeRuns).toBe(10);
    expect(n({ judgeRuns: 0 }).judgeRuns).toBe(1);
    expect(n({ judgeRuns: '3' }).judgeRuns).toBe(3);
    expect(n({ concurrency: 500 }).concurrency).toBe(100);
    expect(n({ concurrency: 0 }).concurrency).toBe(1);
    expect(n({ concurrency: '' }).concurrency).toBe(3);
  });

  it('参考最近几楼 AI 回复夹到 0–10，0 表示只看用户输入，清空回到默认 2', () => {
    const n = normalizeDecisionRecallSettings_ACU;
    expect(n({ contextAiFloors: 0 }).contextAiFloors).toBe(0);
    expect(n({ contextAiFloors: 30 }).contextAiFloors).toBe(10);
    expect(n({ contextAiFloors: -1 }).contextAiFloors).toBe(0);
    expect(n({ contextAiFloors: '' }).contextAiFloors).toBe(2);
    expect(n({ contextAiFloors: '5' }).contextAiFloors).toBe(5);
  });

  it('重试次数夹到 0–5，0 表示不重试', () => {
    expect(normalizeDecisionRecallSettings_ACU({ maxRetries: 0 }).maxRetries).toBe(0);
    expect(normalizeDecisionRecallSettings_ACU({ maxRetries: 9 }).maxRetries).toBe(5);
    expect(normalizeDecisionRecallSettings_ACU({ maxRetries: -1 }).maxRetries).toBe(0);
  });

  it('decisionPresetId 去首尾空白，旧连接字段不会回填', () => {
    const settings = normalizeDecisionRecallSettings_ACU({
      decisionPresetId: ' dp_1 ',
      provider: 'openrouter',
      openrouterApiKey: 'sk-old',
      directive: '   ',
      scoringContent: 'summary',
    });
    expect(settings.decisionPresetId).toBe('dp_1');
    expect(settings.directive).toBe(DEFAULT_DECISION_RECALL_DIRECTIVE_ACU);
    expect(settings.scoringContent).toBe('summary');
    expect((settings as any).openrouterApiKey).toBeUndefined();
    expect((settings as any).provider).toBeUndefined();
  });

  it('自定义注入指令原样保留', () => {
    expect(normalizeDecisionRecallSettings_ACU({ directive: '记忆：{{recall}}\n输入：$8' }).directive).toBe('记忆：{{recall}}\n输入：$8');
  });
});

describe('决策召回用法', () => {
  it('只认「替换剧情推进的任务」，其它值都按单独召回', () => {
    expect(normalizeDecisionRecallSettings_ACU({ mode: 'plot_task' }).mode).toBe('plot_task');
    expect(normalizeDecisionRecallSettings_ACU({ mode: 'other' }).mode).toBe('standalone');
    expect(normalizeDecisionRecallSettings_ACU({}).mode).toBe('standalone');
  });

  it('总开关关着时两种用法都不生效；开着时只有所选用法生效', () => {
    expect(isDecisionRecallStandaloneActive_ACU({ enabled: false, mode: 'standalone' })).toBe(false);
    expect(isDecisionRecallTaskModeActive_ACU({ enabled: false, mode: 'plot_task' })).toBe(false);
    expect(isDecisionRecallStandaloneActive_ACU({ enabled: true, mode: 'standalone' })).toBe(true);
    expect(isDecisionRecallTaskModeActive_ACU({ enabled: true, mode: 'standalone' })).toBe(false);
    expect(isDecisionRecallStandaloneActive_ACU({ enabled: true, mode: 'plot_task' })).toBe(false);
    expect(isDecisionRecallTaskModeActive_ACU({ enabled: true, mode: 'plot_task' })).toBe(true);
    expect(isDecisionRecallStandaloneActive_ACU({ enabled: true })).toBe(true);
  });

  it('只有用法是替换剧情推进的任务、且剧情推进页的开关开着时才替换', () => {
    expect(isDecisionRecallReplacingPlotTasks_ACU({ enabled: true, mode: 'plot_task', replacePlotRecallTasks: true })).toBe(true);
    expect(isDecisionRecallReplacingPlotTasks_ACU({ enabled: true, mode: 'plot_task' })).toBe(false);
    expect(isDecisionRecallReplacingPlotTasks_ACU({ enabled: true, mode: 'standalone', replacePlotRecallTasks: true })).toBe(false);
    expect(isDecisionRecallReplacingPlotTasks_ACU({ enabled: false, mode: 'plot_task', replacePlotRecallTasks: true })).toBe(false);
    expect(normalizeDecisionRecallSettings_ACU({ replacePlotRecallTasks: 'yes' }).replacePlotRecallTasks).toBe(false);
  });
});

describe('resolveDecisionRecallEndpoint_ACU', () => {
  it('按 decisionPresetId 解析统一预设库中的连接', () => {
    h.settings.decisionApiPresets = [
      { id: 'dp_or', name: 'OR', provider: 'openrouter', apiKey: 'sk-or', model: 'a/b' },
      { id: 'dp_sf', name: 'SF', provider: 'siliconflow', apiKey: 'sk-sf', model: 'SemIf' },
      { id: 'dp_ahm', name: 'AHM', provider: 'aihubmix', apiKey: 'sk-ahm', model: 'jev-1.14' },
      { id: 'dp_custom', name: 'Local', provider: 'custom', customUrl: 'http://127.0.0.1:8080/v1/systemone', apiKey: '', model: 'local-m' },
    ];
    expect(resolveDecisionRecallEndpoint_ACU(normalizeDecisionRecallSettings_ACU({ decisionPresetId: 'dp_or' })))
      .toMatchObject({ status: 'ok', label: 'OpenRouter', url: DECISION_API_URL_ACU, apiKey: 'sk-or', model: 'a/b', missing: '' });
    expect(resolveDecisionRecallEndpoint_ACU(normalizeDecisionRecallSettings_ACU({ decisionPresetId: 'dp_sf' })))
      .toMatchObject({ status: 'ok', label: '硅基流动（中国）', url: SILICONFLOW_DECISION_API_URL_ACU, apiKey: 'sk-sf', model: 'SemIf', missing: '' });
    expect(resolveDecisionRecallEndpoint_ACU(normalizeDecisionRecallSettings_ACU({ decisionPresetId: 'dp_ahm' })))
      .toMatchObject({ status: 'ok', label: 'AIHubMix', url: 'https://aihubmix.com/v1/systemone', apiKey: 'sk-ahm', model: 'jev-1.14', missing: '' });
    expect(resolveDecisionRecallEndpoint_ACU(normalizeDecisionRecallSettings_ACU({ decisionPresetId: 'dp_custom' })))
      .toMatchObject({ status: 'ok', label: '自定义', url: 'http://127.0.0.1:8080/v1/systemone', apiKey: '', model: 'local-m', missing: '' });
    expect(resolveDecisionRecallEndpoint_ACU(normalizeDecisionRecallSettings_ACU({ decisionPresetId: '' })).status).toBe('unselected');
    expect(resolveDecisionRecallEndpoint_ACU(normalizeDecisionRecallSettings_ACU({ decisionPresetId: 'gone' })).status).toBe('missing');
  });
});
