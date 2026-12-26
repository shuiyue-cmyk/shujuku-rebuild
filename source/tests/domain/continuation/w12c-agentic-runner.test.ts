import { describe, expect, it, vi } from 'vitest';
import type { Clock, IHostGateway } from '../../../src/core/contracts';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '../../../src/domain/contracts';
import {
  ContinuationMaterialStore,
  ContinuationRunner,
  captureContinuationWorldbookSnapshot,
  renderContinuationWorldbookFullText,
  runContinuationAgentMainLoop,
  runContinuationSubagent,
  type AgentToolRuntimePorts,
  type ContinuationTurnExecutor,
} from '../../../src/domain/continuation';
import { buildContinuationRunCursorKey } from '../../../src/domain/continuation/agent/run-cache-and-drift';
import { ContinuationWebResearchBudget } from '../../../src/domain/continuation/agent/web-research-client';
import type { ContinuationSessionState, StageOutline } from '../../../src/domain/m5-contracts';

// ─── Helpers ────────────────────────────────────────────────────────────────

function createClock(initial = 10_000): Clock {
  let now = initial;
  return { now: () => now };
}

function completion(content: string): AiCompletionResult {
  return { content, model: 'mock', protocol: 'openai', durationMs: 1, logId: 'l1' };
}

function createGateway(
  handler: (req: AiCompletionRequest) => Promise<AiCompletionResult> | AiCompletionResult,
): { gateway: IAiGateway; requests: AiCompletionRequest[] } {
  const requests: AiCompletionRequest[] = [];
  const gateway: IAiGateway = {
    complete: vi.fn(async (req: AiCompletionRequest) => {
      requests.push(req);
      return handler(req);
    }),
    testConnection: vi.fn(async () => ({ ok: true, latencyMs: 1, model: 'mock' })),
    fetchOpencodeGoUsage: vi.fn(async () => null),
    getCallLogs: vi.fn(() => []),
    clearCallLogs: vi.fn(),
    dispose: vi.fn(),
  };
  return { gateway, requests };
}

function queueGateway(queue: string[]): { gateway: IAiGateway; requests: AiCompletionRequest[] } {
  return createGateway(() => completion(queue.shift() ?? '{"action":"finalize","instruction":"默认交付","summary":"默认"}'));
}

function makeOutline(stageIndex: number, targetTurns = 1, title = `Stage ${stageIndex}`): StageOutline {
  return {
    stageIndex,
    title,
    goal: `Goal ${stageIndex}`,
    beats: ['Beat A', 'Beat B'],
    targetTurns,
    status: 'running',
  };
}

function makeSession(
  outlines: StageOutline[],
  overrides: Partial<ContinuationSessionState> = {},
): ContinuationSessionState {
  return {
    sessionId: 'w12c-session',
    chatId: 'chat-w12c',
    status: 'paused',
    currentStageIndex: 0,
    currentTurnInStage: 0,
    totalTurnsCompleted: 0,
    maxStages: 10,
    maxDurationMs: 0,
    startedAt: 1000,
    outlines,
    turnLogs: [],
    ...overrides,
  };
}

function okExecutor(output: string | undefined, received?: string[]): ContinuationTurnExecutor {
  return async (instruction: string) => {
    received?.push(instruction);
    return output === undefined ? { ok: true } : { ok: true, output };
  };
}

function transcriptOf(requests: AiCompletionRequest[]): string {
  return requests.map((r) => r.messages.map((m) => m.content).join('\n')).join('\n---\n');
}

// ─── P0-06: automatic next stage ────────────────────────────────────────────

