import { describe, expect, it, vi } from 'vitest';
import type { AiChatMessage, AiCompletionRequest, AiCompletionResult, IAiGateway } from '../../../src/domain/contracts';
import {
  AGENT_DEFAULT_PROMPTS_V39,
  AgentProtocolError,
  V39_UPGRADED_AGENT_ROLES,
  describeAgentActionLabel,
  extractFirstJsonObject,
  extractJsonObjects,
  getV39DefaultPrompt,
  normalizeAgentRunBudget,
  parseAgentComposerOutput,
  parseAgentJsonPayloadDraft,
  parseAgentMainAction,
  parseAgentMainOutput,
  parseAgentSubagentToolCalls,
  parseAgentToolCall,
  parseAgentWebToolCall,
  parseJsonLenient,
  renderAgentCorrectionGuide,
  type AgentToolRuntimePorts,
} from '../../../src/domain/continuation/agent/agent-protocol';
import {
  detectForbiddenSubagentAction,
  isSubagentAllowedToolKind,
  isSubagentForbiddenAction,
  modelCallerFromGateway,
  runContinuationSubagent,
  type AgentModelCaller,
  type AgentSubagentEvent,
} from '../../../src/domain/continuation/agent/agent-subagent-runtime';
import {
  applyCalibrateProgress,
  createInitialProgress,
  renderAgentToolResults,
  runContinuationAgentMainLoop,
  shouldCheckpoint,
  type AgentMainLoopEvent,
} from '../../../src/domain/continuation/agent/agent-main-loop';

// ─── Helpers ────────────────────────────────────────────────────────────────

function makeAbortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

function createQueueModel(outputs: readonly string[]): { modelCall: AgentModelCaller; calls: AiChatMessage[][] } {
  const queue: string[] = [...outputs];
  const calls: AiChatMessage[][] = [];
  const modelCall: AgentModelCaller = async (messages: readonly AiChatMessage[], signal?: AbortSignal): Promise<string> => {
    calls.push(messages.map((m: AiChatMessage): AiChatMessage => ({ ...m })));
    if (signal?.aborted) {
      throw makeAbortError();
    }
    const next = queue.shift();
    return next ?? '{"action":"finalize","instruction":"默认交付指令","summary":"默认"}';
  };
  return { modelCall, calls };
}

function createFakePorts(): {
  ports: AgentToolRuntimePorts;
  readMaterial: ReturnType<typeof vi.fn>;
  searchCorpus: ReturnType<typeof vi.fn>;
  searchWorldbook: ReturnType<typeof vi.fn>;
  webResearch: ReturnType<typeof vi.fn>;
  stageWrite: ReturnType<typeof vi.fn>;
} {
  const readMaterial = vi.fn(async (): Promise<string> => '资料正文：营地夜谈原文');
  const searchCorpus = vi.fn(async (): Promise<string> => '检索命中：楼层 12');
  const searchWorldbook = vi.fn(async (): Promise<string> => '世界书命中：组织设定');
  const webResearch = vi.fn(async (): Promise<string> => '网页检索结果：词条摘要');
  const stageWrite = vi.fn(async (): Promise<{ status: 'staged'; message: string }> => ({ status: 'staged', message: '已暂存' }));
  const ports: AgentToolRuntimePorts = { readMaterial, searchCorpus, searchWorldbook, webResearch, stageWrite };
  return { ports, readMaterial, searchCorpus, searchWorldbook, webResearch, stageWrite };
}

function hangingModelCall(): AgentModelCaller {
  const modelCall: AgentModelCaller = async (
    _messages: readonly AiChatMessage[],
    signal?: AbortSignal,
  ): Promise<string> => {
    await new Promise<never>((_resolve: (value: never) => void, reject: (reason?: unknown) => void): void => {
      void _resolve;
      signal?.addEventListener('abort', (): void => reject(makeAbortError()), { once: true });
    });
    return '';
  };
  return modelCall;
}

// ─── Protocol parsing ───────────────────────────────────────────────────────

describe('agent protocol extraction & lenient parsing', () => {
  it('extracts balanced objects from prose and fences, honoring nesting and the scan limit', (): void => {
    expect(extractFirstJsonObject('前言 {"a":{"b":1}} 后语')).toBe('{"a":{"b":1}}');
    expect(extractFirstJsonObject('没有对象')).toBeNull();
    const many = Array.from({ length: 9 }, (_v: unknown, i: number): string => `{"i":${i}}`).join('\n');
    expect(extractJsonObjects(many)).toHaveLength(6);
    expect(extractJsonObjects('```json\n{"action":"read","reads":["$X"]}\n```')).toEqual(['{"action":"read","reads":["$X"]}']);
  });

  it('parses loose JSON (single quotes, trailing commas) leniently', (): void => {
    const parsed = parseJsonLenient("{'action':'read','reads':['$A',],}");
    expect(parsed).toEqual({ action: 'read', reads: ['$A'] });
  });

  it('salvages truncated payload drafts keeping completed entries', (): void => {
    const raw = '{"summary":"s","items":[{"id":"a"},{"id":"b"';
    const draft = parseAgentJsonPayloadDraft(raw, '', ['items']);
    expect(draft.truncated).toBe(true);
    expect(draft.payload.summary).toBe('s');
    const items = draft.payload.items as unknown[];
    expect(items).toEqual([{ id: 'a' }]);
  });

  it('strip reasoning blocks and prefill continuations are tolerated', (): void => {
    const action = parseAgentMainOutput('<think>先想想</think>{"action":"finalize","instruction":"写营地夜谈","summary":"s"}');
    expect(action.kind).toBe('finalize');
    const prefilled = parseAgentMainOutput('e","instruction":"写营地夜谈","summary":"s"}', '{"action":"finaliz');
    expect(prefilled.kind).toBe('finalize');
    if (prefilled.kind === 'finalize') {
      expect(prefilled.instruction).toBe('写营地夜谈');
    }
  });
});

