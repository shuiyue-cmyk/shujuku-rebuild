/**
 * Tests for Wave 8A-2: token-budget history compactor, V2 semantic handoff
 * summarizer, agent SQL write transaction (+ read gate, corpus search).
 */
import { describe, expect, it, vi } from 'vitest';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '../../../src/domain/contracts';
import {
  buildHandoffReport,
  compactAgentHistory,
  createTokenCounter,
  estimateTokensFallback,
  measureConversationTokens,
  resolveCompactionTiming,
  type AgentConversationMessage,
} from '../../../src/domain/continuation/agent/history-compactor';
import {
  buildDeterministicHandoffLedger,
  createEmptyHandoffLedgerV2,
  createHandoffSemanticSummaryAdapter,
  isContinuationHandoffLedgerV2,
  mergeHandoffLedgers,
  parseHandoffLedgerV2,
  renderHandoffLedgerReport,
  serializeHandoffLedgerV2,
  summarizeAgentHandoff,
  summarizeStageHandoffV2,
  type ContinuationHandoffLedgerV2,
  type HandoffSourceMessage,
} from '../../../src/domain/continuation/agent/handoff-summarizer';
import {
  AgentReadGate,
  AgentWriteTransaction,
  AgentWriteTransactionError,
  applyAgentModuleDelta,
  applyConstraintRegistration,
  applyWebRefsDelta,
  createAgentReadGate,
  createEmptyModuleSnapshot,
  nextWebRefId,
  resolveReadBudget,
  searchContinuationCorpus,
  createSearchSnippet,
  hasReDoSRisk,
  type ContinuationModuleSnapshot,
  type SqlStatement,
} from '../../../src/domain/continuation/agent/sql-write-transaction';

// ─── helpers ────────────────────────────────────────────────────────────────

function msg(
  id: number,
  kind: AgentConversationMessage['kind'],
  text: string,
  turnKey: string,
  digest = '',
  readKey?: string,
): AgentConversationMessage {
  return { id, kind, text, digest, turnKey, at: id * 1000, ...(readKey ? { readKey } : {}) };
}

function padded(label: string, length: number): string {
  return (label + '·'.repeat(Math.max(0, length - label.length))).slice(0, length);
}

const charCounter = async (text: string): Promise<number> => text.length;

function hmsg(kind: HandoffSourceMessage['kind'], text: string, digest = '', turnKey = 't1', readKey?: string): HandoffSourceMessage {
  return { kind, text, digest, turnKey, ...(readKey ? { readKey } : {}) };
}

function createMockGateway(handler: (req: AiCompletionRequest) => string): IAiGateway {
  const complete = vi.fn(async (req: AiCompletionRequest): Promise<AiCompletionResult> => ({
    content: handler(req),
    model: 'mock',
    protocol: 'openai',
    durationMs: 1,
    logId: 'log-handoff',
  }));
  return {
    complete,
    testConnection: vi.fn(async (): Promise<{ ok: boolean; latencyMs: number; model: string }> => ({ ok: true, latencyMs: 1, model: 'mock' })),
    fetchOpencodeGoUsage: vi.fn(async (): Promise<null> => null),
    getCallLogs: vi.fn((): [] => []),
    clearCallLogs: vi.fn(),
    dispose: vi.fn(),
  };
}

function sampleSnapshot(): ContinuationModuleSnapshot {
  const snap = createEmptyModuleSnapshot(1000);
  snap.settledThroughIndex = 10;
  snap.revisions = { hooks: 1, infoGap: 1, constraints: 1, storyArc: 1, chronology: 1, webRefs: 1, userRequirements: 0 };
  snap.hooks = [{
    id: 'H001', summary: '古井下的玉佩', status: 'planted', importance: 'high',
    plantedIndex: 2, updatedIndex: 2, plannedPayoff: '揭晓来历', retired: false, retiredReason: '',
  }];
  snap.infoGap = [{
    id: 'G001', topic: '玉佩来历', objectiveFact: '玉佩属于失踪管事', readerKnown: '读者已知',
    characterKnowledge: [{ name: '主角', knows: '不知' }], revealStatus: 'unrevealed',
    revealIndex: null, retired: false, retiredReason: '',
  }];
  snap.constraints = [{ id: 'K001', text: '主角不得当场揭穿管事', reason: '悬念需要', createdIndex: 1 }];
  snap.storyArc = [{
    id: 'S001', scope: 'story', title: '全书总纲', direction: '主角追查玉佩', escalation: '',
    withheld: '管事真身', status: 'active', stageNumbers: [], completionStageNumber: null,
    completionState: '', continuationRationale: '', retired: false, retiredReason: '',
  }];
  snap.chronology = [{
    id: 'T001', anchor: '抵达古镇', elapsed: '第1天', precision: 'exact', transition: '故事开始',
    evidenceIndexes: [2], updatedIndex: 2, retired: false, retiredReason: '',
  }];
  snap.webRefs = [{
    id: 'WR-001', title: '古玉', source: 'moegirl', url: 'https://example.test/gy', query: '古玉',
    tags: ['器物'], brief: '古玉的简介', summary: '详情', sourceStatus: 'ok', fetchedAt: 500,
    retired: false, retiredReason: '',
  }];
  return snap;
}

// ─── token-budget history compactor ─────────────────────────────────────────

describe('estimateTokensFallback (CJK/ASCII)', () => {
  it('counts empty as 0 and CJK chars at ~1 token each', () => {
    expect(estimateTokensFallback('')).toBe(0);
    expect(estimateTokensFallback('你好世界')).toBe(4);
    expect(estimateTokensFallback('こんにちは')).toBe(5);
  });
  it('counts ASCII at ~4 chars/token and CJK denser than ASCII for equal length', () => {
    expect(estimateTokensFallback('hello')).toBe(2);
    expect(estimateTokensFallback('你好世界abcd')).toBeGreaterThan(estimateTokensFallback('abcdefgh'));
  });
});