describe('W12-C P0-06 automatic next stage (onRequestNextStage)', () => {
  it('plans another stage instead of completing when the callback returns an outline', async (): Promise<void> => {
    const { gateway } = createGateway(() => completion('推进指令'));
    const runner = new ContinuationRunner({ aiGateway: gateway, materialStore: new ContinuationMaterialStore(), clock: createClock() });
    const received: string[] = [];
    const planned: number[] = [];
    let calls = 0;
    const final = await runner.run({
      session: makeSession([makeOutline(0, 1)]),
      turnExecutor: okExecutor('正文一', received),
      onRequestNextStage: (req) => {
        calls += 1;
        planned.push(req.nextStageIndex);
        return calls === 1 ? makeOutline(1, 1, '第二阶段') : null;
      },
    });
    expect(calls).toBe(2);
    expect(planned).toEqual([1, 2]);
    expect(received).toHaveLength(2);
    expect(final.status).toBe('completed');
    expect(final.outlines).toHaveLength(2);
    expect(final.outlines[1]?.status).toBe('completed');
  });

  it('respects autoNextStage=false and the maxAutomaticStages cap', async (): Promise<void> => {
    const { gateway } = createGateway(() => completion('推进指令'));
    const runner = new ContinuationRunner({ aiGateway: gateway, materialStore: new ContinuationMaterialStore(), clock: createClock() });
    const received: string[] = [];
    const callback = vi.fn(() => makeOutline(1, 1, '不应出现'));
    const noAuto = await runner.run({
      session: makeSession([makeOutline(0, 1)], { sessionId: 'w12c-noauto' }),
      turnExecutor: okExecutor('正文', received),
      autoNextStage: false,
      onRequestNextStage: callback,
    });
    expect(noAuto.status).toBe('completed');
    expect(callback).not.toHaveBeenCalled();

    const received2: string[] = [];
    const capped = await runner.run({
      session: makeSession([makeOutline(0, 1)], { sessionId: 'w12c-capped' }),
      turnExecutor: okExecutor('正文', received2),
      maxAutomaticStages: 1,
      onRequestNextStage: callback,
    });
    expect(capped.status).toBe('completed');
    expect(capped.outlines).toHaveLength(1);
    expect(callback).not.toHaveBeenCalled();
  });
});

// ─── CT-05: live total-duration watchdog ────────────────────────────────────

describe('W12-C CT-05 live duration watchdog', () => {
  it('aborts a hung turn the moment the deadline passes', async (): Promise<void> => {
    const { gateway } = createGateway(() => completion('推进指令'));
    const runner = new ContinuationRunner({ aiGateway: gateway, materialStore: new ContinuationMaterialStore() });
    const hanging: ContinuationTurnExecutor = async (_instruction, signal) => {
      await new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
      return { ok: true };
    };
    const started = Date.now();
    const final = await runner.run({
      session: makeSession([makeOutline(0, 5)], { sessionId: 'w12c-watchdog', startedAt: Date.now(), maxDurationMs: 40 }),
      turnExecutor: hanging,
    });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(final.status).toBe('paused');
    expect(final.stopReason).toBe('duration_reached');
  });
});

// ─── CT-09/CT-10: per-turn fresh settings + consumed settings ───────────────

describe('W12-C CT-09 per-turn getSettings + CT-10 settings consumption', () => {
  it('applies settings changed mid-run on the very next turn', async (): Promise<void> => {
    const { gateway, requests } = createGateway(() => completion('推进指令'));
    const runner = new ContinuationRunner({ aiGateway: gateway, materialStore: new ContinuationMaterialStore(), clock: createClock() });
    let promptText = 'PROMPT-A';
    const getSettings = vi.fn(() => ({ agentPrompts: { instructionComposer: promptText } }));
    const executor: ContinuationTurnExecutor = async (instruction) => {
      promptText = 'PROMPT-B';
      return { ok: true, output: `已生成：${instruction}` };
    };
    const final = await runner.run({
      session: makeSession([makeOutline(0, 2)]),
      turnExecutor: executor,
      getSettings,
    });
    expect(final.status).toBe('completed');
    expect(getSettings.mock.calls.length).toBeGreaterThanOrEqual(2);
    const systems = requests.map((r) => r.messages[0]?.content ?? '');
    expect(systems[0]).toContain('PROMPT-A');
    expect(systems[1]).toContain('PROMPT-B');
  });

  it('honors loopDelaySeconds between turns', async (): Promise<void> => {
    const { gateway } = createGateway(() => completion('推进指令'));
    const runner = new ContinuationRunner({ aiGateway: gateway, materialStore: new ContinuationMaterialStore(), clock: createClock() });
    const started = Date.now();
    const final = await runner.run({
      session: makeSession([makeOutline(0, 2)]),
      turnExecutor: okExecutor('正文'),
      loopDelaySeconds: 0.05,
    });
    expect(final.status).toBe('completed');
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
  });
});