describe('agent protocol action parsing', () => {
  it('parses read/search/worldbook_search tool calls with caps and defaults', (): void => {
    expect(parseAgentToolCall({ action: 'read', reads: ['$STORY', '$STORY'] })).toEqual({ kind: 'read', reads: ['$STORY'] });
    expect((): unknown => parseAgentToolCall({ action: 'read', reads: [] })).toThrow(AgentProtocolError);
    expect((): unknown => parseAgentToolCall({ action: 'read', reads: Array.from({ length: 9 }, (_v: unknown, i: number): string => `$A${i}`) })).toThrow(/最多 8 个地址/);
    const search = parseAgentToolCall({ action: 'search', query: '营地', maxResults: 500 });
    expect(search).toEqual({ kind: 'search', query: '营地', scope: ['story', 'tables', 'modules', 'outline', 'worldbook'], isRegex: false, maxResults: 100 });
    expect((): unknown => parseAgentToolCall({ action: 'search', query: 'x', scope: ['bogus'] })).toThrow(/scope/);
    expect(parseAgentToolCall({ action: 'worldbook_search', query: '组织' })).toEqual({ kind: 'worldbook_search', query: '组织', maxResults: 30 });
  });

  it('parses web tool calls including encyclopedia source aliases', (): void => {
    expect(parseAgentWebToolCall({ action: 'web_search', query: '主角设定' })).toEqual({ kind: 'web_search', query: '主角设定' });
    expect(parseAgentWebToolCall({ action: 'encyclopedia_search', query: 'q', sources: ['萌娘'] })).toEqual({
      kind: 'encyclopedia_search',
      query: 'q',
      sources: ['moegirl'],
    });
    expect(parseAgentWebToolCall({ action: 'encyclopedia_read', source: 'zhwiki', title: '词条' })).toEqual({
      kind: 'encyclopedia_read',
      source: 'wikipedia_zh',
      title: '词条',
    });
    expect((): unknown => parseAgentWebToolCall({ action: 'encyclopedia_read', source: 'moegirl' })).toThrow(/title/);
    expect((): unknown => parseAgentWebToolCall({ action: 'web_read', url: '  ' })).toThrow(/url/);
  });

  it('collects multi-object tool batches and ignores mixed decision objects', (): void => {
    const raw = '{"action":"read","reads":["$A"]}\n{"action":"search","query":"x"}\n{"action":"finalize","instruction":"y"}';
    const action = parseAgentMainOutput(raw);
    expect(action.kind).toBe('tools');
    if (action.kind === 'tools') {
      expect(action.calls.map((c): string => c.kind)).toEqual(['read', 'search']);
    }
    expect(describeAgentActionLabel(action)).toContain('2 个');
  });

  it('supports spec aliases: spawn_subagent, write/sql_write, calibrate_progress, finish', (): void => {
    const spawned = parseAgentMainAction({ action: 'spawn_subagent', delegations: [{ agentName: 'web-researcher', prompt: '查设定', reads: ['$X'] }] });
    expect(spawned.kind).toBe('spawn_subagent');
    const delegated = parseAgentMainAction({ action: 'delegate', delegations: [{ name: 'arc-architect', task: '维护总纲' }] });
    expect(delegated.kind).toBe('spawn_subagent');
    if (delegated.kind === 'spawn_subagent') {
      expect(delegated.delegations[0]).toEqual({ agentName: 'arc-architect', prompt: '维护总纲', reads: [] });
    }
    for (const name of ['write', 'sql_write', 'write_sql'] as const) {
      const written = parseAgentMainAction({ action: name, thought: 't', sql: 'INSERT INTO x VALUES (1)' });
      expect(written.kind).toBe('write_sql');
    }
    const calibrated = parseAgentMainAction({ action: 'calibrate_progress', reason: '正文推进', stageId: 'stage-1', revision: 2, progressDelta: 1 });
    expect(calibrated.kind).toBe('calibrate_progress');
    const adjusted = parseAgentMainAction({ action: 'adjust_progress', reason: 'r', stageId: 'stage-1', revision: 2, completeStage: true });
    expect(adjusted.kind).toBe('calibrate_progress');
    const finished = parseAgentMainAction({ action: 'finish', instruction: '指令', constraints: { add: ['新约束'] } });
    expect(finished.kind).toBe('finalize');
    if (finished.kind === 'finalize') {
      expect(finished.constraints).toEqual({ add: ['新约束'], retire: [] });
    }
  });

  it('rejects malformed actions with feed-back-able errors', (): void => {
    expect((): unknown => parseAgentMainAction({ action: 'finalize' })).toThrow(/instruction/);
    expect((): unknown => parseAgentMainAction({ action: 'spawn_subagent', delegations: [{ agentName: 'x', prompt: 'y' }] }, false)).toThrow(/spawn_subagent/);
    expect((): unknown => parseAgentMainAction({ action: 'calibrate_progress', reason: 'r', stageId: 's', revision: 1, nextTurnId: 't1', completeStage: true })).toThrow(/只能给一项/);
    expect((): unknown => parseAgentMainAction({ action: 'calibrate_progress', reason: 'r', stageId: 's', revision: 0, progressDelta: 1 })).toThrow(/revision/);
    expect((): unknown => parseAgentMainAction({ action: 'write', sql: '  ' })).toThrow(/sql/);
    expect((): unknown => parseAgentMainAction({ action: 'correct_materials', reason: '', sql: '' })).toThrow(/实际字段状态/);
    expect((): unknown => parseAgentMainOutput('完全没有 JSON 的散文')).toThrow(AgentProtocolError);
    expect((): unknown => parseAgentMainOutput('')).toThrow(/返回为空/);
  });

  it('parses open_round and composer outputs', (): void => {
    const action = parseAgentMainAction({ action: 'open_round', focus: '营地夜谈', dispatchWebResearcher: true });
    expect(action).toEqual({ kind: 'open_round', thought: '', focus: '营地夜谈', summary: '', dispatchWebResearcher: true });
    expect((): unknown => parseAgentMainAction({ action: 'open_round' })).toThrow(/focus/);
    expect(parseAgentComposerOutput({ instruction: '指令', constraints: { retire: ['旧约束'] } })).toEqual({
      instruction: '指令',
      summary: '',
      constraints: { add: [], retire: ['旧约束'] },
    });
    expect(parseAgentSubagentToolCalls('{"summary":"结论"}')).toBeNull();
    expect(parseAgentSubagentToolCalls('{"action":"search","query":"x"}')).toEqual([
      { kind: 'search', query: 'x', scope: ['story', 'tables', 'modules', 'outline', 'worldbook'], isRegex: false, maxResults: 30 },
    ]);
  });
});

