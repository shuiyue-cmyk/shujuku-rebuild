/**
 * tests/service/ai/context-limit-trimmer.test.ts
 * 上下文上限裁剪引擎 单元测试
 */
import { describe, expect, it, vi } from 'vitest';
import { normalizeContextLimitTokens_ACU } from '../../../src/shared/token-estimate';
import {
  classifyWorldbookEntryForTrim_ACU,
  createWorldbookRenderSnapshot_ACU,
  selectMinimalRandomDropsForTier_ACU,
  trimWorldbookContextIfNeeded_ACU,
} from '../../../src/service/ai/context-limit-trimmer';
import { applyExcludeRulesToText_ACU } from '../../../src/service/runtime/helpers-context-tags';

const charCountTokens = async (text: string) => String(text || '').length;

describe('normalizeContextLimitTokens_ACU', () => {
  it('正整数正常保留，浮点向下取整，留空与非法值返回 undefined', () => {
    expect(normalizeContextLimitTokens_ACU(32000)).toBe(32000);
    expect(normalizeContextLimitTokens_ACU('16000')).toBe(16000);
    expect(normalizeContextLimitTokens_ACU(128.9)).toBe(128);
    expect(normalizeContextLimitTokens_ACU('')).toBeUndefined();
    expect(normalizeContextLimitTokens_ACU('   ')).toBeUndefined();
    expect(normalizeContextLimitTokens_ACU(undefined)).toBeUndefined();
    expect(normalizeContextLimitTokens_ACU(null)).toBeUndefined();
    expect(normalizeContextLimitTokens_ACU(0)).toBeUndefined();
    expect(normalizeContextLimitTokens_ACU(-100)).toBeUndefined();
    expect(normalizeContextLimitTokens_ACU(Number.NaN)).toBeUndefined();
    expect(normalizeContextLimitTokens_ACU(true)).toBeUndefined();
    expect(normalizeContextLimitTokens_ACU('abc')).toBeUndefined();
  });
});

describe('classifyWorldbookEntryForTrim_ACU', () => {
  it('按五级优先级正确分类，且保护数据库自生成条目与支持 uid=0', () => {
    const greenlights = new Set(['附加书\u00000']);
    const primaryBook = '主世界书';

    expect(
      classifyWorldbookEntryForTrim_ACU(
        { bookName: '附加书', uid: 0, type: 'keyword', comment: '技能条' },
        primaryBook,
        greenlights,
      ),
    ).toBe('agent_skill');

    expect(
      classifyWorldbookEntryForTrim_ACU(
        { bookName: '附加书', uid: 1, type: 'keyword', comment: '普通绿灯' },
        primaryBook,
        greenlights,
      ),
    ).toBe('additional_green');

    expect(
      classifyWorldbookEntryForTrim_ACU(
        { bookName: '主世界书', uid: 2, type: 'keyword', comment: '主书绿灯' },
        primaryBook,
        greenlights,
      ),
    ).toBe('primary_green');

    expect(
      classifyWorldbookEntryForTrim_ACU(
        { bookName: '附加书', uid: 3, type: 'constant', comment: '附加蓝灯' },
        primaryBook,
        greenlights,
      ),
    ).toBe('additional_blue');

    expect(
      classifyWorldbookEntryForTrim_ACU(
        { bookName: '主世界书', uid: 4, type: 'constant', comment: '主书蓝灯' },
        primaryBook,
        greenlights,
      ),
    ).toBe('primary_blue');

    // 数据库自生成条目受保护
    expect(
      classifyWorldbookEntryForTrim_ACU(
        { bookName: '主世界书', uid: 5, type: 'constant', comment: 'TavernDB-ACU-ReadableDataTable' },
        primaryBook,
        greenlights,
      ),
    ).toBeNull();
    expect(
      classifyWorldbookEntryForTrim_ACU(
        { bookName: '主世界书', uid: 6, type: 'keyword', comment: '总结条目1' },
        primaryBook,
        greenlights,
      ),
    ).toBeNull();
  });
});