// ─── CT-21/CT-30: real floors, tables, unsettled history, context rules ─────

describe('W12-C CT-21 real floor/table reads + CT-30 context rules', () => {
  it('resolves $STORY_RANGE/$TABLE/$HISTORY_UNSETTLED/$OUTLINE_WINDOW against real data', async (): Promise<void> => {
    const queue: string[] = [
      '{"action":"read","reads":["$STORY_RANGE:10-12","$TABLE:纪要表:1-2","$HISTORY_UNSETTLED","$OUTLINE_WINDOW"]}',
      '{"action":"open_round","focus":"推进钟楼线索","summary":"开场"}',
    ];
    const { gateway, requests } = queueGateway(queue);
    const runner = new ContinuationRunner({ aiGateway: gateway, materialStore: new ContinuationMaterialStore(), clock: createClock() });
    const received: string[] = [];
    const final = await runner.run({
      session: makeSession([makeOutline(0, 1, '钟楼夜谈')]),
      turnExecutor: okExecutor('正文', received),
      agenticMode: true,
      openingWorkflowEnabled: false,
      contextExcludeRules: [{ start: '<thinking>', end: '</thinking>' }],
      getChatFloors: () => [
        { index: 10, role: 'assistant', text: '真实<thinking>秘密推理</thinking>正文十' },
        { index: 11, role: 'user', text: '用户碎碎念十一' },
        { index: 12, role: 'assistant', text: '真实正文十二' },
        { index: 13, role: 'assistant', text: '未结算正文十三' },
      ],
      getTables: () => [
        { name: '纪要表', headers: ['编号', '事件'], rows: [['AM001', '事件一'], ['AM002', '事件二'], ['AM003', '事件三不应出现']] },
      ],
    });
    expect(final.status).toBe('completed');
    expect(received).toEqual(['推进钟楼线索']);
    const transcript = transcriptOf(requests);
    // Real AI floors (user floor 11 excluded from story range).
    expect(transcript).toContain('真实正文十');
    expect(transcript).toContain('真实正文十二');
    expect(transcript).not.toContain('用户碎碎念十一');
    // CT-30: excluded <thinking> block never reaches the agent.
    expect(transcript).not.toContain('秘密推理');
    // Table range 1-2 only.
    expect(transcript).toContain('AM001');
    expect(transcript).toContain('AM002');
    expect(transcript).not.toContain('AM003');
    // Unsettled history + outline window.
    expect(transcript).toContain('未结算正文十三');
    expect(transcript).toContain('钟楼夜谈');
    expect(transcript).toContain('大纲窗口');
  });

  it('limits the searchable story window by storyWindowFloors', async (): Promise<void> => {
    const queue: string[] = [
      '{"action":"search","query":"MARK1"}\n{"action":"search","query":"MARK5"}',
      '{"action":"open_round","focus":"推进","summary":"s"}',
    ];
    const { gateway, requests } = queueGateway(queue);
    const runner = new ContinuationRunner({ aiGateway: gateway, materialStore: new ContinuationMaterialStore(), clock: createClock() });
    const final = await runner.run({
      session: makeSession([makeOutline(0, 1)]),
      turnExecutor: okExecutor('正文'),
      agenticMode: true,
      openingWorkflowEnabled: false,
      storyWindowFloors: 2,
      getChatFloors: () => [1, 2, 3, 4, 5].map((index) => ({
        index,
        role: 'assistant',
        text: index === 1 ? 'MARK1 一号楼正文' : index === 5 ? 'MARK5 五号楼正文' : `普通正文${index}`,
      })),
    });
    expect(final.status).toBe('completed');
    const transcript = transcriptOf(requests);
    expect(transcript).toContain('MARK5 五号楼正文');
    expect(transcript).not.toContain('一号楼正文');
  });
});

// ─── CT-22: read gate on search, cursor key, resume counters ────────────────