describe('V39 default prompts & correction guidance', () => {
  it('ships all V39 roles with protocol-complete main/web prompts', (): void => {
    expect([...V39_UPGRADED_AGENT_ROLES].sort()).toEqual(Object.keys(AGENT_DEFAULT_PROMPTS_V39).sort());
    const main = AGENT_DEFAULT_PROMPTS_V39.main;
    for (const token of ['open_round', 'spawn_subagent', 'calibrate_progress', 'finalize', 'block', 'correct_materials', 'worldbook_search', 'web_search']) {
      expect(main).toContain(token);
    }
    const web = AGENT_DEFAULT_PROMPTS_V39.webResearcher;
    expect(web).toContain('SearXNG');
    expect(web).toContain('CSRF');
    expect(web).toContain('encyclopedia_search');
    expect(getV39DefaultPrompt('main')).toBe(main);
    expect(getV39DefaultPrompt('nope')).toBe('');
    expect(getV39DefaultPrompt('instructionComposer')).toContain('instruction');
  });

  it('renders state-aware correction guidance', (): void => {
    const generic = renderAgentCorrectionGuide({ reason: '动作不合法', allowSpawnSubagent: true, hasExecutableTurn: true });
    expect(generic).toContain('没有被采纳');
    expect(generic).toContain('"action":"open_round"');
    expect(generic).toContain('"action":"block"');
    const materials = renderAgentCorrectionGuide({
      reason: 'correct_materials 的 sql 为空',
      latestUserMessageId: 42,
      moduleRevisions: { hooks: 3 },
    });
    expect(materials).toContain('示例内容不可原样提交');
    expect(materials).toContain('最新真实用户消息 ID：42');
    expect(materials).toContain('"hooks":3');
    expect(materials).not.toContain('"action":"finalize"');
  });

  it('normalizes budgets with upstream defaults', (): void => {
    expect(normalizeAgentRunBudget()).toEqual({
      maxIterations: 8,
      maxDelegations: 6,
      maxSameAgent: 2,
      maxConcurrent: 3,
      maxReads: 8,
      maxExtraReads: 3,
    });
    expect(normalizeAgentRunBudget({ maxIterations: 0 }).maxIterations).toBe(1);
  });
});

// ─── Subagent runtime ───────────────────────────────────────────────────────

