/**
 * tests/service/decision-recall/decision-recall-runtime.test.ts
 * 决策召回一次完整选取：候选来源、分组并发、失败重试后跳过、没填 Key、中止，以及注入内容拼装。
 */
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  settings: {
    dataIsolationCode: '',
    decisionApiPresets: [] as any[],
    decisionApiPresetsMigrationVersion: 1,
    decisionRecallSettings: {},
  },
}));
vi.mock('../../../src/service/runtime/state-manager', () => ({ settings_ACU: h.settings }));
vi.mock('../../../src/service/decision-recall/decision-recall-sources', async () => {
  const actual = await vi.importActual<any>('../../../src/service/decision-recall/decision-recall-sources');
  return {
    collectIndexedCodes_ACU: actual.collectIndexedCodes_ACU,
    DEFAULT_DECISION_RECALL_SOURCES_ACU: {
      loadRows: async () => ({ rows: [], error: '' }),
      loadChat: () => [],
      loadCrossfireIndexContent: async () => null,
      loadWorldbookContent: async () => '',
    },
  };
});

import {
  buildDecisionRecallFinalMessage_ACU,
  buildDecisionRecallTagBlock_ACU,
  describeDecisionRecallErrors_ACU,
  describeDecisionRecallResult_ACU,
  describeDecisionRecallWarning_ACU,
  resolveDecisionRecallTotalTimeoutMs_ACU,
  runDecisionRecall_ACU,
} from '../../../src/service/decision-recall/decision-recall-runtime';
import { collectIndexedCodes_ACU, type DecisionRecallSources_ACU } from '../../../src/service/decision-recall/decision-recall-sources';
import { normalizeDecisionRecallSettings_ACU } from '../../../src/service/decision-recall/decision-recall-settings';
import { DECISION_RECALL_LEVELS_ACU, type DecisionRecallRow_ACU } from '../../../src/service/decision-recall/decision-recall-scoring';
import { DEFAULT_DECISION_RECALL_DIRECTIVE_ACU } from '../../../src/shared/decision-recall-defaults';

function makeRows(count: number): DecisionRecallRow_ACU[] {
  return Array.from({ length: count }, (_, order) => {
    const code = `AM${String(order + 1).padStart(4, '0')}`;
    return { rowKey: `k-${code}`, rowOrder: order, indexCode: code, timeSpan: '', location: '', summary: `概要${order + 1}`, chronicleText: '' };
  });
}

function makeSources(
  rows: DecisionRecallRow_ACU[],
  indexContent: string | null = null,
  chat: any[] = [],
  loadWorldbookContent: (scanText: string) => Promise<string> = async () => '',
): DecisionRecallSources_ACU {
  return {
    loadRows: async () => ({ rows, error: '' }),
    loadChat: () => chat,
    loadCrossfireIndexContent: async () => indexContent,
    loadWorldbookContent,
  };
}

function setPreset(id: string, preset: Record<string, unknown>) {
  h.settings.decisionApiPresets = [
    ...h.settings.decisionApiPresets.filter(item => item.id !== id),
    { id, name: id, ...preset },
  ];
}

const settings = (patch: Record<string, unknown> = {}) => {
  const {
    provider,
    customUrl,
    customApiKey,
    customModel,
    openrouterApiKey,
    openrouterModel,
    siliconflowApiKey,
    siliconflowModel,
    aihubmixApiKey,
    aihubmixModel,
    ...rest
  } = patch;
  const resolvedProvider = (provider as string) || 'siliconflow';
  let preset: Record<string, unknown>;
  if (resolvedProvider === 'custom') {
    preset = {
      provider: 'custom',
      customUrl: customUrl ?? 'http://127.0.0.1:8000/v1/systemone',
      apiKey: customApiKey ?? '',
      model: customModel ?? 'local-decision',
    };
  } else if (resolvedProvider === 'aihubmix') {
    preset = {
      provider: 'aihubmix',
      apiKey: aihubmixApiKey ?? 'sk-test',
      model: aihubmixModel ?? 'jev-latest',
    };
  } else if (resolvedProvider === 'openrouter') {
    preset = {
      provider: 'openrouter',
      apiKey: openrouterApiKey ?? 'sk-test',
      model: openrouterModel ?? '~typesafe/jev-latest',
    };
  } else {
    preset = {
      provider: 'siliconflow',
      apiKey: siliconflowApiKey ?? 'sk-test',
      model: siliconflowModel ?? 'SemIf',
    };
  }
  const presetId = `dp_test_${resolvedProvider}_${String(preset.model ?? '')}`;
  setPreset(presetId, preset);
  return normalizeDecisionRecallSettings_ACU({ decisionPresetId: presetId, recallCount: 3, maxRetries: 1, ...rest });
};