describe('W12-C CT-22 read gate / cursor key / resume counters', () => {
  it('gates search batches, not only readMaterial', async (): Promise<void> => {
    const queue: string[] = [
      '{"action":"search","query":"正文长文"}',
      '{"action":"open_round","focus":"推进","summary":"s"}',
    ];
    const { gateway, requests } = queueGateway(queue);
    const runner = new ContinuationRunner({ aiGateway: gateway, materialStore: new ContinuationMaterialStore(), clock: createClock() });
    const final = await runner.run({
      session: makeSession([makeOutline(0, 1)]),
      turnExecutor: okExecutor('正文'),
      agenticMode: true,
      openingWorkflowEnabled: false,
      agentReadTokenBudget: 10,
      agentReadFallbackTokens: 10,
      historyTokenBudget: 100_000,
      getChatFloors: () => [{ index: 3, role: 'assistant', text: `正文长文${'细节铺陈。'.repeat(120)}` }],
    });
    expect(final.status).toBe('completed');
    expect(transcriptOf(requests)).toContain('读取被门禁打回');
  });

  it('builds cursor keys from stageIndex + turnIndex', (): void => {
    expect(buildContinuationRunCursorKey('sess', 2, 5)).toBe('sess#2#5');
    expect(buildCursorKeyAlias('sess', 0, 0)).toBe('sess#0#0');
  });

  it('preserves budget counters across main-loop resume', async (): Promise<void> => {
    const ports: AgentToolRuntimePorts = {
      readMaterial: async () => '资料正文',
    };
    const firstQueue = [
      '{"action":"read","reads":["$HOOKS"]}',
      '{"action":"open_round","focus":"推进","summary":"s"}',
    ];
    const firstModel = async (): Promise<string> => firstQueue.shift() ?? '{"action":"finalize","instruction":"x","summary":"s"}';
    const yielded = await runContinuationAgentMainLoop({
      modelCall: firstModel,
      ports,
      userPrompt: '开始',
      budget: { maxReads: 1 },
    });
    expect(yielded.status).toBe('open_round_yield');
    if (yielded.status !== 'open_round_yield') throw new Error('expected yield');
    expect(yielded.toolRounds).toBe(1);

    const secondQueue = [
      '{"action":"read","reads":["$HOOKS_LEDGER:H1"]}',
      '{"action":"finalize","instruction":"交付指令","summary":"s"}',
    ];
    const secondModel = async (): Promise<string> => secondQueue.shift() ?? '{"action":"finalize","instruction":"x","summary":"s"}';
    const resumed = await runContinuationAgentMainLoop({
      modelCall: secondModel,
      ports,
      resumeFrom: yielded.resumeState,
      budget: { maxReads: 1 },
    });
    expect(resumed.status).toBe('finalized');
    // Resumed tool-batch budget (1) was already spent: the read is refused.
    expect(resumed.toolRounds).toBe(1);
    const types = resumed.events.map((e) => e.type);
    expect(types).toContain('tool_result');
  });
});

function buildCursorKeyAlias(sessionId: string, stageIndex: number, turnIndex: number): string {
  return buildContinuationRunCursorKey(sessionId, stageIndex, turnIndex);
}

// ─── P0-05: workflow, writable subagents, calibrate/correct/finalize ────────