describe('runContinuationSubagent (restricted runtime)', () => {
  it('runs read → final contract flow through ports', async (): Promise<void> => {
    const { ports, readMaterial } = createFakePorts();
    const { modelCall } = createQueueModel([
      '{"action":"read","reads":["$STORY"]}',
      '{"summary":"已核对营地夜谈","detail":"正文停在篝火旁","findings":["情绪已结算"]}',
    ]);
    const events: AgentSubagentEvent[] = [];
    const result = await runContinuationSubagent({ agentName: 'mainline-planner', prompt: '核对进度', modelCall, ports, onEvent: (e: AgentSubagentEvent): void => { events.push(e); } });
    expect(result.ok).toBe(true);
    expect(result.outcome).toBe('completed');
    expect(result.summary).toContain('营地夜谈');
    expect(result.findings).toEqual(['情绪已结算']);
    expect(result.toolRounds).toBe(1);
    expect(readMaterial).toHaveBeenCalledTimes(1);
    expect(events.map((e: AgentSubagentEvent): string => e.type)).toContain('tool_result');
  });

  it('routes search/worldbook_search/web_search to their dedicated ports', async (): Promise<void> => {
    const { ports, searchCorpus, searchWorldbook, webResearch } = createFakePorts();
    const { modelCall } = createQueueModel([
      '{"action":"search","query":"营地"}\n{"action":"worldbook_search","query":"组织"}\n{"action":"web_search","query":"原作设定"}',
      '{"summary":"齐了","detail":"","findings":[]}',
    ]);
    const result = await runContinuationSubagent({ prompt: '查资料', modelCall, ports });
    expect(result.ok).toBe(true);
    expect(searchCorpus).toHaveBeenCalledTimes(1);
    expect(searchWorldbook).toHaveBeenCalledTimes(1);
    expect(webResearch).toHaveBeenCalledTimes(1);
    expect(result.expandedReads).toHaveLength(3);
  });

  it('strictly forbids writes and nested spawning, then recovers via correction', async (): Promise<void> => {
    const { ports, stageWrite } = createFakePorts();
    const { modelCall } = createQueueModel([
      '{"action":"write_sql","sql":"INSERT INTO hooks VALUES (1)"}',
      '{"action":"spawn_subagent","delegations":[{"agentName":"x","prompt":"y"}]}',
      '{"summary":"改为只读交付","detail":"已取证","findings":[]}',
    ]);
    const events: AgentSubagentEvent[] = [];
    const result = await runContinuationSubagent({
      prompt: '维护伏笔',
      modelCall,
      ports,
      onEvent: (e: AgentSubagentEvent): void => { events.push(e); },
    });
    expect(result.ok).toBe(true);
    expect(result.forbiddenActions).toEqual(['write_sql', 'spawn_subagent']);
    expect(stageWrite).not.toHaveBeenCalled();
    expect(events.filter((e: AgentSubagentEvent): boolean => e.type === 'forbidden_tool')).toHaveLength(2);
    expect(isSubagentForbiddenAction('sql_write')).toBe(true);
    expect(isSubagentForbiddenAction('finalize')).toBe(true);
    expect(isSubagentAllowedToolKind('read')).toBe(true);
    expect(isSubagentAllowedToolKind('write_sql')).toBe(false);
    expect(detectForbiddenSubagentAction('前文 {"action":"delegate","delegations":[]}')).toBe('delegate');
    expect(detectForbiddenSubagentAction('{"summary":"纯结论"}')).toBeNull();
  });

  it('gives up with forbidden_tool outcome after repeated write attempts', async (): Promise<void> => {
    const { ports, stageWrite } = createFakePorts();
    const { modelCall } = createQueueModel([
      '{"action":"write","sql":"DELETE FROM x"}',
      '{"action":"sql_write","sql":"DELETE FROM x"}',
      '{"summary":"不应到这里","detail":"","findings":[]}',
    ]);
    const result = await runContinuationSubagent({ prompt: '写', modelCall, ports, maxProtocolRetries: 1 });
    expect(result.ok).toBe(false);
    expect(result.outcome).toBe('forbidden_tool');
    expect(result.forbiddenActions).toEqual(['write', 'sql_write']);
    expect(result.rejectionReason).toContain('write');
    expect(stageWrite).not.toHaveBeenCalled();
  });

  it('corrects malformed tool output and plain-text finals', async (): Promise<void> => {
    const { ports } = createFakePorts();
    const { modelCall } = createQueueModel(['{"action":"read"}', '纯文本结论：已经核对完毕']);
    const result = await runContinuationSubagent({ prompt: '核对', modelCall, ports });
    expect(result.ok).toBe(true);
    expect(result.protocolRejections).toBe(1);
    expect(result.summary).toContain('纯文本结论');
  });

  it('enforces max tool rounds, dedups repeated reads, honors AbortSignal and timeout', async (): Promise<void> => {
    const portsA = createFakePorts();
    const a = createQueueModel([
      '{"action":"read","reads":["$A"]}',
      '{"action":"read","reads":["$A"]}',
      '{"action":"read","reads":["$B"]}',
      '{"summary":"完成","detail":"","findings":[]}',
    ]);
    const deduped = await runContinuationSubagent({ prompt: 'p', modelCall: a.modelCall, ports: portsA.ports, maxToolRounds: 5 });
    expect(deduped.ok).toBe(true);
    // Second identical read is answered from the dedup cache without re-calling the port.
    expect(portsA.readMaterial).toHaveBeenCalledTimes(2);

    const capped = createQueueModel([
      '{"action":"search","query":"一"}',
      '{"action":"search","query":"二"}',
      '{"summary":"被上限挡住后交付","detail":"","findings":[]}',
    ]);
    const cappedPorts = createFakePorts();
    const cappedResult = await runContinuationSubagent({ prompt: 'p', modelCall: capped.modelCall, ports: cappedPorts.ports, maxToolRounds: 1 });
    expect(cappedResult.ok).toBe(true);
    expect(cappedResult.toolRounds).toBe(1);
    expect(cappedPorts.searchCorpus).toHaveBeenCalledTimes(1);

    const abortedController = new AbortController();
    abortedController.abort(new Error('stop'));
    const pre = createQueueModel(['{"summary":"不应执行"}']);
    const aborted = await runContinuationSubagent({ prompt: 'p', modelCall: pre.modelCall, ports: createFakePorts().ports, signal: abortedController.signal });
    expect(aborted.ok).toBe(false);
    expect(aborted.outcome).toBe('aborted');
    expect(pre.calls).toHaveLength(0);

    const timed = await runContinuationSubagent({ prompt: 'p', modelCall: hangingModelCall(), ports: createFakePorts().ports, timeoutMs: 20 });
    expect(timed.ok).toBe(false);
    expect(timed.outcome).toBe('timeout');
  });

  it('adapts IAiGateway via modelCallerFromGateway', async (): Promise<void> => {
    const outputs: string[] = ['{"summary":"网关交付","detail":"","findings":[]}'];
    const gateway: IAiGateway = {
      complete: vi.fn(async (_req: AiCompletionRequest): Promise<AiCompletionResult> => ({
        content: outputs.shift() ?? '',
        model: 'mock',
        protocol: 'openai',
        durationMs: 1,
        logId: 'log-1',
      })),
      testConnection: vi.fn(async (): Promise<{ ok: boolean; latencyMs: number; model: string }> => ({ ok: true, latencyMs: 1, model: 'mock' })),
      fetchOpencodeGoUsage: vi.fn(async (): Promise<null> => null),
      getCallLogs: vi.fn((): readonly never[] => []),
      clearCallLogs: vi.fn((): void => undefined),
      dispose: vi.fn((): void => undefined),
    };
    const result = await runContinuationSubagent({
      prompt: 'p',
      modelCall: modelCallerFromGateway(gateway, { namespace: 'test-sub' }),
      ports: createFakePorts().ports,
    });
    expect(result.ok).toBe(true);
    expect(result.summary).toBe('网关交付');
  });
});

