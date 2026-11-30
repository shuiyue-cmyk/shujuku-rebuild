
import { describe, it, beforeAll, expect, vi } from 'vitest';
import { buildLongHistoryFixture_ACU } from '../service/table/v2-long-history-fixture';
import { loadTableStateFromFramesV2Detailed_ACU, loadTableStatesAtBoundariesFromFramesV2Detailed_ACU } from '../../src/service/table/storage-frame-v2-replay';

vi.mock('../../src/shared/utils', async () => {
  const actual = await vi.importActual<any>('../../src/shared/utils');
  return { ...actual, logDebug_ACU: () => {}, logWarn_ACU: () => {} };
});

describe('阶段 J：长历史 replay 性能基准（本地可复现）', () => {
  let chat: any[];

  beforeAll(() => {
    chat = buildLongHistoryFixture_ACU().chat;
  });

  it('阶段 H：多 boundary 一次前向捕获 vs 逐次冷 replay 的耗时与结果一致性', async () => {
    const boundaries = [10, 30, 50];
    const startFwd = performance.now();
    const fwd = await loadTableStatesAtBoundariesFromFramesV2Detailed_ACU(chat, '', boundaries, {
      updateRuntimeState: false,
    });
    const fwdElapsed = performance.now() - startFwd;
    const startSeq = performance.now();
    const seq = new Map<number, any>();
    for (const boundary of boundaries) {
      seq.set(boundary, await loadTableStateFromFramesV2Detailed_ACU(chat, '', {
        updateRuntimeState: false,
        maxMessageIndex: boundary,
      }));
    }
    const seqElapsed = performance.now() - startSeq;
    for (const boundary of boundaries) {
      expect(fwd.get(boundary)?.data, `boundary ${boundary}：前向捕获与逐次冷 replay 结果不一致`).toEqual(
        seq.get(boundary)?.data,
      );
    }
    console.table({
      forward_capture: { elapsedMs: fwdElapsed.toFixed(1), boundaryCount: fwd.size },
      sequential_cold: { elapsedMs: seqElapsed.toFixed(1), boundaryCount: seq.size },
    });
  });

  it('读取长聊天开头的两份快照', async () => {
    // 计时仅作比较。回归门槛是结果一致，以及下一个用例对实际执行范围的断言。
    const boundaries = [0, 1];
    const options = { updateRuntimeState: false, compatibilityMode: 'disabled' } as const;
    const expected = await Promise.all(boundaries.map(maxMessageIndex =>
      loadTableStateFromFramesV2Detailed_ACU(chat, '', { ...options, maxMessageIndex }),
    ));
    const elapsed = [];
    for (let run = 0; run < 5; run += 1) {
      const start = performance.now();
      const snapshots = await loadTableStatesAtBoundariesFromFramesV2Detailed_ACU(chat, '', boundaries, options);
      elapsed.push(performance.now() - start);
      expect(boundaries.map(index => snapshots.get(index)?.data)).toEqual(expected.map(result => result?.data));
    }
    console.log(`early_snapshots_median_ms=${elapsed.sort((left, right) => left - right)[2].toFixed(3)}`);
  });

  it('读取早期快照时不执行请求范围之后的历史操作', async () => {
    const applied: number[] = [];
    await loadTableStatesAtBoundariesFromFramesV2Detailed_ACU(chat, '', [0, 1], {
      updateRuntimeState: false,
      onEntryApplied: ({ messageIndex }) => { applied.push(messageIndex); },
    });
    expect(applied).toEqual([1]);
  });
});