describe('W12-C P0-05 fixed opening workflow + writable subagents', () => {
  it('runs maintenance/arc/planning/composer/final-review on open_round instead of bare focus', async (): Promise<void> => {
    const counts = new Map<string, number>();
    const { gateway, requests } = createGateway(async (req) => {
      const system = req.messages[0]?.content ?? '';
      const user = req.messages.map((m) => m.content).join('\n');
      const bump = (key: string): number => {
        const next = (counts.get(key) ?? 0) + 1;
        counts.set(key, next);
        return next;
      };
      if (system.includes('P-MAINT')) {
        return completion(bump('maint') === 1
          ? '{"action":"write_sql","sql":"INSERT INTO hooks (id, summary, status) VALUES (\'H900\', \'钟楼伏笔未回收\', \'planted\')"}'
          : '{"summary":"未结算正文已结算","detail":"维护完成","findings":[]}');
      }
      if (system.includes('P-ARC')) return completion('{"summary":"总纲核对无误","detail":"","findings":[]}');
      if (system.includes('P-MAINLINE')) return completion('{"summary":"主线推进到钟楼","detail":"","findings":[]}');
      if (system.includes('P-BEAT')) return completion('{"summary":"节拍先压后放","detail":"","findings":[]}');
      if (system.includes('P-COMPOSER')) return completion('{"instruction":"编排后的本轮指令ABC","summary":"s"}');
      if (system.includes('P-FINAL')) return completion('APPROVE');
      if (system.includes('MAIN-SYS')) {
        if (user.includes('【宿主生成回复】')) return completion('{"action":"finalize","instruction":"不应到达","summary":"s"}');
        return completion('{"action":"open_round","focus":"原始焦点","summary":"开场"}');
      }
      return completion('{"action":"finalize","instruction":"兜底交付","summary":"s"}');
    });
    const store = new ContinuationMaterialStore();
    const runner = new ContinuationRunner({ aiGateway: gateway, materialStore: store, clock: createClock() });
    const received: string[] = [];
    const final = await runner.run({
      session: makeSession([makeOutline(0, 1, '钟楼夜谈')]),
      turnExecutor: okExecutor('宿主正文', received),
      agenticMode: true,
      agentPrompts: {
        main: 'MAIN-SYS',
        maintainer: 'P-MAINT',
        arcArchitect: 'P-ARC',
        mainlinePlanner: 'P-MAINLINE',
        beatPlanner: 'P-BEAT',
        instructionComposer: 'P-COMPOSER',
        finalReviewer: 'P-FINAL',
      },
      getChatFloors: () => [{ index: 5, role: 'assistant', text: '未结算正文XYZ' }],
    });
    expect(final.status).toBe('completed');
    // Composed instruction replaces the bare focus.
    expect(received).toEqual(['编排后的本轮指令ABC']);
    expect(requests.length).toBeGreaterThanOrEqual(6);
    // Maintainer write set committed through the SQL write transaction.
    const hooks = store.list('hooks', 'chat-w12c');
    expect(hooks.map((m) => m.content).join('\n')).toContain('H900');
    expect(hooks.map((m) => m.content).join('\n')).toContain('钟楼伏笔未回收');
  });

  it('commits subagent delta/sql write sets in writable mode (never silently dropped)', async (): Promise<void> => {
    const written: string[] = [];
    const ports: AgentToolRuntimePorts = {
      stageWrite: async (req) => {
        written.push(req.sql);
        return { status: 'committed', message: '已提交' };
      },
    };
    const queue = [
      '{"summary":"维护完成","detail":"已核对","findings":[],"delta":{"hooks":[{"id":"H777","summary":"新伏笔","status":"planted","importance":"high","plantedIndex":3}]}}',
    ];
    const result = await runContinuationSubagent({
      agentName: 'hook-cognition-maintainer',
      prompt: '维护',
      modelCall: async () => queue.shift() ?? '{"summary":"x","detail":"","findings":[]}',
      ports,
      allowWrites: true,
    });
    expect(result.ok).toBe(true);
    expect(written).toHaveLength(1);
    expect(written[0]).toContain('INSERT INTO hooks');
    expect(written[0]).toContain('H777');
    expect(result.writeStatements).toHaveLength(1);
  });

  it('registers finalize.constraints and userRequirements writes end-to-end', async (): Promise<void> => {
    const queue: string[] = [
      '{"action":"write","sql":"INSERT INTO user_requirements (id, payload) VALUES (\'userRequirements\', \'[\\"用户要求ABC\\"]\')"}',
      '{"action":"finalize","instruction":"交付指令XYZ","summary":"s","constraints":{"add":["主角不得死亡"],"retire":[]}}',
    ];
    const { gateway } = queueGateway(queue);
    const store = new ContinuationMaterialStore();
    const runner = new ContinuationRunner({ aiGateway: gateway, materialStore: store, clock: createClock() });
    const received: string[] = [];
    const final = await runner.run({
      session: makeSession([makeOutline(0, 1)]),
      turnExecutor: okExecutor('正文', received),
      agenticMode: true,
      openingWorkflowEnabled: false,
    });
    expect(final.status).toBe('completed');
    expect(received).toEqual(['交付指令XYZ']);
    expect(store.list('constraints', 'chat-w12c').map((m) => m.content).join('\n')).toContain('主角不得死亡');
    expect(store.list('userRequirements', 'chat-w12c').map((m) => m.content).join('\n')).toContain('用户要求ABC');
  });

  it('wires calibrate_progress stage completion and correct_materials settlement', async (): Promise<void> => {
    const queue: string[] = [
      '{"action":"correct_materials","reason":"回溯结算起点","settlementStartIndex":7,"userMessageId":42}',
      '{"action":"calibrate_progress","reason":"阶段达成","stageId":"stage-0","revision":1,"completeStage":true}',
      '{"action":"open_round","focus":"校准后焦点","summary":"s"}',
    ];
    const { gateway, requests } = queueGateway(queue);
    const runner = new ContinuationRunner({ aiGateway: gateway, materialStore: new ContinuationMaterialStore(), clock: createClock() });
    const received: string[] = [];
    const final = await runner.run({
      session: makeSession([makeOutline(0, 3)]),
      turnExecutor: okExecutor('正文', received),
      agenticMode: true,
      openingWorkflowEnabled: false,
      getChatFloors: () => [{ index: 7, role: 'assistant', text: '第七楼正文' }],
    });
    // One host turn closes a 3-turn stage via calibrate_progress.
    expect(received).toHaveLength(1);
    expect(final.status).toBe('completed');
    expect(transcriptOf(requests)).toContain('结算起点已更新为楼层 7');
  });
});