/** 题干里写着编码，按编码给分；scoreOf 返回 null 表示这一题不作答。 */
function scoringFetch(scoreOf: (code: string) => number | null) {
  return vi.fn(async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    const answers: Record<string, any> = {};
    for (const [key, question] of Object.entries<any>(body.questions)) {
      const code = /编码：(AM\d+)/.exec(question.instructions)?.[1] || '';
      const score = scoreOf(code);
      if (score === null) continue;
      answers[key] = { type: 'choice', choice: DECISION_RECALL_LEVELS_ACU[score - 1].label };
    }
    return { ok: true, status: 200, json: async () => ({ answers }) } as any;
  });
}

const codes = (rows: DecisionRecallRow_ACU[]) => rows.map(row => row.indexCode);
const noSleep = async () => {};

describe('runDecisionRecall_ACU', () => {
  it('自定义远程明文端点不会发送请求', async () => {
    const fetch = scoringFetch(() => 3);
    const result = await runDecisionRecall_ACU({
      userInput: '输入',
      settings: settings({ provider: 'custom', customUrl: 'http://remote.example.com/api', customModel: 'm' }),
    }, { sources: makeSources(makeRows(12)), fetch });
    expect(fetch).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'ok', missingField: '接口地址', selected: expect.any(Array) });
  });

  it('世界书读取错误时仍能打分，服务商回显的自定义密钥被抹除', async () => {
    const customApiKey = 'local-test-credential';
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: `invalid ${customApiKey}` } }), { status: 401 }));
    const result = await runDecisionRecall_ACU({
      userInput: '输入',
      settings: settings({ provider: 'custom', customUrl: 'https://remote.example.com/api', customModel: 'm', customApiKey }),
    }, { sources: makeSources(makeRows(12), null, [], async () => { throw new Error('书暂时读不到'); }), fetch });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: 'ok', failedBatchCount: 1, errors: ['HTTP 401：invalid ***'] });
  });

  it('最新 5 条固定带上，其余打分后取最高的 3 条，按表号顺序排列', async () => {
    const fetch = scoringFetch(code => ({ AM0002: 5, AM0004: 4, AM0007: 4 } as Record<string, number>)[code] ?? 1);
    const result = await runDecisionRecall_ACU({ userInput: '我回到旧宅', settings: settings() }, { sources: makeSources(makeRows(12)), fetch, sleep: noSleep });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(codes(result.selected)).toEqual(['AM0002', 'AM0004', 'AM0007', 'AM0008', 'AM0009', 'AM0010', 'AM0011', 'AM0012']);
    expect(result.candidateSource).toBe('all_rows');
    expect(result.batchCount).toBe(1);
  });

  it('打分时附带所选世界书条目：排在前文之前，关键词按前文与本轮输入触发', async () => {
    const fetch = scoringFetch(() => 3);
    const chat = [{ is_user: false, mes: '回复甲' }, { is_user: true, mes: '问' }, { is_user: false, mes: '回复乙' }];
    const loadWorldbook = vi.fn(async (_scanText: string) => '旧宅是沈家祖产');
    const result = await runDecisionRecall_ACU(
      { userInput: '最新输入', settings: settings() },
      { sources: makeSources(makeRows(10), null, chat, loadWorldbook), fetch, sleep: noSleep },
    );
    expect(loadWorldbook).toHaveBeenCalledTimes(1);
    expect(loadWorldbook.mock.calls[0][0]).toBe('回复甲\n回复乙\n最新输入');
    const state = JSON.parse(fetch.mock.calls[0][1].body).state as string;
    expect(state).toContain('旧宅是沈家祖产');
    expect(state.indexOf('旧宅是沈家祖产')).toBeLessThan(state.indexOf('回复甲'));
    expect(result.status === 'ok' && result.worldbookChars).toBe('旧宅是沈家祖产'.length);
  });

  it('没有世界书条目可带时前文里不留空的世界书段', async () => {
    const fetch = scoringFetch(() => 3);
    const result = await runDecisionRecall_ACU({ userInput: '最新输入', settings: settings() }, { sources: makeSources(makeRows(10)), fetch, sleep: noSleep });
    expect(JSON.parse(fetch.mock.calls[0][1].body).state).not.toContain('世界书');
    expect(result.status === 'ok' && result.worldbookChars).toBe(0);
  });

  it('世界书读取挂起时停止本轮，迟到结果也不会触发评分', async () => {
    const controller = new AbortController();
    let completeWorldbook!: (content: string) => void;
    const loadWorldbook = vi.fn(() => new Promise<string>(resolve => { completeWorldbook = resolve; }));
    const fetch = scoringFetch(() => 3);
    const run = runDecisionRecall_ACU(
      { userInput: '旧宅', settings: settings(), signal: controller.signal },
      { sources: makeSources(makeRows(10), null, [], loadWorldbook), fetch, sleep: noSleep },
    );
    await vi.waitFor(() => expect(loadWorldbook).toHaveBeenCalledOnce());
    controller.abort();
    const settled = vi.fn();
    void run.then(settled);
    try {
      await vi.waitFor(() => expect(settled).toHaveBeenCalledExactlyOnceWith({ status: 'aborted' }), { timeout: 250 });
    } finally {
      completeWorldbook('迟到的设定');
      await run;
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('不需要打分（候选不超过召回条数）或接口没填好时不读世界书', async () => {
    const loadWorldbook = vi.fn(async (_scanText: string) => '设定');
    const fetch = scoringFetch(() => 3);
    await runDecisionRecall_ACU({ userInput: 'x', settings: settings() }, { sources: makeSources(makeRows(6), null, [], loadWorldbook), fetch, sleep: noSleep });
    await runDecisionRecall_ACU(
      { userInput: 'x', settings: settings({ siliconflowApiKey: '' }) },
      { sources: makeSources(makeRows(12), null, [], loadWorldbook), fetch, sleep: noSleep },
    );
    expect(loadWorldbook).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('前文只在 state 里放一次：两楼 AI 回复加用户最新输入', async () => {
    const fetch = scoringFetch(() => 3);
    const chat = [{ is_user: false, mes: '回复甲' }, { is_user: true, mes: '问' }, { is_user: false, mes: '回复乙' }];
    await runDecisionRecall_ACU({ userInput: '最新输入', settings: settings() }, { sources: makeSources(makeRows(10), null, chat), fetch, sleep: noSleep });
    const body = JSON.parse(fetch.mock.calls[0][1].body);
    expect(body.state).toContain('回复甲');
    expect(body.state).toContain('回复乙');
    expect(body.state).toContain('最新输入');
    expect(body.model).toBe('SemIf');
  });

  it('参考最近几楼 AI 回复可调：0 楼时只带用户输入，3 楼时带最近 3 楼', async () => {
    const chat = [
      { is_user: false, mes: '回复一' }, { is_user: true, mes: '问' },
      { is_user: false, mes: '回复二' }, { is_user: false, mes: '回复三' }, { is_user: false, mes: '回复四' },
    ];
    const none = scoringFetch(() => 3);
    await runDecisionRecall_ACU({ userInput: '最新输入', settings: settings({ contextAiFloors: 0 }) }, { sources: makeSources(makeRows(10), null, chat), fetch: none, sleep: noSleep });
    const noneState = JSON.parse(none.mock.calls[0][1].body).state as string;
    expect(noneState).toContain('最新输入');
    expect(noneState).not.toContain('回复');

    const three = scoringFetch(() => 3);
    await runDecisionRecall_ACU({ userInput: '最新输入', settings: settings({ contextAiFloors: 3 }) }, { sources: makeSources(makeRows(10), null, chat), fetch: three, sleep: noSleep });
    const threeState = JSON.parse(three.mock.calls[0][1].body).state as string;
    expect(threeState).toContain('回复二');
    expect(threeState).toContain('回复四');
    expect(threeState).not.toContain('回复一');
  });

  it('每组 20 条：45 条候选分 3 组，最多同时发 3 组', async () => {
    let inFlight = 0;
    let peak = 0;
    const base = scoringFetch(() => 2);
    const fetch = vi.fn(async (url: string, init: any) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, 5));
      inFlight -= 1;
      return base(url, init);
    });
    const result = await runDecisionRecall_ACU({ userInput: 'x', settings: settings() }, { sources: makeSources(makeRows(50)), fetch, sleep: noSleep });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls.map(call => Object.keys(JSON.parse(call[1].body).questions).length)).toEqual([20, 20, 5]);
    expect(peak).toBeLessThanOrEqual(3);
    expect(result.status === 'ok' && result.batchCount).toBe(3);
  });

  it('交火开着时只从它筛过的纪要索引里选，固定的最新 5 条照样带上', async () => {
    const fetch = scoringFetch(() => 3);
    const index = '| 时间 | 地点 | 概要 | 编码索引 |\n| a | b | c | AM0002 |\n| a | b | c | AM0003 |\n| a | b | c | AM0004 |\n| a | b | c | AM0005 |';
    const result = await runDecisionRecall_ACU({ userInput: 'x', settings: settings() }, { sources: makeSources(makeRows(30), index), fetch, sleep: noSleep });
    expect(result.status === 'ok' && result.candidateSource).toBe('crossfire_index');
    if (result.status !== 'ok') return;
    expect(result.candidateCount).toBe(4);
    expect(codes(result.selected)).toEqual(['AM0003', 'AM0004', 'AM0005', 'AM0026', 'AM0027', 'AM0028', 'AM0029', 'AM0030']);
  });

  it('候选不超过召回条数时不打分、不发请求，全部带上', async () => {
    const fetch = scoringFetch(() => 3);
    const result = await runDecisionRecall_ACU({ userInput: 'x', settings: settings({ recallCount: 10 }) }, { sources: makeSources(makeRows(12)), fetch, sleep: noSleep });
    expect(fetch).not.toHaveBeenCalled();
    expect(result.status === 'ok' && result.selected.length).toBe(12);
  });

  it('一组失败按重试上限重试，仍失败就跳过这一组，从其余各组凑满条数', async () => {
    const fetch = vi.fn(async (url: string, init: any) => {
      const body = JSON.parse(init.body);
      const firstQuestion = Object.values<any>(body.questions)[0].instructions as string;
      if (firstQuestion.includes('AM0001')) return { ok: false, status: 503, json: async () => ({ message: '过载' }) } as any;
      return scoringFetch(() => 2)(url, init);
    });
    const sleep = vi.fn(noSleep);
    const result = await runDecisionRecall_ACU({ userInput: 'x', settings: settings({ maxRetries: 2 }) }, { sources: makeSources(makeRows(30)), fetch, sleep });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    // 第一组 1 次 + 2 次重试，第二组 1 次
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(result.failedBatchCount).toBe(1);
    expect(result.unscoredCount).toBe(20);
    expect(result.errors[0]).toContain('503');
    expect(result.selected).toHaveLength(8);
    expect(result.selected.every(row => row.rowOrder >= 20)).toBe(true);
  });

  it('重试次数为 0 时失败不重试', async () => {
    const fetch = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) }) as any);
    const result = await runDecisionRecall_ACU({ userInput: 'x', settings: settings({ maxRetries: 0 }) }, { sources: makeSources(makeRows(12)), fetch, sleep: noSleep });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.status === 'ok' && result.failedBatchCount).toBe(1);
    expect(result.status === 'ok' && codes(result.selected)).toEqual(['AM0008', 'AM0009', 'AM0010', 'AM0011', 'AM0012']);
  });

  it('回复里一题都没答也算这一组失败，按上限重试', async () => {
    const fetch = scoringFetch(() => null);
    const result = await runDecisionRecall_ACU({ userInput: 'x', settings: settings({ maxRetries: 1 }) }, { sources: makeSources(makeRows(12)), fetch, sleep: noSleep });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result.status === 'ok' && result.failedBatchCount).toBe(1);
  });

  it('漏答的纪要不带，答了的照常排序', async () => {
    const fetch = scoringFetch(code => (code === 'AM0001' ? null : 3));
    const result = await runDecisionRecall_ACU({ userInput: 'x', settings: settings({ recallCount: 6 }) }, { sources: makeSources(makeRows(12)), fetch, sleep: noSleep });
    expect(result.status === 'ok' && result.unscoredCount).toBe(1);
    expect(result.status === 'ok' && codes(result.selected)).not.toContain('AM0001');
  });

  it('遇到限流（429）时等得更久再重试', async () => {
    const fetch = vi.fn(async () => ({ ok: false, status: 429, json: async () => ({ message: 'TPM limit' }) }) as any);
    const sleep = vi.fn(noSleep);
    await runDecisionRecall_ACU({ userInput: 'x', settings: settings({ maxRetries: 1 }) }, { sources: makeSources(makeRows(12)), fetch, sleep });
    const otherSleep = vi.fn(noSleep);
    const failing = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) }) as any);
    await runDecisionRecall_ACU({ userInput: 'x', settings: settings({ maxRetries: 1 }) }, { sources: makeSources(makeRows(12)), fetch: failing, sleep: otherSleep });
    expect(sleep.mock.calls[0][0]).toBeGreaterThan(otherSleep.mock.calls[0][0]);
  });

  it('没填 Key 时不发请求，只带固定的最新 5 条并标明', async () => {
    const fetch = scoringFetch(() => 3);
    const result = await runDecisionRecall_ACU({ userInput: 'x', settings: settings({ siliconflowApiKey: '' }) }, { sources: makeSources(makeRows(12)), fetch, sleep: noSleep });
    expect(fetch).not.toHaveBeenCalled();
    expect(result.status === 'ok' && result.missingKey).toBe(true);
    expect(result.status === 'ok' && result.selected).toHaveLength(5);
  });

  it('用所选服务商的地址与 Key', async () => {
    const fetch = scoringFetch(() => 3);
    await runDecisionRecall_ACU(
      { userInput: 'x', settings: settings({ provider: 'aihubmix', aihubmixApiKey: 'sk-ahm', aihubmixModel: 'jev-1.14' }) },
      { sources: makeSources(makeRows(12)), fetch, sleep: noSleep },
    );
    expect(fetch.mock.calls[0][0]).toBe('https://aihubmix.com/v1/systemone');
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer sk-ahm');
    expect(JSON.parse(fetch.mock.calls[0][1].body).model).toBe('jev-1.14');
  });

  it('每组条数可调：20 条候选按每组 5 条分 4 组', async () => {
    const fetch = scoringFetch(() => 3);
    const result = await runDecisionRecall_ACU({ userInput: 'x', settings: settings({ batchSize: 5 }) }, { sources: makeSources(makeRows(25)), fetch, sleep: noSleep });
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(Object.keys(JSON.parse(fetch.mock.calls[0][1].body).questions)).toHaveLength(5);
    expect(result.status === 'ok' && result.batchCount).toBe(4);
  });

  it('并发数可调：最多同时发出所填的请求数', async () => {
    let inFlight = 0;
    let peak = 0;
    const scoring = scoringFetch(() => 3);
    const fetch = vi.fn(async (url: string, init: any) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, 5));
      inFlight -= 1;
      return scoring(url, init);
    });
    await runDecisionRecall_ACU({ userInput: 'x', settings: settings({ batchSize: 1, concurrency: 10 }) }, { sources: makeSources(makeRows(35)), fetch, sleep: noSleep });
    expect(fetch).toHaveBeenCalledTimes(30);
    expect(peak).toBe(10);
  });

  it('多次判定：同一组跑 N 次，每条纪要取平均分', async () => {
    const perCall = [5, 3, 1];
    let call = 0;
    const fetch = vi.fn(async (url: string, init: any) => {
      const score = perCall[call++ % perCall.length];
      return scoringFetch(code => (code === 'AM0001' ? score : 2))(url, init);
    });
    const result = await runDecisionRecall_ACU({ userInput: 'x', settings: settings({ judgeRuns: 3 }) }, { sources: makeSources(makeRows(12)), fetch, sleep: noSleep });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.scored.find(entry => entry.row.indexCode === 'AM0001')!.score).toBeCloseTo(3);
    expect(result.scored.find(entry => entry.row.indexCode === 'AM0002')!.score).toBeCloseTo(2);
    expect(result.judgeRuns).toBe(3);
  });

  it('多次判定里失败的那几次不计入平均；全部失败才算这一组失败', async () => {
    let call = 0;
    const fetch = vi.fn(async (url: string, init: any) => {
      call += 1;
      if (call === 1) return { ok: false, status: 500, json: async () => ({}) } as any;
      return scoringFetch(code => (code === 'AM0001' ? 5 : 2))(url, init);
    });
    const result = await runDecisionRecall_ACU({ userInput: 'x', settings: settings({ judgeRuns: 2, maxRetries: 0 }) }, { sources: makeSources(makeRows(12)), fetch, sleep: noSleep });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.failedBatchCount).toBe(0);
    expect(result.failedRunCount).toBe(1);
    expect(result.scored.find(entry => entry.row.indexCode === 'AM0001')!.score).toBeCloseTo(5);
    expect(describeDecisionRecallWarning_ACU(result)).toContain('1/2 次判定失败');

    const failing = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) }) as any);
    const allFailed = await runDecisionRecall_ACU({ userInput: 'x', settings: settings({ judgeRuns: 3, maxRetries: 0 }) }, { sources: makeSources(makeRows(12)), fetch: failing, sleep: noSleep });
    expect(failing).toHaveBeenCalledTimes(3);
    expect(allFailed.status === 'ok' && allFailed.failedBatchCount).toBe(1);
  });

  it('总时限按判定次数放宽：90 秒 × 判定次数', () => {
    expect(resolveDecisionRecallTotalTimeoutMs_ACU(1)).toBe(90000);
    expect(resolveDecisionRecallTotalTimeoutMs_ACU(4)).toBe(360000);
  });

  it('自定义接口：请求发到自己填的地址；Key 留空时不带鉴权头', async () => {
    const fetch = scoringFetch(() => 3);
    const custom = { provider: 'custom', customUrl: 'http://127.0.0.1:8000/v1/systemone', customModel: 'local-decision' };
    await runDecisionRecall_ACU({ userInput: 'x', settings: settings({ ...custom, customApiKey: '' }) }, { sources: makeSources(makeRows(12)), fetch, sleep: noSleep });
    expect(fetch.mock.calls[0][0]).toBe('http://127.0.0.1:8000/v1/systemone');
    expect(fetch.mock.calls[0][1].headers.Authorization).toBeUndefined();
    expect(JSON.parse(fetch.mock.calls[0][1].body).model).toBe('local-decision');

    await runDecisionRecall_ACU({ userInput: 'x', settings: settings({ ...custom, customApiKey: 'sk-relay' }) }, { sources: makeSources(makeRows(12)), fetch, sleep: noSleep });
    expect(fetch.mock.calls[1][1].headers.Authorization).toBe('Bearer sk-relay');
  });

  it('自定义接口没填地址或模型名时不发请求，只带固定的最新 5 条，并提示缺哪一项', async () => {
    const fetch = scoringFetch(() => 3);
    const result = await runDecisionRecall_ACU(
      { userInput: 'x', settings: settings({ provider: 'custom', customUrl: '', customModel: 'jev-latest' }) },
      { sources: makeSources(makeRows(12)), fetch, sleep: noSleep },
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(result.status === 'ok' && result.selected).toHaveLength(5);
    expect(describeDecisionRecallWarning_ACU(result)).toContain('接口地址');
    expect(describeDecisionRecallResult_ACU(result)).toContain('未填 接口地址');
  });

  it('纪要表为空或读不到时跳过，不发请求', async () => {
    const fetch = scoringFetch(() => 3);
    expect((await runDecisionRecall_ACU({ userInput: 'x', settings: settings() }, { sources: makeSources([]), fetch })).status).toBe('skipped');
    const broken: DecisionRecallSources_ACU = { ...makeSources([]), loadRows: async () => ({ rows: [], error: '纪要表缺少编码索引列' }) };
    const result = await runDecisionRecall_ACU({ userInput: 'x', settings: settings() }, { sources: broken, fetch });
    expect(result).toEqual({ status: 'skipped', reason: 'table_unavailable', message: '纪要表缺少编码索引列' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('中途中止时返回 aborted，不再发后面的组', async () => {
    const controller = new AbortController();
    const fetch = vi.fn(async (url: string, init: any) => {
      controller.abort();
      return scoringFetch(() => 3)(url, init);
    });
    const result = await runDecisionRecall_ACU(
      { userInput: 'x', settings: settings(), signal: controller.signal },
      { sources: makeSources(makeRows(100)), fetch, sleep: noSleep },
    );
    expect(result.status).toBe('aborted');
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('Key 无效、没余额或没权限（401 / 402 / 403）时不重试，其余各组也直接按失败处理', async () => {
    for (const status of [401, 402, 403]) {
      const fetch = vi.fn(async () => ({ ok: false, status, json: async () => ({ message: 'invalid api key' }) }) as any);
      const sleep = vi.fn(noSleep);
      const result = await runDecisionRecall_ACU({ userInput: 'x', settings: settings({ maxRetries: 2 }) }, { sources: makeSources(makeRows(205)), fetch, sleep });
      expect(result.status).toBe('ok');
      if (result.status !== 'ok') return;
      // 10 组：同时发出的前 3 组之外不再请求，也不等重试
      expect(fetch.mock.calls.length).toBeLessThanOrEqual(3);
      expect(sleep).not.toHaveBeenCalled();
      expect(result.failedBatchCount).toBe(10);
      expect(result.errors.every(error => error.includes(String(status)))).toBe(true);
      expect(result.selected).toHaveLength(5);
    }
  });

  it('请求本身有问题（400）时这一组不重试，其余各组照常打分', async () => {
    const fetch = vi.fn(async (url: string, init: any) => {
      const firstQuestion = Object.values<any>(JSON.parse(init.body).questions)[0].instructions as string;
      if (firstQuestion.includes('AM0001')) return { ok: false, status: 400, json: async () => ({ message: 'too long' }) } as any;
      return scoringFetch(() => 2)(url, init);
    });
    const sleep = vi.fn(noSleep);
    const result = await runDecisionRecall_ACU({ userInput: 'x', settings: settings({ maxRetries: 2 }) }, { sources: makeSources(makeRows(30)), fetch, sleep });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sleep).not.toHaveBeenCalled();
    expect(result.status === 'ok' && result.failedBatchCount).toBe(1);
  });

  /** 一直不回，直到请求被中止。 */
  const hangingFetch = () => vi.fn((_url: string, init: any) => new Promise<any>((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }));

  it('单次请求超时不重试', async () => {
    const fetch = hangingFetch();
    const result = await runDecisionRecall_ACU(
      { userInput: 'x', settings: settings({ maxRetries: 2 }) },
      { sources: makeSources(makeRows(12)), fetch, sleep: noSleep, timeoutMs: 20 },
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.status === 'ok' && result.failedBatchCount).toBe(1);
    expect(result.status === 'ok' && result.errors[0]).toContain('超时');
  });

  it('整次召回有总时限：到时还没打完分的组按失败处理，照常返回固定的最新 5 条', async () => {
    const fetch = hangingFetch();
    const result = await runDecisionRecall_ACU(
      { userInput: 'x', settings: settings({ maxRetries: 2 }) },
      { sources: makeSources(makeRows(205)), fetch, sleep: noSleep, timeoutMs: 10000, totalTimeoutMs: 30 },
    );
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(3);
    expect(result.failedBatchCount).toBe(10);
    expect(result.errors.join('')).toContain('总时长');
    expect(result.selected).toHaveLength(5);
  });

  it('全部组都失败时提示只带上固定的最新几条，而不是「从其余纪要里选取」', async () => {
    const fetch = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) }) as any);
    const result = await runDecisionRecall_ACU({ userInput: 'x', settings: settings({ maxRetries: 0 }) }, { sources: makeSources(makeRows(30)), fetch, sleep: noSleep });
    const warning = describeDecisionRecallWarning_ACU(result);
    expect(warning).toContain('全部');
    expect(warning).toContain('只带上最新 5 条');
    expect(warning).not.toContain('从其余纪要里选取');
  });

  it('模型漏答了部分纪要时提示这些纪要没参与挑选', async () => {
    const fetch = scoringFetch(code => (code === 'AM0001' || code === 'AM0002' ? null : 3));
    const result = await runDecisionRecall_ACU({ userInput: 'x', settings: settings() }, { sources: makeSources(makeRows(12)), fetch, sleep: noSleep });
    expect(describeDecisionRecallWarning_ACU(result)).toContain('漏答了 2 条');
  });

  it('失败原因去重后列出，并去掉其中的 Key', async () => {
    const fetch = vi.fn(async () => ({ ok: false, status: 401, json: async () => ({ message: 'invalid api key sk-abcdefghijklmnopqrstuvwxyz123456' }) }) as any);
    const result = await runDecisionRecall_ACU({ userInput: 'x', settings: settings() }, { sources: makeSources(makeRows(65)), fetch, sleep: noSleep });
    const text = describeDecisionRecallErrors_ACU(result);
    expect(text).toContain('HTTP 401');
    expect(text.match(/HTTP 401/g)).toHaveLength(1);
    expect(text).not.toContain('abcdefghijklmnopqrstuvwxyz123456');
  });

  it('运行日志摘要写明候选来源、分组、失败与带上的编码', async () => {
    const fetch = scoringFetch(() => 4);
    const result = await runDecisionRecall_ACU({ userInput: 'x', settings: settings() }, { sources: makeSources(makeRows(12)), fetch, sleep: noSleep });
    const text = describeDecisionRecallResult_ACU(result);
    expect(text).toContain('全部纪要');
    expect(text).toContain('分 1 组');
    expect(text).toContain('AM0012');
  });
});