describe('createTokenCounter', () => {
  it('memoizes per text and falls back when the primary counter throws', async () => {
    const primary = vi.fn(async (text: string): Promise<number> => text.length * 2);
    const counter = createTokenCounter(primary);
    expect(await counter('abc')).toBe(6);
    expect(await counter('abc')).toBe(6);
    expect(primary).toHaveBeenCalledTimes(1);
    const throwing = createTokenCounter(async (): Promise<number> => { throw new Error('host tokenizer down'); });
    expect(await throwing('你好世界')).toBe(4);
    expect(await throwing('hello world')).toBe(estimateTokensFallback('hello world'));
  });
});

describe('resolveCompactionTiming', () => {
  const msgs = [msg(1, 'user', 'x'.repeat(100), 't1')];
  it('skips unlimited budgets and under-budget histories', async () => {
    expect(await resolveCompactionTiming({ messages: msgs, budgetTokens: 0, countTokens: charCounter })).toEqual({
      action: 'skip', totalTokens: 0, emergency: false,
    });
    expect((await resolveCompactionTiming({ messages: msgs, budgetTokens: 1000, countTokens: charCounter })).action).toBe('skip');
  });
  it('compacts at a turn boundary, defers mid-turn, and escalates emergencies', async () => {
    expect((await resolveCompactionTiming({ messages: msgs, budgetTokens: 50, countTokens: charCounter })).action).toBe('compact');
    expect((await resolveCompactionTiming({ messages: msgs, budgetTokens: 50, continuingSameTurn: true, countTokens: charCounter })).action).toBe('defer');
    const emergency = await resolveCompactionTiming({ messages: msgs, budgetTokens: 40, continuingSameTurn: true, countTokens: charCounter });
    expect(emergency).toEqual({ action: 'compact', totalTokens: 100, emergency: true });
  });
});

describe('buildHandoffReport (folded tool traces)', () => {
  it('folds per-turn instructions, actions, tool digests and read addresses', () => {
    const report = buildHandoffReport([
      msg(1, 'handoff', '【旧交接】早期摘要', ''),
      msg(2, 'turn', '', 'stage1#turn1', '第一轮目标'),
      msg(3, 'user', '去古井边调查 ', 'stage1#turn1'),
      msg(4, 'agent', '', 'stage1#turn1', 'read $STORY_RANGE:1-3'),
      msg(5, 'tool', 'raw tool body that must not leak verbatim', 'stage1#turn1', '读到玉佩线索', '$STORY_RANGE:1-3'),
    ]);
    expect(report.startsWith('【旧交接】早期摘要')).toBe(true);
    expect(report).toContain('stage1#turn1');
    expect(report).toContain('我的动作：read $STORY_RANGE:1-3');
    expect(report).toContain('运行时结果：读到玉佩线索');
    expect(report).toContain('$STORY_RANGE:1-3');
    expect(report).not.toContain('raw tool body');
  });
});

function longHistory(): AgentConversationMessage[] {
  const messages: AgentConversationMessage[] = [msg(1, 'system', padded('系统提示词SYS', 30), '')];
  let id = 2;
  for (let turn = 1; turn <= 4; turn += 1) {
    const key = `stage1#r1#t${turn}`;
    messages.push(msg(id, 'turn', padded(`轮次公告${turn}`, 100), key, `第${turn}轮目标`)); id += 1;
    messages.push(msg(id, 'user', padded(`用户指令${turn}:去检查古井`, 100), key)); id += 1;
    messages.push(msg(id, 'agent', padded(`动作${turn}`, 100), key, `动作${turn}:read`)); id += 1;
    messages.push(msg(id, 'tool', padded(`工具原文${turn}`, 100), key, `工具结果${turn}`, `$STORY_RANGE:${turn}-${turn}`)); id += 1;
  }
  return messages;
}