// ─── CT-25: real settled index + evidence whitelist ─────────────────────────

describe('W12-C CT-25 real settledThroughIndex for write transactions', () => {
  it('accepts chronology evidence at real AI floor indexes beyond the turn count', async (): Promise<void> => {
    const chronologySql = `INSERT INTO chronology (id, payload) VALUES ('C001', '${JSON.stringify({ anchor: '钟楼响动', elapsed: '入夜后', transition: '夜幕降临', evidenceIndexes: [12] })}')`;
    const queue: string[] = [
      JSON.stringify({ action: 'write', sql: chronologySql }),
      '{"action":"open_round","focus":"推进","summary":"s"}',
    ];
    const { gateway, requests } = queueGateway(queue);
    const store = new ContinuationMaterialStore();
    const runner = new ContinuationRunner({ aiGateway: gateway, materialStore: store, clock: createClock() });
    const final = await runner.run({
      session: makeSession([makeOutline(0, 1)]),
      turnExecutor: okExecutor('正文'),
      agenticMode: true,
      openingWorkflowEnabled: false,
      getChatFloors: () => [
        { index: 10, role: 'assistant', text: '第十楼' },
        { index: 12, role: 'assistant', text: '第十二楼' },
      ],
    });
    expect(final.status).toBe('completed');
    expect(transcriptOf(requests)).toContain('写入已提交（chronology）');
    const chronology = store.list('chronology', 'chat-w12c');
    expect(chronology.map((m) => m.content).join('\n')).toContain('钟楼响动');
  });
});

// ─── CT-26/CT-23: generated prose capture + onEvent/context sections ────────