describe('collectIndexedCodes_ACU', () => {
  const rows = makeRows(5);
  it('只认作为独立单元格出现的编码', () => {
    expect([...collectIndexedCodes_ACU('| x | AM0002 |\n| y | AM0004,AM0005 |', rows)!]).toEqual(['AM0002', 'AM0004', 'AM0005']);
  });
  it('一个都对不上或没有索引时返回 null（退回全部纪要）', () => {
    expect(collectIndexedCodes_ACU('| 没有编码 |', rows)).toBeNull();
    expect(collectIndexedCodes_ACU(null, rows)).toBeNull();
  });
});

describe('注入内容', () => {
  it('召回编码块是与模型回复同形的 recall 标签，一行一个编码', () => {
    expect(buildDecisionRecallTagBlock_ACU(['AM0001', 'AM0003'])).toBe('<recall>\nAM0001\nAM0003\n</recall>');
  });

  it('默认指令：用户输入替换 $8，编码块替换占位符', () => {
    const text = buildDecisionRecallFinalMessage_ACU(DEFAULT_DECISION_RECALL_DIRECTIVE_ACU, '我推开门', ['AM0002']);
    expect(text).toContain('<本轮用户输入>\n我推开门\n</本轮用户输入>');
    expect(text).toContain('<recall>\nAM0002\n</recall>');
    expect(text).not.toContain('$8');
    expect(text).not.toContain('{{recall}}');
  });

  it('指令里没有编码块占位符时追加在末尾；没有 $8 时把用户输入放在最前面', () => {
    expect(buildDecisionRecallFinalMessage_ACU('输入：$8', '你好', ['AM0001'])).toBe('输入：你好\n<recall>\nAM0001\n</recall>');
    expect(buildDecisionRecallFinalMessage_ACU('记忆：{{recall}}', '你好', ['AM0001'])).toBe('你好\n\n记忆：<recall>\nAM0001\n</recall>');
  });

  it('用户输入里碰巧带占位符字样也不会被二次替换', () => {
    const text = buildDecisionRecallFinalMessage_ACU('$8\n{{recall}}', '原样输出 {{recall}} 和 $8', ['AM0001']);
    expect(text.startsWith('原样输出 {{recall}} 和 $8\n')).toBe(true);
  });
});