describe('compactAgentHistory', () => {
  it('returns not_needed under the trigger with messages untouched', async () => {
    const messages = longHistory();
    const result = await compactAgentHistory({ messages, triggerTokens: 100000, countTokens: charCounter });
    expect(result.status).toBe('not_needed');
    expect(result.messages).toBe(messages);
    expect(result.mark).toBeNull();
  });

  it('is incompressible with a single turn group', async () => {
    const messages = longHistory().filter((m): boolean => m.turnKey === '' || m.turnKey.endsWith('t1'));
    const result = await compactAgentHistory({ messages, triggerTokens: 100, countTokens: charCounter });
    expect(result.status).toBe('incompressible');
    expect(result.messages).toBe(messages);
  });

  it('compacts by token budget: system + handoff + recent verbatim turns survive', async () => {
    const messages = longHistory();
    const result = await compactAgentHistory({
      messages,
      triggerTokens: 1200,
      maxHandoffTokens: 2000,
      countTokens: charCounter,
      now: (): number => 9999,
    });
    expect(['compacted', 'compacted_above_target']).toContain(result.status);
    expect(result.afterTokens).toBeLessThan(result.beforeTokens);
    expect(result.droppedTurns).toBeGreaterThanOrEqual(1);
    // system prompt preserved verbatim and first
    expect(result.messages[0]?.kind).toBe('system');
    expect(result.messages[0]?.text).toContain('系统提示词SYS');
    // handoff right after system
    const handoff = result.messages.find((m): boolean => m.kind === 'handoff');
    expect(handoff).toBeDefined();
    expect(handoff?.text).toContain('【更早会话交接】');
    // newest turn survives verbatim; oldest tool raw text is folded away
    expect(result.messages.some((m): boolean => m.text.startsWith('轮次公告4'))).toBe(true);
    expect(result.messages.some((m): boolean => m.text.startsWith('工具原文1'))).toBe(false);
    expect(handoff?.text).toContain('$STORY_RANGE:1-1');
    // V2 mark with ledger + metrics
    expect(result.mark?.schemaVersion).toBe(2);
    expect(result.mark?.metrics.droppedMessages).toBe(result.droppedMessages);
    expect(result.mark?.metrics.droppedTurns).toBe(result.droppedTurns);
    expect(result.mark?.summaryState.readKeys).toContain('$STORY_RANGE:1-1');
    expect(result.snapshot.nextId).toBeGreaterThan(Math.max(...messages.map((m): number => m.id)));
    // input untouched
    expect(messages.some((m): boolean => m.text.startsWith('工具原文1'))).toBe(true);
  });

  it('never drops the pinned active-stage anchor turn', async () => {
    const messages = longHistory();
    const result = await compactAgentHistory({
      messages,
      triggerTokens: 1200,
      maxHandoffTokens: 400,
      countTokens: charCounter,
      preserveTurnKey: 'stage1#r1#t2',
    });
    expect(result.droppedTurns).toBe(1);
    expect(result.messages.some((m): boolean => m.turnKey === 'stage1#r1#t2' && m.kind === 'turn')).toBe(true);
    expect(result.messages.some((m): boolean => m.text.startsWith('轮次公告1'))).toBe(false);
  });

  it('reports no_progress when the active mark already covers the droppable prefix', async () => {
    const messages = longHistory();
    const result = await compactAgentHistory({
      messages,
      triggerTokens: 1200,
      maxHandoffTokens: 400,
      countTokens: charCounter,
      activeMark: { compactedThroughId: 99999, report: 'old', at: 1 },
    });
    expect(result.status).toBe('no_progress');
    expect(result.messages).toBe(messages);
  });

  it('reports summary_failed (messages unchanged) when the handoff cannot fit its budget', async () => {
    const messages = longHistory();
    const result = await compactAgentHistory({
      messages,
      triggerTokens: 1200,
      maxHandoffTokens: 1,
      countTokens: charCounter,
    });
    expect(result.status).toBe('summary_failed');
    expect(result.messages).toBe(messages);
  });

  it('propagates caller abort', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(compactAgentHistory({
      messages: longHistory(), triggerTokens: 100, countTokens: charCounter, signal: controller.signal,
    })).rejects.toThrowError(/aborted/);
  });

  it('measureConversationTokens sums with the injected counter', async () => {
    await expect(measureConversationTokens(longHistory().slice(0, 2), charCounter)).resolves.toBe(130);
  });
});

// ─── V2 handoff ledger ──────────────────────────────────────────────────────

describe('buildDeterministicHandoffLedger', () => {
  it('extracts kinds + semantic fields, de-duplicates and caps', () => {
    const ledger = buildDeterministicHandoffLedger(null, [
      hmsg('turn', '', '第一阶段：调查古井', 's1#t1'),
      hmsg('user', '主角不能当场揭穿管事'),
      hmsg('user', '主角不能当场揭穿管事'),
      hmsg('agent', '', '派发 read 任务'),
      hmsg('tool', '', '发现一枚未回收伏笔：井底玉佩', 's1#t1', '$STORY_RANGE:1-3'),
      hmsg('runtime', '', '信息差更新：只有管事知道玉佩来历'),
      hmsg('agent', '', '已完成节拍：抵达古镇'),
      hmsg('tool', '', '年代学锚点：第3天夜'),
      hmsg('agent', '', '当前阻塞：井口被封无法继续'),
    ]);
    expect(ledger.currentGoal).toBe('第一阶段：调查古井');
    expect(ledger.effectiveConstraints).toEqual(['主角不能当场揭穿管事']);
    expect(ledger.nextStageConstraints).toEqual(['主角不能当场揭穿管事']);
    expect(ledger.unresolvedForeshadowing).toEqual(['发现一枚未回收伏笔：井底玉佩']);
    expect(ledger.infoGaps).toEqual(['信息差更新：只有管事知道玉佩来历']);
    expect(ledger.chronology.some((c): boolean => c.includes('第3天'))).toBe(true);
    expect(ledger.completedBeats).toEqual(['已完成节拍：抵达古镇']);
    expect(ledger.completedItems).toEqual(['已完成节拍：抵达古镇']);
    expect(ledger.blockers).toEqual(['当前阻塞：井口被封无法继续']);
    expect(ledger.readKeys).toEqual(['$STORY_RANGE:1-3']);
    expect(ledger.recentTurns).toContain('s1#t1');
  });
});

describe('merge / serialize / parse ledger', () => {
  it('unions lists, prefers the newer goal, and round-trips through JSON', () => {
    const base = buildDeterministicHandoffLedger(null, [hmsg('user', '约束A'), hmsg('turn', '', '目标A', 't1')], { updatedAt: 5 });
    const merged = mergeHandoffLedgers(base, {
      currentGoal: '目标B',
      effectiveConstraints: ['约束A', '约束B'],
      completedBeats: ['节拍1'],
    }, { updatedAt: 9 });
    expect(merged.currentGoal).toBe('目标B');
    expect(merged.effectiveConstraints).toEqual(['约束A', '约束B']);
    expect(merged.completedBeats).toEqual(['节拍1']);
    expect(merged.completedItems).toContain('节拍1');
    expect(merged.updatedAt).toBe(9);
    const serialized = serializeHandoffLedgerV2(merged);
    const parsed = parseHandoffLedgerV2(serialized);
    expect(parsed).toEqual(merged);
    expect(isContinuationHandoffLedgerV2(parsed)).toBe(true);
    expect(isContinuationHandoffLedgerV2({ schemaVersion: 2 })).toBe(false);
    expect(parseHandoffLedgerV2('{not json')).toBeNull();
    expect(parseHandoffLedgerV2(JSON.stringify({ currentGoal: 42 }))).toBeNull();
    expect(parseHandoffLedgerV2(JSON.stringify({ decisions: 'nope' }))).toBeNull();
  });

  it('renders sectioned report with degradation banner', () => {
    const ledger = { ...createEmptyHandoffLedgerV2(1), currentGoal: '查井', unresolvedForeshadowing: ['玉佩'] };
    const report = renderHandoffLedgerReport(ledger, 'deterministic_adapter');
    expect(report).toContain('【摘要降级】deterministic_adapter');
    expect(report).toContain('【当前目标】\n- 查井');
    expect(report).toContain('【未回收伏笔】\n- 玉佩');
    expect(renderHandoffLedgerReport(createEmptyHandoffLedgerV2())).toContain('没有可保留的早期事项');
  });
});

