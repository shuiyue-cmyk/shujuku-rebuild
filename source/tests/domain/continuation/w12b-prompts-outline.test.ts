import { describe, expect, it, vi } from 'vitest';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '../../../src/domain/contracts';
import {
  DEFAULT_AGENT_ROLE_PROMPTS_V39,
  DEFAULT_CONTINUATION_OUTLINE_PROMPT_SEGMENTS,
  USER_PREFILL_CONTENT_V39,
  buildV39DefaultContinuationOutlinePrompt,
  getDefaultAgentRolePromptSegmentsV39,
  renderContinuationPromptSegments,
  renderContinuationPromptSegmentsAsync,
  validatePromptSegments,
  type ContinuationPromptSegmentV39,
} from '../../../src/domain/continuation/default-prompts-v39';
import {
  OutlineValidationError,
  parseOutlineFromAiResponse,
  planContinuationStageOutline,
  resolveContinuationTurnRange,
  validateStageOutline,
  type RichStageOutline,
} from '../../../src/domain/continuation/outline-planner';
import {
  ContinuationMaterialStore,
  applyContinuationContextRulesToTextList,
  applyContinuationContextRulesToTexts,
} from '../../../src/domain/continuation/material-store';

function createMockAiGateway(
  handler: (req: AiCompletionRequest, callIndex: number) => Promise<AiCompletionResult> | AiCompletionResult,
): { gateway: IAiGateway; requests: AiCompletionRequest[] } {
  const requests: AiCompletionRequest[] = [];
  const gateway: IAiGateway = {
    complete: vi.fn(async (req: AiCompletionRequest) => {
      requests.push(req);
      return handler(req, requests.length - 1);
    }),
    testConnection: vi.fn(async () => ({ ok: true, latencyMs: 1, model: 'mock' })),
    fetchOpencodeGoUsage: vi.fn(async () => null),
    getCallLogs: vi.fn(() => []),
    clearCallLogs: vi.fn(),
    dispose: vi.fn(),
  };
  return { gateway, requests };
}

function makeCompletion(content: string): AiCompletionResult {
  return { content, model: 'mock-model', protocol: 'openai', durationMs: 10, logId: 'log-1' };
}

interface XmlTurnSpec {
  readonly goal: string;
  readonly pacing?: string;
  readonly function?: string;
  readonly mainline?: string;
  readonly time?: string;
}

function xmlOutline(turns: readonly XmlTurnSpec[], tempo = 'mixed'): string {
  const turnLines: string[] = turns.map((turn: XmlTurnSpec): string => {
    const attrs: string[] = [];
    if (turn.pacing !== undefined) attrs.push(`pacing="${turn.pacing}"`);
    if (turn.function !== undefined) attrs.push(`function="${turn.function}"`);
    if (turn.mainline !== undefined) attrs.push(`mainline="${turn.mainline}"`);
    if (turn.time !== undefined) attrs.push(`time="${turn.time}"`);
    const attrText: string = attrs.length > 0 ? ` ${attrs.join(' ')}` : '';
    return `<turn${attrText}>${turn.goal}</turn>`;
  });
  return [
    '<stage_title>测试阶段</stage_title>',
    '<stage_goal>完成本阶段目标</stage_goal>',
    `<stage_tempo>${tempo}</stage_tempo>`,
    '<stage_role>development</stage_role>',
    '<node>',
    '<node_title>节点一</node_title>',
    '<node_goal>节点目标</node_goal>',
    ...turnLines,
    '</node>',
  ].join('\n');
}

function completeTurn(goal: string, pacing: string, fn: string): XmlTurnSpec {
  return { goal, pacing, function: fn, mainline: pacing === 'pressure' || pacing === 'turn' ? 'step' : 'hold', time: 'continuous' };
}