describe('本地算法召回', () => {
  it('只用当前纪要与前文，绕过交火、世界书和一切评分请求', async () => {
    const rows = makeRows(12);
    rows[0].summary = '与林晚的约定';
    rows[0].chronicleText = '在白鸦港托付一块银色怀表';
    rows[1].summary = '林晚吃了早餐';
    const sources = makeSources(rows, null, [{ is_user: false, mes: '林晚走近' }]);
    sources.loadCrossfireIndexContent = vi.fn(async () => '| 无关 | AM0002 |');
    sources.loadWorldbookContent = vi.fn(async () => '无关');
    const fetch = vi.fn();
    const result = await runDecisionRecall_ACU({
      settings: settings({ engine: 'local', localFixedCount: 1, recallCount: 1 }),
      userInput: '那块怀表还在吗？',
    }, { sources, fetch });
    expect(fetch).not.toHaveBeenCalled();
    expect(sources.loadCrossfireIndexContent).not.toHaveBeenCalled();
    expect(sources.loadWorldbookContent).not.toHaveBeenCalled();
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.selected.map(row => row.indexCode)).toEqual(['AM0001', 'AM0012']);
    expect(result.scored[0].reasons?.join('')).toContain('怀表');
    expect(describeDecisionRecallResult_ACU(result)).toContain('本地');
  });

  it('无关内容不凑数，允许不固定近期纪要，空结果保留用户输入', async () => {
    const result = await runDecisionRecall_ACU({ userInput: '下雪了', settings: settings({ engine: 'local', localFixedCount: 0 }) },
      { sources: makeSources(makeRows(3)), fetch: vi.fn() });
    expect(result).toMatchObject({ status: 'ok', selected: [], fixed: [] });
  });
});