describe('summarizeAgentHandoff / summarizeStageHandoffV2', () => {
  const messages: HandoffSourceMessage[] = [
    hmsg('turn', '', '调查古井阶段目标', 's1#t1'),
    hmsg('user', '不要提前揭穿管事'),
    hmsg('tool', '', '发现玉佩伏笔', 's1#t1', '$STORY_RANGE:1-3'),
  ];

  it('runs deterministically without an adapter (degraded flag set)', async () => {
    const result = await summarizeAgentHandoff({
      previous: null, messages, maxTokens: 2000, countTokens: charCounter,
    });
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toBe('deterministic_adapter');
    expect(result.state.currentGoal).toBe('调查古井阶段目标');
    expect(result.report).toContain('【更早会话交接】');
  });

  it('trims oldest items to fit maxTokens while keeping constraints longest', async () => {
    const many: HandoffSourceMessage[] = [hmsg('user', '【关键约束】不得揭穿管事真身')];
    for (let i = 0; i < 30; i += 1) many.push(hmsg('tool', '', `工具事实编号${i}：井边脚印${'x'.repeat(20)}`));
    const result = await summarizeAgentHandoff({
      previous: null, messages: many, maxTokens: 220, countTokens: charCounter,
    });
    expect(result.reportTokens).toBeLessThanOrEqual(220);
    expect(result.report).toContain('关键约束');
  });

  it('throws when even the trimmed skeleton cannot fit', async () => {
    await expect(summarizeAgentHandoff({
      previous: null, messages, maxTokens: 1, countTokens: charCounter,
    })).rejects.toThrowError(/HANDOFF_SUMMARY_BUDGET_EXCEEDED/);
  });

  it('merges a valid AI proposal but never lets it fabricate readKeys/recentTurns', async () => {
    const adapter = createHandoffSemanticSummaryAdapter(async (): Promise<string> => JSON.stringify({
      currentGoal: 'AI 重组目标',
      decisions: ['AI 决策'],
      readKeys: ['$FABRICATED:99'],
      recentTurns: ['fake-turn'],
    }));
    const result = await summarizeAgentHandoff({
      previous: null, messages, maxTokens: 4000, countTokens: charCounter, semanticAdapter: adapter,
    });
    expect(result.degraded).toBe(false);
    expect(result.state.currentGoal).toBe('AI 重组目标');
    expect(result.state.decisions).toEqual(['AI 决策']);
    expect(result.state.readKeys).toEqual(['$STORY_RANGE:1-3']);
    expect(result.state.recentTurns).toEqual(['s1#t1']);
  });

  it('degrades to the deterministic ledger when the AI adapter fails', async () => {
    const adapter = createHandoffSemanticSummaryAdapter(async (): Promise<string> => 'not json at all');
    const result = await summarizeAgentHandoff({
      previous: null, messages, maxTokens: 4000, countTokens: charCounter, semanticAdapter: adapter,
    });
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toBe('semantic_summary_failed');
    expect(result.state.currentGoal).toBe('调查古井阶段目标');
  });

  it('summarizeStageHandoffV2 uses the gateway, retries once on garbage, then degrades', async () => {
    const garbage = createMockGateway((): string => 'garbage{');
    const degraded = await summarizeStageHandoffV2(garbage, { previous: null, messages, countTokens: charCounter });
    expect(degraded.degraded).toBe(true);
    expect(vi.mocked(garbage.complete as never)).toHaveBeenCalledTimes(2);

    const good = createMockGateway((): string => '```json\n' + JSON.stringify({
      currentGoal: '网关目标', completedBeats: ['已抵达古镇'],
    }) + '\n```');
    const ok = await summarizeStageHandoffV2(good, { previous: null, messages, countTokens: charCounter });
    expect(ok.degraded).toBe(false);
    expect(ok.state.currentGoal).toBe('网关目标');
    expect(ok.state.completedBeats).toContain('已抵达古镇');

    const none = await summarizeStageHandoffV2(null, { previous: null, messages, countTokens: charCounter });
    expect(none.degraded).toBe(true);
    expect(none.degradationReason).toBe('deterministic_adapter');
  });

  it('propagates caller cancellation but degrades on internal gateway abort', async () => {
    const controller = new AbortController();
    controller.abort();
    const gateway = createMockGateway((): string => { throw new Error('unused'); });
    await expect(summarizeStageHandoffV2(gateway, {
      previous: null, messages, countTokens: charCounter, signal: controller.signal,
    })).rejects.toThrowError(/aborted/);

    const aborting = createMockGateway((): string => {
      const err = new Error('socket timeout abort');
      err.name = 'AbortError';
      throw err;
    });
    const result = await summarizeStageHandoffV2(aborting, { previous: null, messages, countTokens: charCounter });
    expect(result.degraded).toBe(true);
    expect(result.state.currentGoal).toBe('调查古井阶段目标');
  });
});

// ─── read gate ──────────────────────────────────────────────────────────────

