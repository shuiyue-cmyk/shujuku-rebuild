import { describe, expect, it } from 'vitest';

import { MAX_CONTINUATION_TIMELINE_ENTRIES_ACU, compactContinuationTimeline_ACU } from '../../../src/service/continuation/continuation-timeline';
import { validateContinuationEnvelope_ACU } from '../../../src/service/continuation/continuation-store';
import { buildDefaultContinuationSettings_ACU } from '../../../src/service/continuation/defaults';
import { reconcileTaskCursorFromChat_ACU } from '../../../src/service/continuation/stage-cursor';
import type { ContinuationEnvelope_ACU, ContinuationStage_ACU, ContinuationTask_ACU } from '../../../src/service/continuation/model';

type Entry = ContinuationTask_ACU['timeline'][number];

function stageOf(stageNumber: number, totalTurns: number, extra: Partial<ContinuationStage_ACU> = {}): ContinuationStage_ACU {
  return {
    stageId: `stage-${stageNumber}`,
    stageNumber,
    status: 'running',
    activeRevision: 1,
    revisions: [{
      revision: 1,
      createdAt: 1,
      reason: 'initial',
      replanInstruction: '',
      frozen: true,
      outline: {
        schemaVersion: 1,
        title: '阶段',
        goal: '目标',
        totalTurns,
        nodes: [{ id: `node-${stageNumber}`, title: '节点', goal: '节点目标', suggestedTurns: totalTurns, turns: Array.from({ length: totalTurns }, (_, index) => ({ id: `s${stageNumber}-t${index + 1}`, goal: `轮次 ${index + 1}` })) }],
      },
    }],
    activeNodeIndex: 0,
    activeTurnIndex: 0,
    completedTurns: 0,
    chronicleStartCount: 0,
    chronicleEndCount: null,
    chronicleAddedCount: null,
    chronicleRange: null,
    ...extra,
  } as ContinuationStage_ACU;
}

function entry(index: number, kind: Entry['kind'], fields: Partial<Entry> = {}): Entry {
  return { id: `tl-${index}`, at: 1, kind, ...fields } as Entry;
}

function completion(index: number, stageNumber: number, turnNumber: number): Entry {
  return entry(index, 'turn_completed', { stageId: `stage-${stageNumber}`, turnId: `s${stageNumber}-t${turnNumber}`, messageIndex: index });
}

function taskOf(timeline: Entry[], stages: ContinuationStage_ACU[], extra: Partial<ContinuationTask_ACU> = {}): ContinuationTask_ACU {
  return {
    taskId: 'task-1',
    originInstruction: '推进',
    status: 'paused',
    createdAt: 1,
    updatedAt: 2,
    runStartedAt: 1,
    deadlineAt: null,
    runStageCount: stages.length,
    activeStageId: stages[stages.length - 1].stageId,
    stages,
    timeline,
    stopReason: null,
    lastError: null,
    ...extra,
  };
}

function noisyTimeline(length: number, completions: Record<number, [number, number]>): Entry[] {
  return Array.from({ length }, (_, index) => {
    const done = completions[index];
    if (done) return completion(index, done[0], done[1]);
    return entry(index, index === 0 ? 'task_created' : index % 2 ? 'turn_sent' : 'turn_retry');
  });
}

function buildOffsetTask(): ContinuationTask_ACU {
  const timeline = noisyTimeline(260, { 50: [1, 1], 120: [1, 2], 180: [1, 3], 240: [1, 4], 245: [2, 1], 249: [2, 2] });
  const stages = [
    stageOf(1, 6, { progressAdjustments: [{ revision: 1, completedTurns: 2, timelineOffset: 100, messageIndex: 99, reason: '校准' }] }),
    stageOf(2, 8, { progressAdjustments: [{ revision: 1, completedTurns: 1, timelineOffset: 246, messageIndex: 245, reason: '校准' }] }),
  ];
  return taskOf(timeline, stages, {
    progressSelections: [
      { stageId: 'stage-1', messageIndex: 10, timelineOffset: 0 },
      { stageId: 'stage-2', messageIndex: 245, timelineOffset: 246 },
      { stageId: 'stage-2', messageIndex: 250, timelineOffset: 260 },
    ],
  });
}

function stageSummary(task: ContinuationTask_ACU): unknown {
  return task.stages.map(stage => ({ id: stage.stageId, done: stage.completedTurns, node: stage.activeNodeIndex, turn: stage.activeTurnIndex, status: stage.status }));
}