// ─── Progress helpers ───────────────────────────────────────────────────────

describe('progress calibration helpers', () => {
  it('applies calibrate_progress deltas, stage completion, and checkpoint cadence', (): void => {
    const initial = createInitialProgress({ stageId: 'stage-1', revision: 1, completedTurns: 4, totalTurns: 10 });
    expect(shouldCheckpoint(initial, 5, -1)).toBe(false);
    const step = applyCalibrateProgress(initial, {
      kind: 'calibrate_progress',
      thought: '',
      reason: '推进一轮',
      stageId: 'stage-1',
      revision: 2,
      progressDelta: 1,
    });
    expect(step.progress.completedTurns).toBe(5);
    expect(step.progress.progressDeltaTotal).toBe(1);
    expect(shouldCheckpoint(step.progress, 5, 4)).toBe(true);
    expect(shouldCheckpoint(step.progress, 5, 5)).toBe(false);
    const done = applyCalibrateProgress(step.progress, {
      kind: 'calibrate_progress',
      thought: '',
      reason: '阶段结束',
      stageId: 'stage-1',
      revision: 3,
      completeStage: true,
    });
    expect(done.stageCompletedNow).toBe(true);
    expect(done.progress.completedStageIds).toEqual(['stage-1']);
    expect(done.progress.currentTurnId).toBeNull();
    const back = applyCalibrateProgress(initial, {
      kind: 'calibrate_progress',
      thought: '',
      reason: '回退',
      stageId: 'stage-1',
      revision: 2,
      progressDelta: -99,
    });
    expect(back.progress.completedTurns).toBe(0);
    expect(renderAgentToolResults([])).toContain('尚未派工');
  });
});

// ─── Main loop ──────────────────────────────────────────────────────────────