describe('resolveReadBudget / AgentReadGate', () => {
  it('resolves fixed, percent and corrupt budgets', () => {
    expect(resolveReadBudget({ historyTokenBudget: 100000, readTokenBudget: 5000, fallbackTokens: 9000 }))
      .toEqual({ effectiveMaxReadTokens: 5000, effectiveFallbackTokens: 5000, basis: 'fixed' });
    expect(resolveReadBudget({ historyTokenBudget: 100000, readTokenBudget: '20%', fallbackTokens: 6000 }))
      .toEqual({ effectiveMaxReadTokens: 20000, effectiveFallbackTokens: 6000, basis: 'history-budget-percent' });
    expect(resolveReadBudget({ historyTokenBudget: 0, readTokenBudget: '10%', fallbackTokens: 6000 }).effectiveMaxReadTokens).toBe(12000);
    expect(resolveReadBudget({ historyTokenBudget: 100000, readTokenBudget: '60garbage%', fallbackTokens: 1 }).effectiveMaxReadTokens).toBe(20000);
    expect(resolveReadBudget({ historyTokenBudget: 100000, readTokenBudget: '150%', fallbackTokens: 1 }).effectiveMaxReadTokens).toBe(20000);
  });

  it('allows batches under the ceiling and accounts granted tokens', async () => {
    const gate = createAgentReadGate({ historyTokenBudget: 100000, readTokenBudget: '20%', fallbackTokens: 6000 }, charCounter);
    const decision = await gate.gateBatch([{ label: 'a', text: '12345' }], 100);
    expect(decision.allowed).toBe(true);
    expect(decision.batchTokens).toBe(5);
    expect(gate.grantedTokens).toBe(5);
    expect((await gate.gateBatch([], 0)).allowed).toBe(true);
  });

  it('rejects oversize batches wholesale without leaking body text', async () => {
    const gate = new AgentReadGate({ historyTokenBudget: 100000, readTokenBudget: 100, fallbackTokens: 50 }, charCounter);
    const secret = '机密正文'.repeat(40);
    const decision = await gate.gateBatch([{ label: '$STORY_RANGE:1-20', text: secret }], 0);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('read-batch-too-large');
    expect(decision.report).toContain('$STORY_RANGE:1-20');
    expect(decision.report).not.toContain('机密正文');
    expect(decision.report).toContain('修正协议');
  });

  it('rejects near-compaction overflow even when the batch alone fits', async () => {
    const gate = new AgentReadGate({ historyTokenBudget: 1000, readTokenBudget: 500, fallbackTokens: 100 }, charCounter);
    const decision = await gate.gateBatch([{ label: '精读', text: 'x'.repeat(200) }], 900);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('near-compaction-overflow');
    expect(decision.report).toContain('余量 100 tokens');
  });

  it('tracks read-before-write keys', () => {
    const gate = createAgentReadGate({ historyTokenBudget: 0, readTokenBudget: 100, fallbackTokens: 10 });
    expect((): void => gate.assertReadBeforeWrite('hooks', 'H001')).toThrowError(AgentWriteTransactionError);
    gate.markRead('hooks', 'H001');
    expect((): void => gate.assertReadBeforeWrite('hooks', 'H001')).not.toThrow();
    expect(gate.getReadKeys()).toEqual(['hooks:H001']);
  });
});

// ─── write transaction ──────────────────────────────────────────────────────