describe('W12-B P0-03 V39 default prompts', () => {
  it('ports the full multi-role outline segments (not one-sentence stubs)', () => {
    const segments: readonly ContinuationPromptSegmentV39[] = DEFAULT_CONTINUATION_OUTLINE_PROMPT_SEGMENTS;
    expect(segments.length).toBeGreaterThan(10);
    expect(segments[0]?.role).toBe('system');
    expect(segments[0]?.content).toContain('你是专业的小说阶段规划助手');
    const roles: string[] = segments.map((s: ContinuationPromptSegmentV39): string => s.role);
    expect(roles).toContain('assistant');
    expect(roles).toContain('user');
    const joined: string = segments.map((s: ContinuationPromptSegmentV39): string => s.content).join('\n');
    expect(joined.length).toBeGreaterThan(2000);
    expect(joined).toContain('<stage_tempo>');
    expect(joined).toContain('<stage_role>');
    expect(joined).toContain('【节奏：先定阶段形态，再排每轮松紧】');
    expect(joined).toContain('$STORY_TAIL');
    expect(joined).toContain('$STORY_OVERVIEW');
    expect(joined).toContain('$HOOKS_LEDGER');
    expect(joined).toContain('$TURN_RANGE');
    expect(joined).toContain('$PACING_CONTEXT');
    expect(joined).toContain('$REMAINING_TURNS');
    const last: ContinuationPromptSegmentV39 | undefined = segments[segments.length - 1];
    expect(last?.role).toBe('user');
    expect(last?.content).toBe(USER_PREFILL_CONTENT_V39);
    expect(buildV39DefaultContinuationOutlinePrompt()).not.toBe(segments);
    expect(buildV39DefaultContinuationOutlinePrompt()[0]?.content).toBe(segments[0]?.content);
  });

  it('ports every agent role with friendly aliases', () => {
    const keys: readonly string[] = ['main', 'maintainer', 'storyArc', 'planner', 'composer', 'reviewer', 'webResearcher'];
    for (const key of keys) {
      const segments: readonly ContinuationPromptSegmentV39[] = DEFAULT_AGENT_ROLE_PROMPTS_V39[key as keyof typeof DEFAULT_AGENT_ROLE_PROMPTS_V39];
      expect(segments.length).toBeGreaterThanOrEqual(3);
      const joined: string = segments.map((s: ContinuationPromptSegmentV39): string => s.content).join('\n');
      expect(joined.length).toBeGreaterThan(500);
      expect(segments[segments.length - 1]?.content).toBe(USER_PREFILL_CONTENT_V39);
    }
    expect(DEFAULT_AGENT_ROLE_PROMPTS_V39.storyArc).toBe(DEFAULT_AGENT_ROLE_PROMPTS_V39.arcArchitect);
    expect(DEFAULT_AGENT_ROLE_PROMPTS_V39.planner).toBe(DEFAULT_AGENT_ROLE_PROMPTS_V39.mainlinePlanner);
    expect(DEFAULT_AGENT_ROLE_PROMPTS_V39.composer).toBe(DEFAULT_AGENT_ROLE_PROMPTS_V39.instructionComposer);
    expect(DEFAULT_AGENT_ROLE_PROMPTS_V39.reviewer).toBe(DEFAULT_AGENT_ROLE_PROMPTS_V39.finalReviewer);
    const mainText: string = DEFAULT_AGENT_ROLE_PROMPTS_V39.main.map((s: ContinuationPromptSegmentV39): string => s.content).join('\n');
    expect(mainText).toContain('你是小说续写任务的主控 Agent');
    expect(mainText).toContain('open_round');
    const maintainerText: string = DEFAULT_AGENT_ROLE_PROMPTS_V39.maintainer.map((s: ContinuationPromptSegmentV39): string => s.content).join('\n');
    expect(maintainerText).toContain('伏笔');
    const arcText: string = DEFAULT_AGENT_ROLE_PROMPTS_V39.storyArc.map((s: ContinuationPromptSegmentV39): string => s.content).join('\n');
    expect(arcText).toContain('总纲');
    expect(getDefaultAgentRolePromptSegmentsV39('webResearcher').length).toBeGreaterThan(3);
    expect(getDefaultAgentRolePromptSegmentsV39('nope')).toEqual([]);
  });
});

