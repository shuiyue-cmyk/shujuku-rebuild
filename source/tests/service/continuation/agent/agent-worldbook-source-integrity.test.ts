import { describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({
  entries: vi.fn(),
  bookNames: vi.fn(),
  count: vi.fn(async (text: string) => (text.includes('改') ? 23 : 11)),
}));

vi.mock('../../../../src/service/continuation/agent/agent-token-budget', () => ({ countAgentTokens_ACU: host.count }));
vi.mock('../../../../src/service/continuation/worldbook-context', () => ({
  resolveRelevantBookNames_ACU: host.bookNames,
  normalizeGeneratedComment_ACU: (entry: { comment?: string }) => entry.comment ?? '',
  isSummaryEntryComment_ACU: () => false,
  isSummaryIndexEntryComment_ACU: () => false,
}));
vi.mock('../../../../src/service/worldbook/pipeline', () => ({
  getLorebookEntriesByNames_ACU: host.entries,
  getWorldbookEntryKeywords_ACU: () => [],
}));
vi.mock('../../../../src/service/worldbook/injection-engine-state', () => ({ getIsolationPrefix_ACU: () => '' }));
vi.mock('../../../../src/service/settings/settings-readers', () => ({ getCurrentWorldbookConfig_ACU: () => ({}) }));

import {
  loadAgentWorldbookSnapshot_ACU,
  readEntryTokenCacheStats_ACU,
  renderAgentWorldbookEntries_ACU,
} from '../../../../src/service/continuation/agent/agent-worldbook-read';

async function loadBook(bookName: string, from: number, to: number, contentSize: number): Promise<void> {
  host.bookNames.mockResolvedValue([bookName]);
  host.entries.mockResolvedValue({
    [bookName]: Array.from({ length: to - from + 1 }, (_, index) => ({
      uid: String(from + index),
      comment: '正文',
      enabled: true,
      type: 'constant',
      content: '内'.repeat(contentSize),
    })),
  });
  await loadAgentWorldbookSnapshot_ACU();
}

describe('世界书宿主正文完整性', () => {
  it('预取与精读注入保留宿主正文的首尾空白，仅排除纯空白条目', async () => {
    const content = `  开头\n${'完整正文。'.repeat(1000)}\n结尾  \n`;
    host.bookNames.mockResolvedValue(['设定集']);
    host.entries.mockResolvedValue({
      设定集: [
        { uid: 7, comment: '正文', enabled: true, type: 'constant', content },
        { uid: 8, comment: '空白', enabled: true, type: 'constant', content: ' \n ' },
      ],
    });

    const snapshot = await loadAgentWorldbookSnapshot_ACU();
    expect(snapshot.available).toBe(true);
    expect(snapshot.entries).toHaveLength(1);
    expect(snapshot.entries[0].content).toBe(content);
    expect(renderAgentWorldbookEntries_ACU(snapshot, '设定集', ['7'])).toBe(`### 正文（设定集#7）\n${content}`);
  });

  it('同一条目等长改写后重新计量，未改正文才复用缓存', async () => {
    host.bookNames.mockResolvedValue(['等长改写测试']);
    const entry = (content: string) => ({ uid: 81, comment: '正文', enabled: true, type: 'constant', content });
    host.entries.mockResolvedValue({ 等长改写测试: [entry('原文内容')] });
    host.count.mockClear();

    const first = await loadAgentWorldbookSnapshot_ACU();
    expect(first.entries[0]).toMatchObject({ content: '原文内容', tokens: 11 });

    host.entries.mockResolvedValue({ 等长改写测试: [entry('改写内容')] });
    const second = await loadAgentWorldbookSnapshot_ACU();
    expect(second.entries[0]).toMatchObject({ content: '改写内容', tokens: 23 });

    await loadAgentWorldbookSnapshot_ACU();
    expect(host.count).toHaveBeenCalledTimes(2);
  });

  it('缓存驻留有预算，越界整表清空（判等存正文带来的新攥持必须封顶）', async () => {
    const budget = readEntryTokenCacheStats_ACU().maxRetainedChars;
    expect(budget, '必须声明驻留预算').toBeGreaterThan(0);

    for (let round = 0; round < 10; round++) {
      await loadBook('大书', round * 40 + 1, round * 40 + 40, 20_000);
      const stats = readEntryTokenCacheStats_ACU();
      expect(stats.retainedChars, `第 ${round} 轮后驻留 ${stats.retainedChars} 字符越界`).toBeLessThanOrEqual(budget);
    }

    host.count.mockClear();
    await loadBook('大书', 900, 902, 20_000);
    expect(host.count, '新条目必须各自计量一次').toHaveBeenCalledTimes(3);
    const snapshot = await loadAgentWorldbookSnapshot_ACU();
    expect(snapshot.entries.map(entry => entry.tokens)).toEqual([11, 11, 11]);
  });

  it('同一条目反复改写不虚增驻留计数', async () => {
    host.bookNames.mockResolvedValue(['改写书']);
    const size = 30_000;
    const rewrite = (salt: string) => {
      host.entries.mockResolvedValue({
        改写书: [{ uid: '1', comment: '正文', enabled: true, type: 'constant', content: salt + '内'.repeat(size) }],
      });
    };

    rewrite('a');
    await loadAgentWorldbookSnapshot_ACU();
    const baseline = readEntryTokenCacheStats_ACU();
    for (let round = 0; round < 20; round++) {
      rewrite(String.fromCharCode(98 + round));
      await loadAgentWorldbookSnapshot_ACU();
    }
    const after = readEntryTokenCacheStats_ACU();
    expect(after.entries).toBe(baseline.entries);
    expect(after.retainedChars, `反复改写 20 轮后计数应从 ${baseline.retainedChars} 涨到 ${after.retainedChars}`).toBe(baseline.retainedChars);
  });

  it('纯空白条目不进快照，正文为空的判定按 trim 后结果', async () => {
    host.bookNames.mockResolvedValue(['空白书']);
    host.entries.mockResolvedValue({
      空白书: [
        { uid: 1, comment: 'A', enabled: true, type: 'constant', content: '\n\n  \t ' },
        { uid: 2, comment: 'B', enabled: true, type: 'constant', content: '有正文' },
        { uid: 3, comment: 'C', enabled: true, type: 'constant', content: '' },
      ],
    });
    const snapshot = await loadAgentWorldbookSnapshot_ACU();
    expect(snapshot.entries.map(entry => entry.uid)).toEqual(['2']);
  });
});