describe('AgentWriteTransaction', () => {
  it('commits staged upserts atomically and never mutates the source snapshot', () => {
    const source = sampleSnapshot();
    const before = JSON.stringify(source);
    const tx = new AgentWriteTransaction(source, { now: (): number => 7777 });
    tx.stageUpsert('hooks', {
      id: 'H002', summary: '井轱辘上的红绳', status: 'planted', importance: 'mid',
      plantedIndex: 8, updatedIndex: 0, plannedPayoff: '红绳用途', retired: false, retiredReason: '',
    });
    const dry = tx.dryRun();
    expect(dry.valid).toBe(true);
    expect(dry.touchedModules).toEqual(['hooks']);
    expect(tx.getStagedOps()).toHaveLength(1);
    const result = tx.commitSync();
    expect(result.snapshot.hooks).toHaveLength(2);
    expect(result.snapshot.hooks.find((h): boolean => h.id === 'H002')?.updatedIndex).toBe(10);
    expect(result.snapshot.revisions.hooks).toBe(2);
    expect(result.snapshot.revisions.infoGap).toBe(1);
    expect(result.snapshot.updatedAt).toBe(7777);
    expect(JSON.stringify(source)).toBe(before);
    expect(tx.status).toBe('committed');
    expect(tx.getStagedOps()).toHaveLength(0);
  });

  it('dry-run + strict commit reject invalid ops with full rollback semantics', () => {
    const source = sampleSnapshot();
    const before = JSON.stringify(source);
    const tx = new AgentWriteTransaction(source);
    tx.stageUpsert('hooks', {
      id: 'H003', summary: '   ', status: 'planted', importance: 'mid',
      plantedIndex: 1, updatedIndex: 0, plannedPayoff: '', retired: false, retiredReason: '',
    });
    const dry = tx.dryRun();
    expect(dry.valid).toBe(false);
    expect(dry.errors[0]?.code).toBe('VALIDATION');
    expect(dry.errors[0]?.message).toContain('summary');
    expect((): unknown => tx.commitSync()).toThrowError(AgentWriteTransactionError);
    // staged ops retained for correction; source untouched
    expect(tx.getStagedOps()).toHaveLength(1);
    expect(JSON.stringify(source)).toBe(before);
    tx.rollback();
    expect(tx.status).toBe('rolledback');
    expect((): unknown => tx.commitSync()).toThrowError(/rolledback/);
  });

  it('enforces read-before-write for patches of existing entries, exempts creates', () => {
    const source = sampleSnapshot();
    const gate = createAgentReadGate({ historyTokenBudget: 0, readTokenBudget: 100, fallbackTokens: 10 });
    const tx = new AgentWriteTransaction(source, { readGate: gate });
    tx.stagePatch('hooks', { id: 'H001', summary: '被篡改的摘要' });
    tx.stageUpsert('hooks', {
      id: 'H009', summary: '新建条目无需先读', status: 'planted', importance: 'low',
      plantedIndex: 3, updatedIndex: 0, plannedPayoff: '', retired: false, retiredReason: '',
    });
    const dry = tx.dryRun();
    expect(dry.valid).toBe(false);
    expect(dry.errors.some((e): boolean => e.code === 'READ_BEFORE_WRITE' && e.id === 'H001')).toBe(true);
    tx.markRead('hooks', 'H001');
    expect(tx.dryRun().valid).toBe(true);
    const result = tx.commitSync();
    const patched = result.snapshot.hooks.find((h): boolean => h.id === 'H001');
    expect(patched?.summary).toBe('被篡改的摘要');
    expect(patched?.plantedIndex).toBe(2);
  });

  it('rejects stale expectedRevisions (optimistic lock from read time)', () => {
    const source = sampleSnapshot();
    const tx = new AgentWriteTransaction(source, { expectedRevisions: { hooks: 99 } });
    tx.stageUpsert('hooks', {
      id: 'H010', summary: '并发冲突条目', status: 'planted', importance: 'low',
      plantedIndex: 1, updatedIndex: 0, plannedPayoff: '', retired: false, retiredReason: '',
    });
    const dry = tx.dryRun();
    expect(dry.errors.some((e): boolean => e.code === 'REVISION_CONFLICT')).toBe(true);
    expect((): unknown => tx.commitSync()).toThrowError(/revision/);
  });

  it('validates info-gap reveal consistency and retire reasons', () => {
    const source = sampleSnapshot();
    const bad = new AgentWriteTransaction(source);
    bad.stageUpsert('infoGap', {
      id: 'G002', topic: '宝藏位置', objectiveFact: '在井底', readerKnown: '读者知',
      characterKnowledge: [], revealStatus: 'unrevealed', revealIndex: 5, retired: false, retiredReason: '',
    });
    expect(bad.dryRun().valid).toBe(false);

    const retireNoReason = new AgentWriteTransaction(source);
    retireNoReason.stageRetire('hooks', 'H001', '  ');
    expect(retireNoReason.dryRun().errors[0]?.message).toContain('理由');

    const ok = new AgentWriteTransaction(source);
    ok.stageRetire('hooks', 'H001', '伏笔已在第9楼回收');
    const result = ok.commitSync();
    expect(result.snapshot.hooks[0]?.retired).toBe(true);
    expect(result.snapshot.hooks[0]?.retiredReason).toBe('伏笔已在第9楼回收');
  });

  it('gates chronology evidence to settled AI floors', () => {
    const source = sampleSnapshot();
    const future = new AgentWriteTransaction(source);
    future.stageUpsert('chronology', {
      id: 'T002', anchor: '三天后', elapsed: '第4天', precision: 'approximate', transition: '跳过三天',
      evidenceIndexes: [99], updatedIndex: 0, retired: false, retiredReason: '',
    });
    expect(future.dryRun().errors.some((e): boolean => e.message.includes('未来楼层'))).toBe(true);

    const nonAi = new AgentWriteTransaction(source, { allowedEvidenceIndexes: new Set([2, 4]) });
    nonAi.stageUpsert('chronology', {
      id: 'T002', anchor: '三天后', elapsed: '第4天', precision: 'approximate', transition: '跳过三天',
      evidenceIndexes: [3], updatedIndex: 0, retired: false, retiredReason: '',
    });
    expect(nonAi.dryRun().errors.some((e): boolean => e.message.includes('AI 正文楼层'))).toBe(true);

    const ok = new AgentWriteTransaction(source, { allowedEvidenceIndexes: new Set([2, 4]) });
    ok.stageUpsert('chronology', {
      id: 'T002', anchor: '三天后', elapsed: '第4天', precision: 'approximate', transition: '跳过三天',
      evidenceIndexes: [4, 2, 4], updatedIndex: 0, retired: false, retiredReason: '',
    });
    const result = ok.commitSync();
    expect(result.snapshot.chronology.find((c): boolean => c.id === 'T002')?.evidenceIndexes).toEqual([2, 4]);
  });

  it('enforces a single active story-scope arc (retire+replace in one tx is fine)', () => {
    const source = sampleSnapshot();
    const clash = new AgentWriteTransaction(source);
    clash.stageUpsert('storyArc', {
      id: 'S002', scope: 'story', title: '第二总纲', direction: '另一条全书线', escalation: '',
      withheld: '', status: 'active', stageNumbers: [], completionStageNumber: null,
      completionState: '', continuationRationale: '', retired: false, retiredReason: '',
    });
    expect(clash.dryRun().valid).toBe(false);

    const swap = new AgentWriteTransaction(source);
    swap.stageRetire('storyArc', 'S001', '旧总纲废止');
    swap.stageUpsert('storyArc', {
      id: 'S002', scope: 'story', title: '新总纲', direction: '新的全书方向', escalation: '',
      withheld: '', status: 'active', stageNumbers: [], completionStageNumber: null,
      completionState: '', continuationRationale: '', retired: false, retiredReason: '',
    });
    expect(swap.dryRun().valid).toBe(true);
    expect(swap.commitSync().snapshot.storyArc.filter((s): boolean => !s.retired && s.scope === 'story')).toHaveLength(1);
  });

  it('enforces allowedWrites authorization', () => {
    const source = sampleSnapshot();
    const tx = new AgentWriteTransaction(source, { allowedWrites: ['hooks'] });
    tx.stageUpsert('webRefs', {
      id: 'WR-002', title: '新资料', source: 'moegirl', url: 'https://example.test/x', query: 'x',
      tags: [], brief: '简介', summary: '', sourceStatus: 'ok', fetchedAt: 1, retired: false, retiredReason: '',
    });
    expect(tx.dryRun().errors.some((e): boolean => e.code === 'WRITE_NOT_ALLOWED')).toBe(true);
  });

  it('isolates violations per module and records pendingFixes', () => {
    const source = sampleSnapshot();
    const seen: string[] = [];
    const tx = new AgentWriteTransaction(source);
    tx.stageUpsert('hooks', {
      id: 'H020', summary: '有效的新伏笔', status: 'reinforced', importance: 'mid',
      plantedIndex: 6, updatedIndex: 0, plannedPayoff: '回收点', retired: false, retiredReason: '',
    });
    tx.stageUpsert('infoGap', {
      id: 'G020', topic: '   ', objectiveFact: 'x', readerKnown: '',
      characterKnowledge: [], revealStatus: 'unrevealed', revealIndex: null, retired: false, retiredReason: '',
    });
    const result = tx.commitSync({ isolateViolations: true, onViolation: (m): void => { seen.push(m); } });
    expect(result.appliedModules).toEqual(['hooks']);
    expect(result.snapshot.hooks.some((h): boolean => h.id === 'H020')).toBe(true);
    expect(result.snapshot.infoGap).toHaveLength(1);
    expect(result.errors.length).toBe(1);
    expect(result.pendingFixes).toHaveLength(1);
    expect(result.pendingFixes[0]?.module).toBe('infoGap');
    expect(result.pendingFixes[0]?.attempts).toBe(1);
    expect(seen.length).toBe(1);
    expect(source.hooks).toHaveLength(1);
  });

  it('executes generated SQL through the injected executor on async commit', async () => {
    const source = sampleSnapshot();
    const statements: SqlStatement[] = [];
    const tx = new AgentWriteTransaction(source, {
      sqlExecutor: { execute: (stmts): void => { statements.push(...stmts); } },
    });
    tx.stageUpsert('hooks', {
      id: 'H030', summary: '走 SQL 通道的新伏笔', status: 'planted', importance: 'high',
      plantedIndex: 9, updatedIndex: 0, plannedPayoff: '', retired: false, retiredReason: '',
    });
    // sync commit must refuse when an async executor is configured
    expect((): unknown => tx.commitSync()).toThrowError(/commit\(\)/);
    const result = await tx.commit();
    expect(result.snapshot.hooks).toHaveLength(2);
    expect(statements.some((s): boolean => s.sql.includes('mod_hooks'))).toBe(true);
    const meta = statements.find((s): boolean => s.sql.includes('module_meta'));
    expect(meta?.params).toEqual(['hooks', 2]);
  });

  it('rolls back fully when SQL execution fails', async () => {
    const source = sampleSnapshot();
    const before = JSON.stringify(source);
    const tx = new AgentWriteTransaction(source, {
      sqlExecutor: { execute: (): void => { throw new Error('disk full'); } },
    });
    tx.stageUpsert('hooks', {
      id: 'H031', summary: '注定回滚的条目', status: 'planted', importance: 'low',
      plantedIndex: 1, updatedIndex: 0, plannedPayoff: '', retired: false, retiredReason: '',
    });
    const error = await tx.commit().then((): null => null, (e: unknown): unknown => e);
    expect(error).toBeInstanceOf(AgentWriteTransactionError);
    expect((error as AgentWriteTransactionError).errors[0]?.code).toBe('SQL_EXECUTION_FAILED');
    expect(tx.status).toBe('rolledback');
    expect(tx.getStagedOps()).toHaveLength(0);
    expect(JSON.stringify(source)).toBe(before);
  });

  it('replaces the userRequirements singleton and bumps its revision', () => {
    const source = sampleSnapshot();
    const tx = new AgentWriteTransaction(source);
    tx.stageUserRequirements(['保持第一人称', '  ']);
    const result = tx.commitSync();
    expect(result.snapshot.userRequirements).toEqual(['保持第一人称']);
    expect(result.snapshot.revisions.userRequirements).toBe(1);
  });
});

