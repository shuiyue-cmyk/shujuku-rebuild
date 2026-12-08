import type { ContinuationTask_ACU } from './model';

export const MAX_CONTINUATION_TIMELINE_ENTRIES_ACU = 200;

/**
 * 时间线不只是日志：turn_completed 是阶段进度的事实来源，stage.progressAdjustments / task.progressSelections
 * 的 timelineOffset 又按时间线下标定位。因此只裁掉旧的非完成记录，并把所有偏移重映射到裁剪后的下标。
 */
export function compactContinuationTimeline_ACU<T extends ContinuationTask_ACU>(task: T): T {
  const oldLength = task.timeline.length;
  if (oldLength <= MAX_CONTINUATION_TIMELINE_ENTRIES_ACU) return task;

  const completedCount = task.timeline.reduce((count, entry) => count + (entry.kind === 'turn_completed' ? 1 : 0), 0);
  let otherBudget = Math.max(0, MAX_CONTINUATION_TIMELINE_ENTRIES_ACU - completedCount);
  const keep = new Array<boolean>(oldLength);
  for (let index = oldLength - 1; index >= 0; index -= 1) {
    if (task.timeline[index].kind === 'turn_completed') {
      keep[index] = true;
    } else if (otherBudget > 0) {
      keep[index] = true;
      otherBudget -= 1;
    } else {
      keep[index] = false;
    }
  }

  const keptBefore = new Array<number>(oldLength + 1);
  keptBefore[0] = 0;
  for (let index = 0; index < oldLength; index += 1) keptBefore[index + 1] = keptBefore[index] + (keep[index] ? 1 : 0);
  if (keptBefore[oldLength] === oldLength) return task;

  const rebase = (offset: number): number => keptBefore[Math.min(Math.max(offset, 0), oldLength)];
  const stages = task.stages.map(stage => stage.progressAdjustments
    ? { ...stage, progressAdjustments: stage.progressAdjustments.map(item => ({ ...item, timelineOffset: rebase(item.timelineOffset) })) }
    : stage);
  return {
    ...task,
    stages,
    timeline: task.timeline.filter((_, index) => keep[index]),
    ...(task.progressSelections
      ? { progressSelections: task.progressSelections.map(item => ({ ...item, timelineOffset: rebase(item.timelineOffset) })) }
      : {}),
  };
}