describe('compactContinuationTimeline_ACU', () => {
  it('不超上限时原样返回同一对象', () => {
    const task = taskOf(noisyTimeline(MAX_CONTINUATION_TIMELINE_ENTRIES_ACU, {}), [stageOf(1, 6)]);
    expect(compactContinuationTimeline_ACU(task)).toBe(task);
  });

  it('超上限时只保留最近的非完成记录，总数不超过上限', () => {
    const task = buildOffsetTask();
    const compacted = compactContinuationTimeline_ACU(task);
    expect(compacted.timeline).toHaveLength(MAX_CONTINUATION_TIMELINE_ENTRIES_ACU);
    const others = task.timeline.filter(item => item.kind !== 'turn_completed');
    const keptOthers = compacted.timeline.filter(item => item.kind !== 'turn_completed');
    expect(keptOthers.map(item => item.id)).toEqual(others.slice(-keptOthers.length).map(item => item.id));
    expect(compacted.timeline.map(item => item.id)).toEqual([...compacted.timeline].sort((a, b) => Number(a.id.slice(3)) - Number(b.id.slice(3))).map(item => item.id));
  });

  it('保留全部 turn_completed；仅完成记录就超上限时全部保留', () => {
    const task = buildOffsetTask();
    const compacted = compactContinuationTimeline_ACU(task);
    expect(compacted.timeline.filter(item => item.kind === 'turn_completed')).toEqual(task.timeline.filter(item => item.kind === 'turn_completed'));

    const completions = Object.fromEntries(Array.from({ length: 250 }, (_, index) => [index, [1, 1] as [number, number]]));
    const heavy = taskOf(noisyTimeline(260, completions), [stageOf(1, 6)]);
    const heavyCompacted = compactContinuationTimeline_ACU(heavy);
    expect(heavyCompacted.timeline).toHaveLength(250);
    expect(heavyCompacted.timeline.every(item => item.kind === 'turn_completed')).toBe(true);
  });

  it('timelineOffset 重映射到保留下标，阶段游标调和结果不变', () => {
    const task = buildOffsetTask();
    const compacted = compactContinuationTimeline_ACU(task);
    expect(compacted.timeline.length).toBeLessThan(task.timeline.length);

    const before = reconcileTaskCursorFromChat_ACU(task, 300);
    const after = reconcileTaskCursorFromChat_ACU(compacted, 300);
    expect(stageSummary(after)).toEqual(stageSummary(before));
    expect(after.activeStageId).toBe(before.activeStageId);
    expect(stageSummary(before)).toEqual([
      { id: 'stage-1', done: 5, node: 0, turn: 5, status: 'running' },
      { id: 'stage-2', done: 2, node: 0, turn: 2, status: 'running' },
    ]);

    for (const stage of compacted.stages) {
      for (const adjustment of stage.progressAdjustments ?? []) expect(adjustment.timelineOffset).toBeLessThanOrEqual(compacted.timeline.length);
    }
    const oldAdjustment = task.stages[0].progressAdjustments![0].timelineOffset;
    const newAdjustment = compacted.stages[0].progressAdjustments![0].timelineOffset;
    const completionsAfter = (timeline: Entry[], offset: number) => timeline.slice(offset).filter(item => item.kind === 'turn_completed').map(item => item.id);
    expect(completionsAfter(compacted.timeline, newAdjustment)).toEqual(completionsAfter(task.timeline, oldAdjustment));
    expect(compacted.progressSelections![0].timelineOffset).toBe(0);
    expect(compacted.progressSelections![2].timelineOffset).toBe(compacted.timeline.length);
  });

  it('不修改入参', () => {
    const task = buildOffsetTask();
    const snapshot = JSON.stringify(task);
    compactContinuationTimeline_ACU(task);
    expect(JSON.stringify(task)).toBe(snapshot);
  });

  it('压缩后的信封仍通过持久化校验', () => {
    const task = buildOffsetTask();
    const envelope = { schemaVersion: 1, settings: buildDefaultContinuationSettings_ACU(), activeTask: compactContinuationTimeline_ACU(task) } as ContinuationEnvelope_ACU;
    const validated = validateContinuationEnvelope_ACU(JSON.parse(JSON.stringify(envelope)));
    expect(validated.activeTask!.timeline).toHaveLength(envelope.activeTask!.timeline.length);

    const uncompacted = { ...envelope, activeTask: { ...compactContinuationTimeline_ACU(task), progressSelections: task.progressSelections } } as ContinuationEnvelope_ACU;
    expect(() => validateContinuationEnvelope_ACU(JSON.parse(JSON.stringify(uncompacted)))).toThrow();
  });
});