describe('functional delta entry points', () => {
  it('applyAgentModuleDelta applies upserts+patches atomically with revision guard', () => {
    const source = sampleSnapshot();
    const result = applyAgentModuleDelta(source, {
      hooks: [{
        id: 'H050', summary: 'delta 新增伏笔', status: 'planted', importance: 'mid',
        plantedIndex: 7, plannedPayoff: 'payoff',
      }],
      hookPatches: [{ id: 'H001', status: 'reinforced' }],
      expectedRevisions: { hooks: 1 },
    }, { settledIndex: 10 });
    expect(result.snapshot.hooks.find((h): boolean => h.id === 'H050')?.summary).toBe('delta 新增伏笔');
    expect(result.snapshot.hooks.find((h): boolean => h.id === 'H001')?.status).toBe('reinforced');
    expect(result.snapshot.revisions.hooks).toBe(2);
    expect((): unknown => applyAgentModuleDelta(source, {
      hooks: [{ id: 'H051', summary: 'x', status: 'planted', importance: 'low', plantedIndex: 1 }],
      expectedRevisions: { hooks: 42 },
    })).toThrowError(/revision/);
  });

  it('applyConstraintRegistration adds idempotently and retires by text or id', () => {
    const source = sampleSnapshot();
    const noop = applyConstraintRegistration(source, ['主角不得当场揭穿管事'], [], 10);
    expect(noop.snapshot).toBe(source);
    const added = applyConstraintRegistration(source, ['每章至少推进一条伏笔'], [], 10, { now: 42 });
    expect(added.snapshot.constraints).toHaveLength(2);
    expect(added.snapshot.constraints[1]).toMatchObject({ id: 'C02-1', text: '每章至少推进一条伏笔', createdIndex: 10 });
    expect(added.snapshot.revisions.constraints).toBe(2);
    const retired = applyConstraintRegistration(added.snapshot, [], ['每章至少推进一条伏笔'], 11);
    expect(retired.snapshot.constraints).toHaveLength(1);
    expect((): unknown => applyConstraintRegistration(source, [], ['不存在的约束'], 10)).toThrowError(/当前活跃约束/);
  });

  it('applyWebRefsDelta auto-assigns WR ids and guards expectedRevision', () => {
    const source = sampleSnapshot();
    expect(nextWebRefId(source.webRefs)).toBe('WR-002');
    expect(nextWebRefId(source.webRefs, new Set(['WR-002']))).toBe('WR-003');
    const result = applyWebRefsDelta(source, [{
      title: '古井', source: 'wikipedia_zh', url: 'https://example.test/gj',
      query: '古井', tags: ['地点'], brief: '古井简介', summary: '详情',
    }], [{ id: 'WR-001', brief: '修炼版简介' }], { expectedRevision: 1, now: 1234 });
    expect(result.snapshot.webRefs).toHaveLength(2);
    expect(result.snapshot.webRefs.find((w): boolean => w.id === 'WR-002')?.fetchedAt).toBe(1234);
    expect(result.snapshot.webRefs.find((w): boolean => w.id === 'WR-001')?.brief).toBe('修炼版简介');
    expect(result.snapshot.webRefs.find((w): boolean => w.id === 'WR-001')?.fetchedAt).toBe(500);
    expect((): unknown => applyWebRefsDelta(source, [{
      title: 'x', url: 'https://example.test/x', brief: 'b',
    }], [], { expectedRevision: 9 })).toThrowError(/revision/);
  });
});