describe('runContinuationAgentMainLoop', () => {
  it('runs read → spawn_subagent → write → finalize end to end', async (): Promise<void> => {
    const { ports, readMaterial, searchCorpus, stageWrite } = createFakePorts();
    const main = createQueueModel([
      '{"action":"read","reads":["$STORY"]}',
      '{"action":"spawn_subagent","delegations":[{"agentName":"web-researcher","prompt":"查原作设定","reads":[]}]}',
      '{"action":"write","sql":"INSERT INTO hooks (id) VALUES (\'h1\')"}',
      '{"action":"finalize","instruction":"承接营地夜谈，写同伴分工后的安静交谈","summary":"营地夜谈"}',
    ]);
    const sub = createQueueModel([
      '{"action":"search","query":"主角"}',
      '{"summary":"设定已查清","detail":"主角为流浪剑士","findings":["剑士身份"]}',
    ]);
    const events: AgentMainLoopEvent[] = [];
    const result = await runContinuationAgentMainLoop({
      modelCall: main.modelCall,
      subagentModelCall: sub.modelCall,
      ports,
      userPrompt: '续写一轮',
      onEvent: (e: AgentMainLoopEvent): void => { events.push(e); },
    });
    expect(result.status).toBe('finalized');
    if (result.status === 'finalized') {
      expect(result.instruction).toContain('营地夜谈');
      expect(result.summary).toBe('营地夜谈');
    }
    expect(result.iterations).toBe(3);
    expect(result.toolRounds).toBe(1);
    expect(result.delegationsUsed).toBe(1);
    expect(readMaterial).toHaveBeenCalledTimes(1);
    expect(searchCorpus).toHaveBeenCalledTimes(1);
    expect(stageWrite).toHaveBeenCalledTimes(1);
    const writeRequest = stageWrite.mock.calls[0]?.[0] as unknown as { sql: string; source: string };
    expect(writeRequest.sql).toContain('INSERT INTO hooks');
    expect(writeRequest.source).toBe('main_write');
    const types = events.map((e: AgentMainLoopEvent): string => e.type);
    expect(types).toContain('subagent_result');
    expect(types).toContain('write_result');
    expect(types).toContain('finalized');
    // Subagent outcome text was fed back into the main transcript.
    const lastMainCall = main.calls[main.calls.length - 1] ?? [];
    const joined = lastMainCall.map((m: AiChatMessage): string => m.content).join('\n');
    expect(joined).toContain('设定已查清');
    expect(joined).toContain('已暂存');
  });

  it('self-corrects malformed protocol output within the retry budget', async (): Promise<void> => {
    const { ports } = createFakePorts();
    const main = createQueueModel([
      '这根本不是 JSON，只是一段散文',
      '{"action":"finalize","instruction":"交付指令","summary":"完成"}',
    ]);
    const result = await runContinuationAgentMainLoop({ modelCall: main.modelCall, ports, userPrompt: '开始' });
    expect(result.status).toBe('finalized');
    expect(result.protocolRejections).toBe(1);
    expect(result.events.map((e: AgentMainLoopEvent): string => e.type)).toContain('protocol_correction');
    const secondCall = main.calls[1] ?? [];
    const lastContent = secondCall[secondCall.length - 1]?.content ?? '';
    expect(lastContent).toContain('没有被采纳');
  });

  it('keeps correcting correct_materials rejections with correction-only guidance', async (): Promise<void> => {
    const { ports } = createFakePorts();
    const main = createQueueModel([
      '{"action":"correct_materials","reason":"","sql":""}',
      '{"action":"finalize","instruction":"交付","summary":"s"}',
    ]);
    const result = await runContinuationAgentMainLoop({
      modelCall: main.modelCall,
      ports,
      userPrompt: '开始',
      latestUserMessageId: 7,
      moduleRevisions: { hooks: 2 },
    });
    expect(result.status).toBe('finalized');
    const secondCall = main.calls[1] ?? [];
    const lastContent = secondCall[secondCall.length - 1]?.content ?? '';
    expect(lastContent).toContain('correct_materials');
    expect(lastContent).toContain('最新真实用户消息 ID：7');
  });

  it('yields on open_round and resumes cleanly after the host reply', async (): Promise<void> => {
    const { ports } = createFakePorts();
    const summarizeHandoff = vi.fn(async (): Promise<string> => '交接摘要：已决定营地夜谈');
    const portsWithHandoff: AgentToolRuntimePorts = { ...ports, summarizeHandoff };
    const first = createQueueModel(['{"action":"open_round","focus":"承接篝火，写营地夜谈","summary":"夜谈"}']);
    const yielded = await runContinuationAgentMainLoop({
      modelCall: first.modelCall,
      ports: portsWithHandoff,
      userPrompt: '续写',
    });
    expect(yielded.status).toBe('open_round_yield');
    if (yielded.status !== 'open_round_yield') {
      throw new Error('expected open_round_yield');
    }
    expect(yielded.turnInstruction.focus).toContain('篝火');
    expect(yielded.turnInstruction.instruction).toContain('篝火');
    expect(yielded.resumeState.messages.length).toBeGreaterThanOrEqual(2);
    expect(yielded.handoffSummary).toContain('交接摘要');
    expect(summarizeHandoff).toHaveBeenCalledTimes(1);

    const second = createQueueModel(['{"action":"finalize","instruction":"下一轮指令","summary":"s"}']);
    const resumed = await runContinuationAgentMainLoop({
      modelCall: second.modelCall,
      ports: portsWithHandoff,
      resumeFrom: yielded.resumeState,
      hostReply: '宿主已生成的正文：篝火旁的对话……',
    });
    expect(resumed.status).toBe('finalized');
    const firstResumedCall = second.calls[0] ?? [];
    const joined = firstResumedCall.map((m: AiChatMessage): string => m.content).join('\n');
    expect(joined).toContain('宿主已生成的正文');
  });

  it('drives hostGenerate inline when injected instead of yielding', async (): Promise<void> => {
    const { ports } = createFakePorts();
    const main = createQueueModel([
      '{"action":"open_round","focus":"推进剧情","summary":"s"}',
      '{"action":"finalize","instruction":"交付","summary":"s"}',
    ]);
    const hostGenerate = vi.fn(async (): Promise<string> => '宿主正文已写入');
    const result = await runContinuationAgentMainLoop({
      modelCall: main.modelCall,
      ports,
      userPrompt: '开始',
      hostGenerate,
    });
    expect(result.status).toBe('finalized');
    expect(hostGenerate).toHaveBeenCalledTimes(1);
    expect(result.events.map((e: AgentMainLoopEvent): string => e.type)).toContain('host_reply');
  });

  it('calibrates progress, completes stages, and fires checkpoint scheduling', async (): Promise<void> => {
    const recordRunCache = vi.fn((): void => undefined);
    const { ports } = createFakePorts();
    const portsWithCache: AgentToolRuntimePorts = { ...ports, recordRunCache };
    const main = createQueueModel([
      '{"action":"calibrate_progress","reason":"正文已推进一轮","stageId":"stage-1","revision":2,"progressDelta":1}',
      '{"action":"calibrate_progress","reason":"阶段目标达成","stageId":"stage-1","revision":3,"completeStage":true}',
      '{"action":"finalize","instruction":"交付","summary":"s"}',
    ]);
    const result = await runContinuationAgentMainLoop({
      modelCall: main.modelCall,
      ports: portsWithCache,
      userPrompt: '开始',
      progress: { stageId: 'stage-1', revision: 1, completedTurns: 4, totalTurns: 10 },
      checkpointEveryTurns: 5,
    });
    expect(result.status).toBe('finalized');
    expect(result.progress.completedTurns).toBe(5);
    expect(result.progress.progressDeltaTotal).toBe(1);
    expect(result.progress.stageCompleted).toBe(true);
    expect(result.progress.completedStageIds).toEqual(['stage-1']);
    const types = result.events.map((e: AgentMainLoopEvent): string => e.type);
    expect(types).toContain('progress_calibrated');
    expect(types).toContain('stage_completed');
    expect(types).toContain('checkpoint_due');
    const kinds = recordRunCache.mock.calls.map((call: readonly unknown[]): string => String((call[0] as { kind: string }).kind));
    expect(kinds.some((k: string): boolean => k.includes('checkpoint'))).toBe(true);
    expect(kinds).toContain('progress_calibration');
  });

  it('cancels cleanly on AbortSignal (pre-aborted and mid-call)', async (): Promise<void> => {
    const { ports } = createFakePorts();
    const preAborted = new AbortController();
    preAborted.abort(new Error('stop'));
    const pre = createQueueModel(['{"action":"finalize","instruction":"x","summary":"s"}']);
    const preResult = await runContinuationAgentMainLoop({ modelCall: pre.modelCall, ports, userPrompt: 'p', signal: preAborted.signal });
    expect(preResult.status).toBe('aborted');
    expect(pre.calls).toHaveLength(0);

    const controller = new AbortController();
    const pending = runContinuationAgentMainLoop({
      modelCall: hangingModelCall(),
      ports,
      userPrompt: 'p',
      signal: controller.signal,
    });
    await new Promise<void>((resolve: () => void): void => { setTimeout(resolve, 15); });
    controller.abort(new Error('user stop'));
    const result = await pending;
    expect(result.status).toBe('aborted');
    if (result.status === 'aborted' || result.status === 'budget_exhausted') {
      expect(result.resumeState.messages.length).toBeGreaterThanOrEqual(1);
    }
    expect(result.events.map((e: AgentMainLoopEvent): string => e.type)).toContain('aborted');
  });

  it('enforces iteration budget, final-iteration spawn ban, and tool-batch budget', async (): Promise<void> => {
    const { ports } = createFakePorts();
    const writes = createQueueModel([
      '{"action":"write","sql":"INSERT INTO a VALUES (1)"}',
      '{"action":"write","sql":"INSERT INTO a VALUES (2)"}',
      '{"action":"write","sql":"INSERT INTO a VALUES (3)"}',
    ]);
    const exhausted = await runContinuationAgentMainLoop({
      modelCall: writes.modelCall,
      ports,
      userPrompt: 'p',
      budget: { maxIterations: 2 },
    });
    expect(exhausted.status).toBe('budget_exhausted');
    expect(exhausted.iterations).toBe(2);

    const spawner = createQueueModel([
      '{"action":"spawn_subagent","delegations":[{"agentName":"web-researcher","prompt":"查"}]}',
      '{"action":"finalize","instruction":"交付","summary":"s"}',
    ]);
    const finalIteration = await runContinuationAgentMainLoop({
      modelCall: spawner.modelCall,
      ports,
      userPrompt: 'p',
      budget: { maxIterations: 1 },
    });
    expect(finalIteration.status).toBe('finalized');
    expect(finalIteration.protocolRejections).toBe(1);
    const correction = (spawner.calls[1] ?? []).map((m: AiChatMessage): string => m.content).join('\n');
    expect(correction).toContain('spawn_subagent');

    const readerPorts = createFakePorts();
    const reader = createQueueModel([
      '{"action":"read","reads":["$A"]}',
      '{"action":"read","reads":["$B"]}',
      '{"action":"finalize","instruction":"交付","summary":"s"}',
    ]);
    const toolCapped = await runContinuationAgentMainLoop({
      modelCall: reader.modelCall,
      ports: readerPorts.ports,
      userPrompt: 'p',
      budget: { maxReads: 1 },
    });
    expect(toolCapped.status).toBe('finalized');
    expect(readerPorts.readMaterial).toHaveBeenCalledTimes(1);
  });

  it('surfaces subagent write-restriction rejections back to the main agent', async (): Promise<void> => {
    const { ports, stageWrite } = createFakePorts();
    const main = createQueueModel([
      '{"action":"spawn_subagent","delegations":[{"agentName":"hook-cognition-maintainer","prompt":"维护伏笔"}]}',
      '{"action":"finalize","instruction":"交付","summary":"s"}',
    ]);
    const sub = createQueueModel([
      '{"action":"write_sql","sql":"UPDATE hooks SET summary=\'x\'"}',
      '{"action":"write_sql","sql":"UPDATE hooks SET summary=\'x\'"}',
      '{"action":"write_sql","sql":"UPDATE hooks SET summary=\'x\'"}',
    ]);
    const result = await runContinuationAgentMainLoop({
      modelCall: main.modelCall,
      subagentModelCall: sub.modelCall,
      ports,
      userPrompt: 'p',
    });
    expect(result.status).toBe('finalized');
    expect(result.delegationsUsed).toBe(1);
    expect(stageWrite).not.toHaveBeenCalled();
    const detail = result.events
      .filter((e: AgentMainLoopEvent): boolean => e.type === 'subagent_result')
      .map((e: AgentMainLoopEvent): string => e.detail ?? '')
      .join('\n');
    expect(detail).toContain('forbidden_tool');
    const secondCall = (main.calls[1] ?? []).map((m: AiChatMessage): string => m.content).join('\n');
    expect(secondCall).toContain('hook-cognition-maintainer');
    expect(secondCall).toContain('失败');
  });

  it('handles block, constraints rejection retry, compaction, and prompt drift', async (): Promise<void> => {
    const { ports } = createFakePorts();
    const blocker = createQueueModel(['{"action":"block","reason":"关键事实缺失","unresolved":["主角去向不明"]}']);
    const blocked = await runContinuationAgentMainLoop({ modelCall: blocker.modelCall, ports, userPrompt: 'p' });
    expect(blocked.status).toBe('blocked');
    if (blocked.status === 'blocked') {
      expect(blocked.reason).toContain('缺失');
      expect(blocked.unresolved).toEqual(['主角去向不明']);
    }

    const rejectingPorts: AgentToolRuntimePorts = {
      ...createFakePorts().ports,
      stageWrite: vi.fn(async (): Promise<{ status: 'rejected'; message: string }> => ({ status: 'rejected', message: '约束不存在' })),
    };
    const finisher = createQueueModel([
      '{"action":"finalize","instruction":"交付一","summary":"s","constraints":{"add":["不存在的约束"]}}',
      '{"action":"finalize","instruction":"交付二","summary":"s"}',
    ]);
    const retried = await runContinuationAgentMainLoop({
      modelCall: finisher.modelCall,
      ports: rejectingPorts,
      userPrompt: 'p',
      budget: { maxIterations: 3 },
    });
    expect(retried.status).toBe('finalized');
    if (retried.status === 'finalized') {
      expect(retried.instruction).toBe('交付二');
    }

    const compactHistory = vi.fn(async (): Promise<{ compacted: boolean; summary: string; droppedCount: number }> =>
      ({ compacted: true, summary: '早期历史摘要', droppedCount: 2 }));
    const checkPromptDrift = vi.fn(async (): Promise<{ drifted: boolean; detail: string }> => ({ drifted: true, detail: '系统提示被改' }));
    const compactPorts: AgentToolRuntimePorts = {
      ...createFakePorts().ports,
      compactHistory,
      checkPromptDrift,
    };
    const reader = createQueueModel([
      '{"action":"read","reads":["$A"]}',
      '{"action":"finalize","instruction":"交付","summary":"s"}',
    ]);
    const compactedRun = await runContinuationAgentMainLoop({
      modelCall: reader.modelCall,
      ports: compactPorts,
      userPrompt: 'p',
      compactThresholdMessages: 3,
    });
    expect(compactedRun.status).toBe('finalized');
    expect(checkPromptDrift).toHaveBeenCalledTimes(1);
    expect(compactHistory).toHaveBeenCalledTimes(1);
    const types = compactedRun.events.map((e: AgentMainLoopEvent): string => e.type);
    expect(types).toContain('prompt_drift');
    expect(types).toContain('history_compacted');
    const secondCallText = (reader.calls[1] ?? []).map((m: AiChatMessage): string => m.content).join('\n');
    expect(secondCallText).toContain('历史摘要');
    expect(secondCallText).toContain('提示词漂移');
  });

  it('returns protocol_exhausted after repeated malformed outputs', async (): Promise<void> => {
    const { ports } = createFakePorts();
    const bad = createQueueModel(['散文一', '散文二', '散文三']);
    const result = await runContinuationAgentMainLoop({
      modelCall: bad.modelCall,
      ports,
      userPrompt: 'p',
      maxProtocolRetries: 1,
    });
    expect(result.status).toBe('protocol_exhausted');
    expect(result.protocolRejections).toBeGreaterThan(1);
  });
});