describe('selectMinimalRandomDropsForTier_ACU', () => {
  it('kMin=1 时只从单条达标条目中随机挑选 1 条', () => {
    const items = [
      { id: 'small', tokens: 20 },
      { id: 'bigA', tokens: 60 },
      { id: 'bigB', tokens: 80 },
    ];
    const pickedLow = selectMinimalRandomDropsForTier_ACU(items, 50, () => 0.01);
    const pickedHigh = selectMinimalRandomDropsForTier_ACU(items, 50, () => 0.99);
    expect(pickedLow).toHaveLength(1);
    expect(pickedHigh).toHaveLength(1);
    expect(new Set([...pickedLow, ...pickedHigh])).toEqual(new Set(['bigA', 'bigB']));
  });

  it('kMin=2 时在满足达标的两条组合中随机抽取 2 条', () => {
    const items = [
      { id: 'a', tokens: 10 },
      { id: 'b', tokens: 30 },
      { id: 'c', tokens: 35 },
      { id: 'd', tokens: 40 },
    ];
    const seen = new Set<string>();
    for (const r of [0.05, 0.4, 0.75, 0.95]) {
      const picked = selectMinimalRandomDropsForTier_ACU(items, 65, () => r);
      expect(picked).toHaveLength(2);
      const sum = picked.reduce((acc, id) => acc + (items.find(x => x.id === id)?.tokens || 0), 0);
      expect(sum).toBeGreaterThanOrEqual(65);
      seen.add([...picked].sort().join(','));
    }
    expect(seen.size).toBeGreaterThan(1);
  });

  it('kMin>=3 时严格只删最小条数且总和达标并保持随机性', () => {
    const items = [
      { id: 'e1', tokens: 20 },
      { id: 'e2', tokens: 25 },
      { id: 'e3', tokens: 30 },
      { id: 'e4', tokens: 35 },
      { id: 'e5', tokens: 40 },
    ];
    // top3 = 40+35+30 = 105 >= 95，但 top2 = 75 < 95 => kMin = 3
    const seen = new Set<string>();
    for (const r of [0.01, 0.35, 0.65, 0.99]) {
      const picked = selectMinimalRandomDropsForTier_ACU(items, 95, () => r);
      expect(picked).toHaveLength(3);
      const sum = picked.reduce((acc, id) => acc + (items.find(x => x.id === id)?.tokens || 0), 0);
      expect(sum).toBeGreaterThanOrEqual(95);
      seen.add([...picked].sort().join(','));
    }
    expect(seen.size).toBeGreaterThan(1);
  });

  it('整档总和不足时清空整档正 token 条目', () => {
    const items = [
      { id: 'a', tokens: 15 },
      { id: 'b', tokens: 20 },
      { id: 'empty', tokens: 0 },
    ];
    expect(selectMinimalRandomDropsForTier_ACU(items, 100, () => 0.5)).toEqual(['a', 'b']);
  });
});