describe('W12-C CT-26 generated prose capture + CT-23 onEvent/context', () => {
  it('captures host prose into generatedSummary when the executor returns no output', async (): Promise<void> => {
    const { gateway } = createGateway(() => completion('推进指令'));
    const runner = new ContinuationRunner({ aiGateway: gateway, materialStore: new ContinuationMaterialStore(), clock: createClock() });
    let floors = [{ index: 5, role: 'assistant', text: '旧正文' }];
    const executor: ContinuationTurnExecutor = async () => {
      floors = [...floors, { index: 6, role: 'assistant', text: '新生成正文DEF' }];
      return { ok: true };
    };
    const final = await runner.run({
      session: makeSession([makeOutline(0, 1)]),
      turnExecutor: executor,
      getChatFloors: () => floors,
    });
    expect(final.status).toBe('completed');
    expect(final.turnLogs[0]?.generatedSummary).toContain('新生成正文DEF');
  });

  it('forwards main-loop events via onEvent and injects catalogs into the prompt', async (): Promise<void> => {
    const queue: string[] = ['{"action":"open_round","focus":"推进","summary":"s"}'];
    const { gateway, requests } = queueGateway(queue);
    const runner = new ContinuationRunner({ aiGateway: gateway, materialStore: new ContinuationMaterialStore(), clock: createClock() });
    const events: string[] = [];
    const final = await runner.run({
      session: makeSession([makeOutline(0, 1)]),
      turnExecutor: okExecutor('正文'),
      agenticMode: true,
      openingWorkflowEnabled: false,
      onEvent: (event) => events.push(event.type),
      getChatFloors: () => [{ index: 3, role: 'assistant', text: '第三楼正文' }],
    });
    expect(final.status).toBe('completed');
    expect(events).toContain('run_started');
    expect(events).toContain('open_round_yield');
    const transcript = transcriptOf(requests);
    expect(transcript).toContain('【运行预算】');
    expect(transcript).toContain('可派工子代理目录');
    expect(transcript).toContain('【资料模块目录】');
    expect(transcript).toContain('【正文楼层目录】');
    expect(transcript).toContain('楼层 3');
  });
});

// ─── CT-29: web routing + budgets + webRefs ─────────────────────────────────

describe('W12-C CT-29 web tool routing and budgets', () => {
  it('enforces maxToolRounds/maxPages/blockedDomains and records webRefs', async (): Promise<void> => {
    const provider = vi.fn(async (_query: string): Promise<string> => '网页结果XYZ https://example.com/page-1');
    const queue: string[] = [
      '{"action":"web_read","url":"https://blocked.example.com/secret"}',
      '{"action":"encyclopedia_read","source":"moegirl","title":"词条甲"}',
      '{"action":"encyclopedia_read","source":"moegirl","title":"词条乙"}',
      '{"action":"web_search","query":"钟楼"}',
      '{"action":"open_round","focus":"推进","summary":"s"}',
    ];
    const { gateway, requests } = queueGateway(queue);
    const store = new ContinuationMaterialStore();
    const runner = new ContinuationRunner({
      aiGateway: gateway,
      materialStore: store,
      clock: createClock(),
      webResearchProvider: provider,
    });
    const final = await runner.run({
      session: makeSession([makeOutline(0, 1)]),
      turnExecutor: okExecutor('正文'),
      agenticMode: true,
      openingWorkflowEnabled: false,
      webResearchEnabled: true,
      webResearch: { maxToolRounds: 3, maxPages: 1, blockedDomains: 'blocked.example.com' },
    });
    expect(final.status).toBe('completed');
    // Opening prefetch (stage query) runs once; the blocked URL and the
    // over-page-limit title never reach the provider — only 词条甲 does.
    const providerQueries = provider.mock.calls.map((c) => String(c[0]));
    expect(providerQueries).toEqual(['Stage 0 Goal 0 Beat A Beat B', '词条甲']);
    expect(providerQueries.join('\n')).not.toContain('blocked.example.com');
    expect(providerQueries.join('\n')).not.toContain('词条乙');
    const transcript = transcriptOf(requests);
    expect(transcript).toContain('黑名单');
    expect(transcript).toContain('页数已达上限');
    expect(transcript).toContain('轮次已用尽');
    const refs = store.list('webRefs', 'chat-w12c').map((m) => m.content).join('\n');
    expect(refs).toContain('blocked.example.com');
    expect(refs).toContain('example.com');
  });

  it('ContinuationWebResearchBudget counts rounds/pages and blocks domains', (): void => {
    const budget = new ContinuationWebResearchBudget({ maxToolRounds: 1, maxPages: 1, blockedDomains: 'bad.example.com, other.org' });
    expect(budget.isBlockedUrl('https://bad.example.com/x')).toBe(true);
    expect(budget.isBlockedUrl('https://sub.other.org/x')).toBe(true);
    expect(budget.isBlockedUrl('https://good.example.com/x')).toBe(false);
    expect(budget.tryConsumeRound()).toBe(true);
    expect(budget.tryConsumeRound()).toBe(false);
    expect(budget.tryConsumePage()).toBe(true);
    expect(budget.tryConsumePage()).toBe(false);
  });
});