describe('W12-B prompt segment rendering & validation', () => {
  it('renders multi-role segments preserving order, prefill, longest placeholders and aliases', () => {
    const segments: ContinuationPromptSegmentV39[] = [
      { role: 'system', content: '系统：弧=$STORY_ARC_STATE 短=$STORY_ARC' },
      { role: 'user', content: '尾巴=$STORY_TAIL 字数=$WORD_BUDGET 资料=$MATERIALS 缺口=$HOOKS_LEDGER' },
      { role: 'assistant', content: '收到' },
      { role: 'user', content: '被禁用的段', enabled: false },
      { role: 'user', content: USER_PREFILL_CONTENT_V39 },
    ];
    const rendered = renderContinuationPromptSegments(segments, {
      $STORY_ARC_STATE: '状态全文',
      $STORY_ARC: '总纲',
      $STORY_TAIL: '最近正文',
      $STAGE_WORD_BUDGET: '约九千字',
      $AGENT_READ_MATERIALS: '资料正文',
    });
    expect(rendered.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(rendered[0]?.content).toBe('系统：弧=状态全文 短=总纲');
    expect(rendered[1]?.content).toBe('尾巴=最近正文 字数=约九千字 资料=资料正文 缺口=');
    expect(rendered[3]?.content).toBe(USER_PREFILL_CONTENT_V39);
    expect(rendered.messages).toBe(rendered);
    expect(rendered.usedPlaceholders).toContain('$STORY_ARC_STATE');
    expect(rendered.usedPlaceholders).toContain('$STORY_TAIL');
  });

  it('supports async resolvers like the upstream renderer', async () => {
    const rendered = await renderContinuationPromptSegmentsAsync(
      [{ role: 'user', content: '尾巴：$STORY_TAIL' }],
      { $STORY_TAIL: async (): Promise<string> => '异步尾巴' },
    );
    expect(rendered[0]?.content).toBe('尾巴：异步尾巴');
  });

  it('strictly rejects empty/garbage segments (CT-12)', () => {
    expect(() => validatePromptSegments([])).toThrow(/提示词不能为空/);
    expect(() => validatePromptSegments('nope')).toThrow(/提示词必须是数组/);
    expect(() => validatePromptSegments([null])).toThrow(/提示词段必须是对象/);
    expect(() => validatePromptSegments([{ role: 'bogus', content: 'x' }])).toThrow(/角色或内容非法/);
    expect(() => validatePromptSegments([{ role: 'system', content: '   ' }])).toThrow(/内容不能为空/);
    expect(() => validatePromptSegments([{ role: 'system', content: 'x', extra: 1 }])).toThrow(/未知字段/);
    expect(() => validatePromptSegments([{ role: 'system', content: 'x', enabled: 'yes' }])).toThrow(/enabled 非法/);
    const ok: ContinuationPromptSegmentV39[] = validatePromptSegments([{ role: 'user', content: 'hello' }]);
    expect(ok).toEqual([{ role: 'user', content: 'hello' }]);
    expect(() => renderContinuationPromptSegments([{ role: 'system', content: 'x', enabled: false }], {})).toThrow(/至少需要一个启用段/);
  });
});

describe('W12-B CT-14 stage size & V39 pacing validation', () => {
  it('resolves stage-size ranges and rejects bad custom bounds', () => {
    expect(resolveContinuationTurnRange('short')).toEqual({ min: 3, max: 5 });
    expect(resolveContinuationTurnRange('standard')).toEqual({ min: 6, max: 10 });
    expect(resolveContinuationTurnRange('long')).toEqual({ min: 11, max: 20 });
    expect(resolveContinuationTurnRange('custom', 4, 8)).toEqual({ min: 4, max: 8 });
    expect(resolveContinuationTurnRange(undefined)).toEqual({ min: 6, max: 10 });
    expect(() => resolveContinuationTurnRange('custom', 9, 4)).toThrow(/自定义轮数范围/);
    expect(() => resolveContinuationTurnRange('custom', 0, 4)).toThrow(/自定义轮数范围/);
    expect(() => resolveContinuationTurnRange('huge')).toThrow(/short、standard、long 或 custom/);
  });

  it('enforces targetTurns range as a real validation error', () => {
    const outline = {
      stageIndex: 0, title: 'T', goal: 'G',
      beats: ['a', 'b', 'c', 'd', 'e', 'f'], targetTurns: 6, status: 'awaiting_review' as const,
    };
    const tooBig = validateStageOutline(outline, { stageSize: 'short' });
    expect(tooBig.valid).toBe(false);
    expect(tooBig.errors.some((e: string): boolean => e.includes('超出阶段规模范围') && e.includes('3 到 5'))).toBe(true);
    const custom = validateStageOutline({ ...outline, beats: ['a', 'b'], targetTurns: 2 }, { stageSize: 'custom', customTurnMin: 4, customTurnMax: 8 });
    expect(custom.valid).toBe(false);
    expect(custom.errors.some((e: string): boolean => e.includes('4 到 8'))).toBe(true);
    const okCustom = validateStageOutline({ ...outline, beats: ['a', 'b', 'c', 'd'], targetTurns: 4 }, { stageSize: 'custom', customTurnMin: 4, customTurnMax: 8 });
    expect(okCustom.valid).toBe(true);
    // No size supplied: legacy leniency preserved.
    expect(validateStageOutline(outline).valid).toBe(true);
  });

  it('enforces consecutive-surge, downtime floor and pressure cap in V39 mode', () => {
    const surgeParsed: RichStageOutline | null = parseOutlineFromAiResponse(
      xmlOutline([completeTurn('甲', 'pressure', 'conflict'), completeTurn('乙', 'setup', 'daily_bond')], 'surge'), 0,
    );
    expect(surgeParsed).not.toBeNull();
    const surgeResult = validateStageOutline(surgeParsed!, {
      v39Mode: true,
      pacingContext: { previousTempo: 'surge', leadingPressureStreak: 0 },
    });
    expect(surgeResult.valid).toBe(false);
    expect(surgeResult.errors.some((e: string): boolean => e.includes('不能连续两个高压型阶段'))).toBe(true);

    const aftermathParsed: RichStageOutline | null = parseOutlineFromAiResponse(
      xmlOutline([completeTurn('甲', 'pressure', 'conflict'), completeTurn('乙', 'pressure', 'conflict')], 'aftermath'), 0,
    );
    const floorResult = validateStageOutline(aftermathParsed!, { v39Mode: true });
    expect(floorResult.errors.some((e: string): boolean => e.includes('低压轮不足'))).toBe(true);

    const streakParsed: RichStageOutline | null = parseOutlineFromAiResponse(
      xmlOutline([
        completeTurn('一', 'pressure', 'conflict'), completeTurn('二', 'pressure', 'conflict'),
        completeTurn('三', 'pressure', 'conflict'), completeTurn('四', 'pressure', 'conflict'),
        completeTurn('五', 'setup', 'daily_bond'),
      ]), 0,
    );
    const streakResult = validateStageOutline(streakParsed!, { v39Mode: true, maxConsecutivePressureTurns: 3 });
    expect(streakResult.errors.some((e: string): boolean => e.includes('连续高压轮超限'))).toBe(true);
  });
});

describe('W12-B CT-13 planner retries & repair rounds', () => {
  it('retries transient gateway failures within maxRetries', async () => {
    let calls = 0;
    const gateway: IAiGateway = {
      complete: vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new Error('502 bad gateway');
        return makeCompletion(JSON.stringify({ title: 'T', goal: 'G', beats: ['a', 'b'], targetTurns: 2 }));
      }),
      testConnection: vi.fn(async () => ({ ok: true, latencyMs: 1, model: 'mock' })),
      fetchOpencodeGoUsage: vi.fn(async () => null),
      getCallLogs: vi.fn(() => []),
      clearCallLogs: vi.fn(),
      dispose: vi.fn(),
    };
    const outline: RichStageOutline = await planContinuationStageOutline({
      sessionId: 'retry-1', stageIndex: 0, prompt: '规划', aiGateway: gateway, maxRetries: 2,
    });
    expect(outline.title).toBe('T');
    expect(calls).toBe(2);
  });

  it('feeds structured validation diagnostics back and regenerates', async () => {
    const bad: string = xmlOutline([
      completeTurn('一', 'pressure', 'conflict'), completeTurn('二', 'pressure', 'conflict'),
      completeTurn('三', 'pressure', 'conflict'), completeTurn('四', 'pressure', 'conflict'),
      completeTurn('五', 'setup', 'daily_bond'), completeTurn('六', 'cooldown', 'recovery'),
      completeTurn('七', 'pressure', 'conflict'), completeTurn('八', 'setup', 'daily_bond'),
    ]);
    const good: string = xmlOutline([
      completeTurn('一', 'setup', 'daily_bond'), completeTurn('二', 'pressure', 'conflict'),
      completeTurn('三', 'setup', 'daily_bond'), completeTurn('四', 'pressure', 'conflict'),
      completeTurn('五', 'cooldown', 'recovery'), completeTurn('六', 'pressure', 'conflict'),
      completeTurn('七', 'setup', 'daily_bond'), completeTurn('八', 'cooldown', 'recovery'),
    ]);
    const { gateway, requests } = createMockAiGateway((_req: AiCompletionRequest, index: number): AiCompletionResult =>
      makeCompletion(index === 0 ? bad : good));
    const outline: RichStageOutline = await planContinuationStageOutline({
      sessionId: 'retry-2', stageIndex: 0, prompt: '规划', aiGateway: gateway,
      maxRetries: 1, maxConsecutivePressureTurns: 3,
    });
    expect(outline.beats.length).toBe(8);
    expect(requests.length).toBe(2);
    const secondText: string = requests[1]?.messages.map((m) => m.content).join('\n') ?? '';
    expect(secondText).toContain('连续高压轮超限');
    expect(secondText).toContain('修正要点');
  });

  it('self-heals targetTurns range violations via retry feedback', async () => {
    const twoTurns: string = xmlOutline([completeTurn('甲', 'setup', 'daily_bond'), completeTurn('乙', 'pressure', 'conflict')]);
    const threeTurns: string = xmlOutline([
      completeTurn('甲', 'setup', 'daily_bond'), completeTurn('乙', 'pressure', 'conflict'), completeTurn('丙', 'cooldown', 'recovery'),
    ]);
    const { gateway, requests } = createMockAiGateway((_req: AiCompletionRequest, index: number): AiCompletionResult =>
      makeCompletion(index === 0 ? twoTurns : threeTurns));
    const outline: RichStageOutline = await planContinuationStageOutline({
      sessionId: 'retry-3', stageIndex: 0, prompt: '规划', aiGateway: gateway,
      maxRetries: 1, stageSize: 'short',
    });
    expect(outline.targetTurns).toBe(3);
    expect(requests.length).toBe(2);
    const secondText: string = requests[1]?.messages.map((m) => m.content).join('\n') ?? '';
    expect(secondText).toContain('超出阶段规模范围');
  });

  it('applies incremental <fix> repairs for missing function markers', async () => {
    const missingFunction: string = xmlOutline([
      { goal: '清晨日常', pacing: 'setup', mainline: 'hold', time: 'same_day' },
      completeTurn('冲突推进', 'pressure', 'conflict'),
    ]);
    const { gateway, requests } = createMockAiGateway((_req: AiCompletionRequest, index: number): AiCompletionResult =>
      makeCompletion(index === 0 ? missingFunction : '<fix node="1" turn="1" function="daily_bond"/>'));
    const outline: RichStageOutline = await planContinuationStageOutline({
      sessionId: 'repair-1', stageIndex: 0, prompt: '规划', aiGateway: gateway, maxRetries: 0,
    });
    expect(requests.length).toBe(2);
    expect(outline.turns?.[0]?.function).toBe('daily_bond');
    const secondText: string = requests[1]?.messages.map((m) => m.content).join('\n') ?? '';
    expect(secondText).toContain('<fix node="1" turn="1"');
  });

  it('repairs missing pacing under strict V39, and throws after 2 repair rounds when unrepaired', async () => {
    const missingPacing: string = xmlOutline([
      { goal: '清晨日常', function: 'daily_bond', mainline: 'hold', time: 'same_day' },
      completeTurn('冲突推进', 'pressure', 'conflict'),
    ]);
    const fixed: ReturnType<typeof createMockAiGateway> = createMockAiGateway((_req: AiCompletionRequest, index: number): AiCompletionResult =>
      makeCompletion(index === 0 ? missingPacing : '<fix node="1" turn="1" pacing="setup"/>'));
    const outline: RichStageOutline = await planContinuationStageOutline({
      sessionId: 'repair-2', stageIndex: 0, prompt: '规划', aiGateway: fixed.gateway,
      maxRetries: 0, strictPacing: true,
    });
    expect(outline.turns?.[0]?.pacing).toBe('setup');
    expect(fixed.requests.length).toBe(2);

    const stubborn: ReturnType<typeof createMockAiGateway> = createMockAiGateway((): AiCompletionResult => makeCompletion(missingPacing));
    let caught: unknown;
    try {
      await planContinuationStageOutline({
        sessionId: 'repair-3', stageIndex: 0, prompt: '规划', aiGateway: stubborn.gateway,
        maxRetries: 0, strictPacing: true,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OutlineValidationError);
    // 1 generation + 2 repair rounds, then throw (no immediate attempt-1 throw).
    expect(stubborn.requests.length).toBe(3);
  });
});

describe('W12-B CT-15 full outline planning context', () => {
  it('renders the full context into the legacy user section', async () => {
    const { gateway, requests } = createMockAiGateway((): AiCompletionResult =>
      makeCompletion(JSON.stringify({ title: 'T', goal: 'G', beats: ['a'], targetTurns: 1 })));
    await planContinuationStageOutline({
      sessionId: 'ctx-1', stageIndex: 1, prompt: '规划请求正文', materialsText: '资料MAT',
      aiGateway: gateway,
      storyArc: '总纲内容ARCXYZ',
      worldbookContext: '世界书WBXYZ',
      storyTail: '最近正文TAILXYZ',
      chronicleSummary: '纪要概览OVERVIEWXYZ',
      hooksLedger: '伏笔账本HOOKXYZ',
      infoGap: '信息差GAPXYZ',
      chronology: '年代学CHRONOXYZ',
      constraints: '长期约束CONSXyz',
      previousStages: '已完成阶段PREVXYZ',
      completedPrefixTurns: '已完成PREFIXXYZ',
      replanInstruction: '重规划REPLANXYZ',
      remainingTurns: 4,
      wordBudget: '字数预算WORDXYZ',
      pacingState: '节奏状态PACINGXYZ',
    });
    const userText: string = requests[0]?.messages.map((m) => m.content).join('\n') ?? '';
    for (const marker of [
      '资料MAT', '总纲内容ARCXYZ', '世界书WBXYZ', '最近正文TAILXYZ', '纪要概览OVERVIEWXYZ',
      '伏笔账本HOOKXYZ', '信息差GAPXYZ', '年代学CHRONOXYZ', '长期约束CONSXyz',
      '已完成阶段PREVXYZ', '已完成PREFIXXYZ', '重规划REPLANXYZ', '字数预算WORDXYZ', '节奏状态PACINGXYZ',
    ]) {
      expect(userText).toContain(marker);
    }
    expect(userText).toContain('规划请求正文');
  });

  it('renders multi-role promptSegments with context placeholders and keeps prefill last', async () => {
    const { gateway, requests } = createMockAiGateway((): AiCompletionResult =>
      makeCompletion(JSON.stringify({ title: 'T', goal: 'G', beats: ['a', 'b', 'c', 'd', 'e', 'f'], targetTurns: 6 })));
    await planContinuationStageOutline({
      sessionId: 'ctx-2', stageIndex: 0, prompt: '规划请求', aiGateway: gateway,
      promptSegments: [
        { role: 'system', content: '系统提示' },
        { role: 'user', content: '尾巴=$STORY_TAIL 总纲=$STORY_ARC 轮数=$TURN_RANGE 节奏=$PACING_CONTEXT 剩余=$REMAINING_TURNS' },
        { role: 'assistant', content: '收到' },
        { role: 'user', content: USER_PREFILL_CONTENT_V39 },
      ],
      storyTail: 'TAILMARK',
      storyArc: 'ARCMARK',
      remainingTurns: 7,
      stageSize: 'standard',
      pacingContext: { previousTempo: 'surge', leadingPressureStreak: 2 },
    });
    const messages = requests[0]?.messages ?? [];
    expect(messages[0]).toEqual({ role: 'system', content: '系统提示' });
    expect(messages[1]?.content).toContain('尾巴=TAILMARK');
    expect(messages[1]?.content).toContain('总纲=ARCMARK');
    expect(messages[1]?.content).toContain('必须在 6 到 10 之间');
    expect(messages[1]?.content).toContain('剩余=7');
    expect(messages[1]?.content).toContain('不能再选 surge');
    expect(messages[2]?.role).toBe('assistant');
    const last = messages[messages.length - 1];
    expect(last?.role).toBe('user');
    expect(last?.content).toBe(USER_PREFILL_CONTENT_V39);
  });
});

describe('W12-B CT-30 material-store context-rules helper', () => {
  it('applies extract/exclude rules to story prose, worldbook scan and material text', () => {
    const carrier = {
      storyText: '序<keep>留下</keep>中<drop>秘密</drop>尾',
      worldbookScanText: '卷<keep>设定</keep>轴<drop>废弃</drop>尾',
      materialText: '材<keep>有用</keep>料<drop>多余</drop>',
      count: 3,
    };
    const result = applyContinuationContextRulesToTexts(
      carrier,
      [{ start: '<keep>', end: '</keep>' }],
      [{ start: '<drop>', end: '</drop>' }],
    );
    expect(result.storyText).toBe('留下');
    expect(result.worldbookScanText).toBe('设定');
    expect(result.materialText).toBe('有用');
    expect(result.count).toBe(3);
    // Input untouched.
    expect(carrier.storyText).toContain('<keep>');
    expect(result).not.toBe(carrier);
  });

  it('accepts the settings-shaped options object and works via the store + list helper', () => {
    const carrier = { storyProse: '甲<drop>删</drop>乙', worldbookText: '丙<drop>删</drop>丁' };
    const byOptions = applyContinuationContextRulesToTexts(carrier, {
      contextExtractRules: [],
      contextExcludeRules: [{ start: '<drop>', end: '</drop>' }],
    });
    expect(byOptions).toEqual({ storyProse: '甲乙', worldbookText: '丙丁' });

    const store = new ContinuationMaterialStore();
    const byStore = store.applyContextRulesToTexts(carrier, [], [{ start: '<drop>', end: '</drop>' }]);
    expect(byStore.storyProse).toBe('甲乙');
    // Empty rules: identity.
    expect(store.applyContextRulesToTexts(carrier, [], [])).toBe(carrier);

    const list: string[] = applyContinuationContextRulesToTextList(
      ['一<drop>删</drop>二', '三'], [], [{ start: '<drop>', end: '</drop>' }],
    );
    expect(list).toEqual(['一二', '三']);
  });
});