// ─── corpus search ──────────────────────────────────────────────────────────

function corpusFixture(): Parameters<typeof searchContinuationCorpus>[0] {
  const snap = sampleSnapshot();
  return {
    materials: [
      { id: 'm1', moduleKey: 'hooks', title: '玉佩线索汇总', content: '玉佩出现在井边\n玉佩与玉佩还有玉佩' },
      { id: 'm2', moduleKey: 'notes', title: '无关笔记', content: '今天天气很好，适合赶集' },
    ],
    tables: [
      { name: '角色表', content: [['name', 'item'], ['主角', '玉佩'], ['管事', '钥匙']] },
    ],
    chatHistory: [
      { index: 3, role: 'user', text: '主角去摸了摸怀里的玉佩。' },
      { index: 4, role: 'assistant', text: '古井边有红绳。' },
    ],
    storyFloors: [{ index: 7, text: '他把玉佩沉入井底。' }],
    modules: snap,
    outline: { title: '第一阶段', goal: '调查古井', beats: ['抵达古镇', '夜探古井'] },
    worldbook: [{ bookName: '设定书', uid: 1, title: '古镇', keys: ['玉佩'], content: '古镇有一口老井。' }],
  };
}

describe('searchContinuationCorpus', () => {
  it('searches materials/tables/chat with scored, address-carrying hits', () => {
    const result = searchContinuationCorpus(corpusFixture(), '玉佩');
    expect(result.rejected).toBeUndefined();
    expect(result.hits.length).toBeGreaterThanOrEqual(4);
    const top = result.hits[0]!;
    expect(top.score).toBeGreaterThanOrEqual(30);
    expect(result.hits.some((h): boolean => h.address === '$TABLE:角色表:1-1')).toBe(true);
    expect(result.hits.some((h): boolean => h.address === '$CHAT:3')).toBe(true);
    expect(result.hits.some((h): boolean => h.address.startsWith('$MATERIAL:m1'))).toBe(true);
    const scores = result.hits.map((h): number => h.score);
    expect(scores).toEqual([...scores].sort((a, b): number => b - a));
  });

  it('scopes restrict domains and module hits carry ledger addresses', () => {
    const modulesOnly = searchContinuationCorpus(corpusFixture(), '玉佩', { scopes: ['modules'] });
    expect(modulesOnly.hits.length).toBeGreaterThanOrEqual(2);
    expect(modulesOnly.hits.some((h): boolean => h.address === '$HOOKS_LEDGER:H001')).toBe(true);
    expect(modulesOnly.hits.some((h): boolean => h.address === '$INFO_GAP:G001')).toBe(true);
    const noHit = searchContinuationCorpus(corpusFixture(), '不存在的词条xyz');
    expect(noHit.hits).toEqual([]);
    expect(noHit.rejected).toBeUndefined();
  });

  it('treats the query literally by default and honors case sensitivity', () => {
    const corpus = { chatHistory: [{ index: 1, text: 'value a.b and axb Alpha' }] };
    expect(searchContinuationCorpus(corpus, 'a.b').hits).toHaveLength(1);
    expect(searchContinuationCorpus(corpus, 'alpha').hits).toHaveLength(1);
    expect(searchContinuationCorpus(corpus, 'alpha', { caseSensitive: true }).hits).toHaveLength(0);
  });

  it('supports regex with center-windowed snippets and truncation flags', () => {
    const longLine = `${'前'.repeat(400)}目标词${'后'.repeat(400)}`;
    const corpus = { chatHistory: [{ index: 9, text: longLine }, { index: 10, text: '3天后出发' }] };
    const regexResult = searchContinuationCorpus(corpus, '\\d+天后', { isRegex: true });
    expect(regexResult.hits).toHaveLength(1);
    expect(regexResult.hits[0]?.address).toBe('$CHAT:10');
    const snippet = createSearchSnippet(longLine, 400, 3);
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet).toContain('目标词');
    expect(snippet.length).toBeLessThanOrEqual(302);
    const capped = searchContinuationCorpus(
      { chatHistory: [{ index: 1, text: '玉'.repeat(5000) }, { index: 2, text: '玉佩' }] },
      '玉',
      { maxResults: 1, maxTotalChars: 400 },
    );
    expect(capped.hits).toHaveLength(1);
    expect(capped.truncated).toBe(true);
  });

  it('rejects empty, overlong, invalid and ReDoS-risky regexes structurally', () => {
    const corpus = corpusFixture();
    expect(searchContinuationCorpus(corpus, '  ').rejected?.code).toBe('EMPTY_QUERY');
    expect(searchContinuationCorpus(corpus, 'x'.repeat(301), { isRegex: true }).rejected?.code).toBe('REGEX_TOO_LONG');
    expect(searchContinuationCorpus(corpus, '(', { isRegex: true }).rejected?.code).toBe('REGEX_COMPILE_FAILED');
    expect(searchContinuationCorpus(corpus, '(a+)+b', { isRegex: true }).rejected?.code).toBe('REGEX_REDOS_RISK');
    expect(hasReDoSRisk('(a|a)+')).toBe(true);
    expect(hasReDoSRisk('[a-z]+\\d{2}')).toBe(false);
    expect(hasReDoSRisk('玉佩.*井')).toBe(false);
  });
});