// ─── CT-31: distinct drift scopes ───────────────────────────────────────────

describe('W12-C CT-31 distinct composer/main drift scopes', () => {
  it('does not false-drift when alternating composer and main prompts', async (): Promise<void> => {
    const queue: string[] = [
      '{"action":"open_round","focus":"第一轮","summary":"s"}',
      '{"action":"open_round","focus":"第二轮","summary":"s"}',
    ];
    const { gateway } = queueGateway(queue);
    const runner = new ContinuationRunner({ aiGateway: gateway, materialStore: new ContinuationMaterialStore(), clock: createClock() });
    const final = await runner.run({
      session: makeSession([makeOutline(0, 2)]),
      turnExecutor: okExecutor('正文'),
      agenticMode: true,
      openingWorkflowEnabled: false,
      promptCacheEnabled: true,
      agentPrompts: { main: 'MAIN-SYSTEM-PROMPT' },
    });
    expect(final.status).toBe('completed');
    const report = runner.getLastPromptDriftReport('w12c-session');
    expect(report).toBeDefined();
    expect(report?.systemDrift).toBe(false);
    expect(report?.headDrift).toBe(false);
  });
});

// ─── CT-33: worldbook source modes, allowlists, full content ────────────────

function makeWorldbookHost(books: Record<string, Array<{ uid: number; comment: string; content: string }>>): IHostGateway {
  const host = {
    isWorldbookAvailable: () => true,
    listWorldbooks: async () => Object.keys(books),
    resolveRawWorldbookName: async (name: string) => name,
    getCharacterWorldbookBinding: async () => ({ primary: '绑定书', additional: [] }),
    getActiveWorldbookNames: async () => ['活跃书'],
    getWorldbookEntries: async (book: string) => (books[book] ?? []).map((e) => ({
      ...e,
      keys: [],
      secondaryKeys: [],
      constant: false,
      enabled: true,
      selective: false,
      order: 1,
      position: 0,
    })),
    dispose: () => {},
  };
  return host as unknown as IHostGateway;
}

describe('W12-C CT-33 worldbook snapshot source modes + full content', () => {
  const books = {
    '绑定书': [{ uid: 1, comment: '绑定条目', content: '绑定书正文AAA' }],
    '手动书': [{ uid: 2, comment: '手动条目', content: '手动书正文BBB' }],
    '活跃书': [{ uid: 3, comment: '活跃条目', content: '活跃书正文CCC' }],
  };

  it('honors manual source mode and entry allowlists (empty list = zero entries)', async (): Promise<void> => {
    const host = makeWorldbookHost(books);
    const manual = await captureContinuationWorldbookSnapshot(host, {
      sourceMode: 'manual',
      manualBookNames: ['手动书'],
    });
    expect(manual.entries.map((e) => e.bookName)).toEqual(['手动书']);
    expect(renderContinuationWorldbookFullText(manual)).toContain('手动书正文BBB');

    const emptyAllowlist = await captureContinuationWorldbookSnapshot(host, {
      sourceMode: 'character',
      enabledEntriesByBook: { '绑定书': [] },
    });
    expect(emptyAllowlist.entries).toHaveLength(0);

    const allowlistOne = await captureContinuationWorldbookSnapshot(host, {
      sourceMode: 'character',
      enabledEntriesByBook: { '绑定书': [1] },
    });
    expect(allowlistOne.entries).toHaveLength(1);
  });

  it('honors active source mode (host active books + binding)', async (): Promise<void> => {
    const host = makeWorldbookHost(books);
    const active = await captureContinuationWorldbookSnapshot(host, { sourceMode: 'active' });
    const names = active.entries.map((e) => e.bookName).sort();
    expect(names).toEqual(['活跃书', '绑定书']);
    expect(renderContinuationWorldbookFullText(active)).toContain('活跃书正文CCC');
  });
});
