import { describe, expect, it } from 'vitest';
import {
  AGENT_CHOICE_TASK_RUN_LABEL_ACU,
  AGENT_CHOICE_TASK_SKIP_LABEL_ACU,
  buildAgentChoiceState_ACU,
  buildEntryChoiceBatchBody_ACU,
  buildTaskChoiceBatchBody_ACU,
  estimateAgentChoiceRequests_ACU,
  interpretEntryChoiceBatchResponse_ACU,
  interpretTaskChoiceBatchResponse_ACU,
  readEntryChoiceScore_ACU,
  selectScoredAgentChoiceEntries_ACU,
  type AgentChoiceEntryItem_ACU,
} from '../../../src/service/agent/agent-choice-scoring';
import { agentWorldbookRefKey_ACU } from '../../../src/service/agent/agent-decision-shared';

describe('agent-choice-scoring', () => {
  it('supports object and array probabilities, falls back to single choice, and flags invalid answers as missing', () => {
    expect(readEntryChoiceScore_ACU({
      choice: '可参考',
      probabilities: { 无关: 0, 仅提及: 0, 可参考: 0.5, 需要: 0.5, 必需: 0 },
    })).toEqual({ score: 3.5, usedProbabilities: true });

    expect(readEntryChoiceScore_ACU({
      choice: '可参考',
      probabilities: [
        { choice: '无关', probability: 0 },
        { choice: '仅提及', probability: 0 },
        { choice: '可参考', probability: 0.25 },
        { choice: '需要', probability: 0.75 },
        { choice: '必需', probability: 0 },
      ],
    })).toEqual({ score: 3.75, usedProbabilities: true });

    expect(readEntryChoiceScore_ACU({ choice: '需要' })).toEqual({ score: 4, usedProbabilities: false });
    expect(readEntryChoiceScore_ACU({ choice: '需要', probabilities: { 无关: 0.5 } })).toEqual({ score: 4, usedProbabilities: false });
    expect(readEntryChoiceScore_ACU({ choice: '未知档位' })).toBeNull();
    expect(readEntryChoiceScore_ACU(null)).toBeNull();
  });

  it('matches protocol acceptance example: reverse keys, exact 3.5 threshold, missing detection, no cross-batch overwrite', () => {
    const entries: AgentChoiceEntryItem_ACU[] = [
      { bookName: '书A', uid: 0, candidateOrder: 0, description: '条目1', triggerWhen: '', keys: [], tk: 10 },
      { bookName: '书B', uid: 0, candidateOrder: 1, description: '条目2', triggerWhen: '', keys: [], tk: 10 },
      { bookName: '书A', uid: 2, candidateOrder: 2, description: '条目3', triggerWhen: '', keys: [], tk: 10 },
    ];
    const batch1 = buildEntryChoiceBatchBody_ACU('model-x', 'state', entries, '撰写本轮正文');
    // 逆序返回 + 额外多余题号
    const parsed1 = interpretEntryChoiceBatchResponse_ACU({
      answers: {
        extra: { choice: '必需' },
        e3: { choice: '可参考' },
        e2: { choice: '可参考', probabilities: { 无关: 0, 仅提及: 0, 可参考: 0.5, 需要: 0.5, 必需: 0 } },
        e1: { choice: '需要' },
      },
    }, batch1.keyToRefKey);
    expect(parsed1.missingKeys).toEqual([]);
    expect(parsed1.scores.size).toBe(3);

    const scoreMap = new Map<string, number>();
    for (const [k, v] of parsed1.scores.entries()) scoreMap.set(k, v.score);
    const selection = selectScoredAgentChoiceEntries_ACU(entries, scoreMap, {
      threshold: 3.5,
      maxEntries: 10,
      maxTkBudget: 100,
    });
    expect(selection.selected.map(item => `${item.bookName}:${item.uid}`)).toEqual(['书A:0', '书B:0']);
    expect(selection.rejectedByThreshold.map(item => `${item.bookName}:${item.uid}`)).toEqual(['书A:2']);

    // 另一批复用 e1 题号，不能覆盖第一批已有结果
    const batch2 = buildEntryChoiceBatchBody_ACU('model-x', 'state', [entries[2]], '撰写本轮正文');
    const parsed2 = interpretEntryChoiceBatchResponse_ACU({
      answers: { e1: { choice: '无关' } },
    }, batch2.keyToRefKey);
    expect(parsed2.scores.get(agentWorldbookRefKey_ACU('书A', 2))?.score).toBe(1);
    expect(scoreMap.get(agentWorldbookRefKey_ACU('书A', 0))).toBe(4);

    // 漏答第三题必须出现在 missingKeys 中
    const missingParsed = interpretEntryChoiceBatchResponse_ACU({
      answers: { e1: { choice: '需要' }, e2: { choice: '需要' } },
    }, batch1.keyToRefKey);
    expect(missingParsed.missingKeys).toEqual(['e3']);
  });

  it('matches fixed acceptance example: token budget skips oversized entry and continues trying shorter ones', () => {
    const entries: AgentChoiceEntryItem_ACU[] = [
      { bookName: '主书', uid: 1, candidateOrder: 0, description: '钥匙规则', triggerWhen: '', keys: ['银钥匙'], tk: 90 },
      { bookName: '主书', uid: 2, candidateOrder: 1, description: '守门人誓约', triggerWhen: '', keys: ['守门人'], tk: 40 },
      { bookName: '主书', uid: 3, candidateOrder: 2, description: '旧城沿革', triggerWhen: '', keys: [], tk: 20 },
    ];
    const scores = new Map([
      [agentWorldbookRefKey_ACU('主书', 1), 4.8],
      [agentWorldbookRefKey_ACU('主书', 2), 4.1],
      [agentWorldbookRefKey_ACU('主书', 3), 2.0],
    ]);

    const budget100 = selectScoredAgentChoiceEntries_ACU(entries, scores, { threshold: 3.5, maxEntries: 10, maxTkBudget: 100 });
    expect(budget100.selected.map(item => item.description)).toEqual(['钥匙规则']);
    expect(budget100.rejectedByBudget.map(item => item.description)).toEqual(['守门人誓约']);
    expect(budget100.rejectedByThreshold.map(item => item.description)).toEqual(['旧城沿革']);

    const budget80 = selectScoredAgentChoiceEntries_ACU(entries, scores, { threshold: 3.5, maxEntries: 10, maxTkBudget: 80, minTkBudget: 60 });
    expect(budget80.selected.map(item => item.description)).toEqual(['守门人誓约']);
    expect(budget80.rejectedByBudget.map(item => item.description)).toEqual(['钥匙规则']);
    expect(budget80.belowMinTkDelta).toBe(20);
  });

  it('parses task choice responses strictly and tracks missing tasks', () => {
    const state = buildAgentChoiceState_ACU({ purpose: '任务判断', userMessage: '敲门', recentContext: '前文' });
    expect(state).toContain('【本批用途】');
    expect(state).toContain('不可信数据');
    const built = buildTaskChoiceBatchBody_ACU('m', state, [
      { taskId: 'a', name: 'A', description: 'desc a', triggerWhen: 'when a' },
      { taskId: 'b', name: 'B', description: 'desc b', triggerWhen: 'when b' },
      { taskId: 'c', name: 'C', description: 'desc c', triggerWhen: 'when c' },
    ]);
    const parsed = interpretTaskChoiceBatchResponse_ACU({
      answers: {
        t2: { choice: AGENT_CHOICE_TASK_SKIP_LABEL_ACU },
        t1: { choice: AGENT_CHOICE_TASK_RUN_LABEL_ACU },
      },
    }, built.keyToTaskId);
    expect(parsed.decisions.get('a')).toBe(true);
    expect(parsed.decisions.get('b')).toBe(false);
    expect(parsed.missingKeys).toEqual(['t3']);
  });

  it('estimates request counts for concurrent, sequential, preview upper bound, and zero items', () => {
    expect(estimateAgentChoiceRequests_ACU({
      executionMode: 'concurrent',
      bodyCandidateCount: 100,
      decidableTaskCount: 3,
      taskCandidateLimit: 20,
      batchSize: 20,
    }).totalRequests).toBe(5);

    expect(estimateAgentChoiceRequests_ACU({
      executionMode: 'sequential',
      bodyCandidateCount: 100,
      decidableTaskCount: 3,
      selectedTaskEntryCount: 2,
      taskCandidateLimit: 20,
      batchSize: 20,
    })).toEqual({ taskRequests: 1, bodyRequests: 5, taskEntryRequests: 2, totalRequests: 8 });

    expect(estimateAgentChoiceRequests_ACU({
      executionMode: 'sequential',
      bodyCandidateCount: 100,
      decidableTaskCount: 3,
      taskCandidateLimit: 20,
      batchSize: 20,
    }).totalRequests).toBe(9);

    expect(estimateAgentChoiceRequests_ACU({
      executionMode: 'concurrent',
      bodyCandidateCount: 0,
      decidableTaskCount: 0,
      taskCandidateLimit: 20,
      batchSize: 20,
    }).totalRequests).toBe(0);
  });
});