describe('trimWorldbookContextIfNeeded_ACU', () => {
  it('实际去掉分隔符已达标时不再削减主书', async () => {
    const entries = [
      { bookName: '附加书', uid: 1, type: 'keyword', content: 'a'.repeat(12) },
      { bookName: '主书', uid: 2, type: 'keyword', content: 'b'.repeat(90) },
    ];
    const render = (dropped: ReadonlySet<string>) => [{
      role: 'user',
      content: entries.filter(entry => !dropped.has(`${entry.bookName}\u0000${entry.uid}`)).map(entry => entry.content).join('\n\n'),
    }];
    const result = await trimWorldbookContextIfNeeded_ACU({
      limitTokens: 60,
      initialMessages: render(new Set()),
      sources: [{ entries, occurrences: 1, primaryBookName: '主书' }],
      renderMessages: render,
      sourceLabel: '填表',
      countTokens: async text => Math.ceil(text.length / 1.5),
    });
    expect(result.afterTokens).toBe(60);
    expect(result.droppedKeys).toEqual(['附加书\u00001']);
  });

  it('跳过整档无收益的条目，并继续削减有贡献的条目', async () => {
    const hidden = Array.from({ length: 6 }, (_, uid) => ({
      bookName: '附加书', uid, type: 'keyword', content: '隐藏'.repeat(40),
    }));
    const visible = { bookName: '主书', uid: 6, type: 'keyword', content: '可见'.repeat(20) };
    const render = (dropped: ReadonlySet<string>) => [{
      role: 'user',
      content: dropped.has('主书\u00006') ? '正文' : `正文${visible.content}`,
    }];
    const result = await trimWorldbookContextIfNeeded_ACU({
      limitTokens: 10,
      initialMessages: render(new Set()),
      sources: [{ entries: [...hidden, visible], occurrences: 1, primaryBookName: '主书' }],
      renderMessages: render,
      sourceLabel: '填表',
      countTokens: charCountTokens,
    });
    expect(result.stillOverLimit).toBe(false);
    expect(result.droppedKeys).toEqual(['主书\u00006']);
  });

  it('保留跨条目排除规则的结果，不会重新暴露被排除的内容', () => {
    const entries = [
      { bookName: '附加书', uid: 1, content: '保留<hide>前半段' },
      { bookName: '附加书', uid: 2, content: '后半段</hide>' },
      { bookName: '主书', uid: 3, content: '可以裁剪的正文' },
    ];
    const original = entries.map(entry => entry.content).join('\n\n');
    const snapshot = createWorldbookRenderSnapshot_ACU([original]);
    const text = snapshot.mark(original, { entries, agentGreenlightKeys: [] });
    const filtered = applyExcludeRulesToText_ACU(text, { excludeTags: 'hide' });
    const captured = snapshot.capture([{ role: 'user', content: filtered }]);
    const initial = captured.render(new Set())[0].content;
    expect(initial).toBe(applyExcludeRulesToText_ACU(original, { excludeTags: 'hide' }));
    expect(captured.render(new Set(['主书\u00003']))[0].content.trim()).toBe('保留');
  });

  it('删除同一槽位末尾的条目时一并移除相邻分隔符', () => {
    const entries = [
      { bookName: '书', uid: 1, content: '保留' },
      { bookName: '书', uid: 2, content: '要删' },
      { bookName: '书', uid: 3, content: '也要删' },
    ];
    const original = entries.map(entry => entry.content).join('\n\n');
    const snapshot = createWorldbookRenderSnapshot_ACU([original]);
    const marked = snapshot.mark(original, { entries, agentGreenlightKeys: [] });
    const captured = snapshot.capture([{ role: 'user', content: `前缀${marked}后缀` }]);
    expect(captured.render(new Set())[0].content).toBe(`前缀${original}后缀`);
    expect(captured.render(new Set(['书\u00002', '书\u00003']))[0].content).toBe('前缀保留后缀');
  });

  it('未设置上限时不调用分词器也不触发提示', async () => {
    const countTokens = vi.fn(charCountTokens);
    const notify = vi.fn();
    const initialMessages = [{ role: 'user', content: 'A'.repeat(200) }];

    const result = await trimWorldbookContextIfNeeded_ACU({
      limitTokens: undefined,
      initialMessages,
      sources: [],
      renderMessages: () => initialMessages,
      sourceLabel: '填表',
      countTokens,
      notify,
    });

    expect(result.triggered).toBe(false);
    expect(result.messages).toBe(initialMessages);
    expect(countTokens).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('未超限时只测量一次，不裁剪也不弹窗', async () => {
    const notify = vi.fn();
    const renderMessages = vi.fn();
    const initialMessages = [{ role: 'user', content: 'hello' }];

    const result = await trimWorldbookContextIfNeeded_ACU({
      limitTokens: 100,
      initialMessages,
      sources: [],
      renderMessages,
      sourceLabel: '填表',
      countTokens: charCountTokens,
      notify,
    });

    expect(result.triggered).toBe(false);
    expect(result.beforeTokens).toBe(5);
    expect(renderMessages).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('超限时严格按五级优先级削减并保留数据库自生成条目与弹窗提醒', async () => {
    const entries = [
      { bookName: '附加书', uid: 1, type: 'keyword', comment: 'skill', content: 'S'.repeat(20) },
      { bookName: '附加书', uid: 2, type: 'keyword', comment: 'add-green', content: 'G'.repeat(25) },
      { bookName: '主书', uid: 3, type: 'keyword', comment: 'pri-green', content: 'P'.repeat(25) },
      { bookName: '附加书', uid: 4, type: 'constant', comment: 'add-blue', content: 'B'.repeat(25) },
      { bookName: '主书', uid: 5, type: 'constant', comment: 'pri-blue', content: 'M'.repeat(40) },
      { bookName: '主书', uid: 6, type: 'constant', comment: 'TavernDB-ACU-ReadableDataTable', content: 'D'.repeat(40) },
    ];
    const renderFrom = (dropped: ReadonlySet<string>) => [{
      role: 'user',
      content: entries
        .filter(e => !dropped.has(`${e.bookName}\u0000${e.uid}`))
        .map(e => e.content)
        .join('\n'),
    }];
    const notify = vi.fn();

    // 总长 = 20+25+25+25+40+40 + 5('\n') = 180，上限 105，需裁 >= 75
    // 顺序：skill(20) -> add-green(25) -> pri-green(25) -> add-blue(25)，总节省 95 + 换行 -> 压回 105 内
    const result = await trimWorldbookContextIfNeeded_ACU({
      limitTokens: 105,
      initialMessages: renderFrom(new Set()),
      sources: [{
        entries,
        occurrences: 1,
        primaryBookName: '主书',
        agentGreenlightKeys: ['附加书\u00001'],
      }],
      renderMessages: renderFrom,
      sourceLabel: '剧情推进·规划',
      countTokens: charCountTokens,
      rng: () => 0,
      notify,
    });

    expect(result.triggered).toBe(true);
    expect(result.stillOverLimit).toBe(false);
    expect(result.afterTokens).toBeLessThanOrEqual(105);
    expect(result.droppedKeys).toEqual([
      '附加书\u00001',
      '附加书\u00002',
      '主书\u00003',
      '附加书\u00004',
    ]);
    // 主书蓝灯和数据库自生成条目被保留
    expect(result.messages[0].content).toContain('M'.repeat(40));
    expect(result.messages[0].content).toContain('D'.repeat(40));
    expect(notify).toHaveBeenCalledOnce();
    expect(notify.mock.calls[0][0]).toContain('剧情推进·规划');
    expect(notify.mock.calls[0][0]).toContain('已随机削减 4 条世界书');
  });

  it('同条目同时出现在两个占位符槽位时按出现次数计入节省量并同步移出', async () => {
    const entriesA = [{ bookName: '附加书', uid: 0, type: 'keyword', comment: 'g0', content: 'A'.repeat(30) }];
    const entriesB = [{ bookName: '附加书', uid: 0, type: 'keyword', comment: 'g0', content: 'A'.repeat(30) }];
    const renderFrom = (dropped: ReadonlySet<string>) => {
      const part = dropped.has('附加书\u00000') ? '' : 'A'.repeat(30);
      return [{ role: 'user', content: `BASE|${part}|${part}` }];
    };
    const notify = vi.fn();

    const result = await trimWorldbookContextIfNeeded_ACU({
      limitTokens: 20,
      initialMessages: renderFrom(new Set()),
      sources: [
        { entries: entriesA, occurrences: 1, primaryBookName: '主书' },
        { entries: entriesB, occurrences: 1, primaryBookName: '主书' },
      ],
      renderMessages: renderFrom,
      sourceLabel: '填表',
      countTokens: charCountTokens,
      notify,
    });

    expect(result.droppedKeys).toEqual(['附加书\u00000']);
    expect(result.messages[0].content).toBe('BASE||');
    expect(result.afterTokens).toBe(6);
    expect(notify).toHaveBeenCalledOnce();
  });

  it('全丢完仍超限时照常放行并发出仍超上限弹窗', async () => {
    const entries = [{ bookName: '主书', uid: 1, type: 'constant', comment: 'c', content: 'W'.repeat(20) }];
    const renderFrom = (dropped: ReadonlySet<string>) => [{
      role: 'user',
      content: `${'B'.repeat(80)}${dropped.has('主书\u00001') ? '' : 'W'.repeat(20)}`,
    }];
    const notify = vi.fn();

    const result = await trimWorldbookContextIfNeeded_ACU({
      limitTokens: 50,
      initialMessages: renderFrom(new Set()),
      sources: [{ entries, occurrences: 1, primaryBookName: '主书' }],
      renderMessages: renderFrom,
      sourceLabel: '正文优化',
      countTokens: charCountTokens,
      notify,
    });

    expect(result.triggered).toBe(true);
    expect(result.stillOverLimit).toBe(true);
    expect(result.droppedCount).toBe(1);
    expect(result.messages[0].content).toBe('B'.repeat(80));
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('仍超上限，已照常发送'));
  });

  it('无可裁剪条目但触发上限时照常放行并提示无可削减条目', async () => {
    const notify = vi.fn();
    const initialMessages = [{ role: 'user', content: 'X'.repeat(100) }];

    const result = await trimWorldbookContextIfNeeded_ACU({
      limitTokens: 50,
      initialMessages,
      sources: [],
      renderMessages: () => initialMessages,
      sourceLabel: '填表',
      countTokens: charCountTokens,
      notify,
    });

    expect(result.triggered).toBe(true);
    expect(result.stillOverLimit).toBe(true);
    expect(result.droppedCount).toBe(0);
    expect(result.messages).toEqual(initialMessages);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('无可削减的世界书条目'));
  });

  it('预设附加提示词（extraPrompts）也计入超限判断', async () => {
    const entries = [{ bookName: '附加书', uid: 1, type: 'keyword', comment: 'g', content: 'W'.repeat(40) }];
    const renderFrom = (dropped: ReadonlySet<string>) => [{
      role: 'user',
      content: dropped.has('附加书\u00001') ? 'OK' : `OK:${'W'.repeat(40)}`,
    }];
    const notify = vi.fn();

    const result = await trimWorldbookContextIfNeeded_ACU({
      limitTokens: 300,
      initialMessages: renderFrom(new Set()),
      sources: [{ entries, occurrences: 1, primaryBookName: '主书' }],
      renderMessages: renderFrom,
      sourceLabel: '填表',
      extraPrompts: {
        scopeGuard: {
          fill: true, plot: false, continuation: false, agent: false,
          optimize: false, template: false, summary: false, worldbook: false, tokenSavings: false,
        },
        safetyReview: {
          fill: false, plot: false, continuation: false, agent: false,
          optimize: false, template: false, summary: false, worldbook: false, tokenSavings: false,
        },
      },
      sessionNamespace: 'table-fill',
      countTokens: charCountTokens,
      notify,
    });

    // SCOPE_GUARD_PROMPT_ACU 本身 > 300 字，会把原本 43 字的请求推过 300 上限，从而触发裁剪
    expect(result.triggered).toBe(true);
    expect(result.droppedKeys).toEqual(['附加书\u00001']);
    expect(notify).toHaveBeenCalledOnce();
  });

  it('同档估算精确命中时通过邻近试探在 2 次渲染复核内收敛', async () => {
    const entries = Array.from({ length: 20 }, (_, i) => ({
      bookName: '附加书',
      uid: i + 1,
      type: 'keyword',
      content: `E${String(i).padStart(2, '0')}:${'x'.repeat(16)}`,
    }));
    const renderCalls: number[] = [];
    const renderFrom = (dropped: ReadonlySet<string>) => {
      renderCalls.push(dropped.size);
      return [{
        role: 'user',
        content: entries
          .filter(e => !dropped.has(`${e.bookName}\u0000${e.uid}`))
          .map(e => e.content)
          .join(''),
      }];
    };

    // 20 条 * 20 字 = 400 字；上限 300 需精确删 5 条。
    // renderCalls: 初始(不走 renderMessages) -> 整档试探(20) -> 估算(5) -> 邻近向下试探(4)，共 3 次 renderMessages 调用即收敛。
    const result = await trimWorldbookContextIfNeeded_ACU({
      limitTokens: 300,
      initialMessages: [{ role: 'user', content: entries.map(e => e.content).join('') }],
      sources: [{ entries, occurrences: 1, primaryBookName: '主书' }],
      renderMessages: renderFrom,
      sourceLabel: '填表',
      countTokens: charCountTokens,
      rng: () => 0.1,
    });

    expect(result.droppedKeys).toHaveLength(5);
    expect(result.afterTokens).toBe(300);
    expect(renderCalls).toEqual([20, 5, 4]);
  });
});
