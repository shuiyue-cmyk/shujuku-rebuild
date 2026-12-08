import { describe, it, expect } from 'vitest';
import { __getWorkerCodeForTests_ACU } from '../../../src/service/workers/worker-pool';

interface ScanPayload {
  allEntries: Array<{ content?: string; prevent_recursion?: boolean; exclude_recursion?: boolean }>;
  baseScanText: string;
  triggeredIndexes: number[];
  keywordEntries: Array<{ index: number; keywords: string[] }>;
}

function runWorkerScan(payload: ScanPayload): number[] {
  let posted: any = null;
  const fakeSelf: any = {
    onmessage: null,
    postMessage(msg: any) {
      posted = msg;
    },
  };
  const fn = new Function('self', __getWorkerCodeForTests_ACU());
  fn(fakeSelf);
  fakeSelf.onmessage({ data: { id: 'test-1', type: 'worldbookScan', payload } });
  if (!posted?.success) {
    throw new Error(posted?.error || 'worker scan failed');
  }
  return posted.result.triggered;
}

describe('worker-pool worldbookScan', () => {
  it('supports multi-depth incremental recursion with prevent_recursion and exclude_recursion', () => {
    const payload: ScanPayload = {
      baseScanText: 'hero visits village',
      allEntries: [
        { content: 'seed mentions dragon' }, // 0 (already triggered)
        { content: 'dragon guards sword' }, // 1 (triggered by 0)
        { content: 'sword awakens phoenix', prevent_recursion: true }, // 2 (triggered by 1, blocks further recursion)
        { content: 'phoenix lore' }, // 3 (should NOT trigger because 2 has prevent_recursion)
        { content: 'dragon only in base', exclude_recursion: true }, // 4 (should NOT trigger because dragon is not in base)
        { content: 'village history', exclude_recursion: true }, // 5 (triggers from base)
      ],
      triggeredIndexes: [0],
      keywordEntries: [
        { index: 1, keywords: ['dragon'] },
        { index: 2, keywords: ['sword'] },
        { index: 3, keywords: ['phoenix'] },
        { index: 4, keywords: ['dragon'] },
        { index: 5, keywords: ['village'] },
      ],
    };

    const triggered = runWorkerScan(payload).sort((a, b) => a - b);
    expect(triggered).toEqual([0, 1, 2, 5]);
  });

  it('handles overlapping keywords in Aho-Corasick BFS failure links without cycles', () => {
    const payload: ScanPayload = {
      baseScanText: 'ushers',
      allEntries: [
        { content: 'entry he' },
        { content: 'entry she' },
        { content: 'entry hers -> triggers next_kw' },
        { content: 'entry next_kw -> loops back to she' },
      ],
      triggeredIndexes: [],
      keywordEntries: [
        { index: 0, keywords: ['he'] },
        { index: 1, keywords: ['she'] },
        { index: 2, keywords: ['hers'] },
        { index: 3, keywords: ['next_kw'] },
      ],
    };

    const triggered = runWorkerScan(payload).sort((a, b) => a - b);
    expect(triggered).toEqual([0, 1, 2, 3]);
  });
});
