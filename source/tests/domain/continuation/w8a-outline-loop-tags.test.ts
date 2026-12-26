import { describe, expect, it, vi } from 'vitest';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '../../../src/domain/contracts';
import {
  ContinuationHostGenerationBridge,
  DEFAULT_MAX_CONSECUTIVE_PRESSURE_TURNS,
  DEFAULT_OUTLINE_SYSTEM_PROMPT,
  OutlineValidationError,
  STAGE_TEMPO_DOWNTIME_FLOOR,
  V39_DEFAULT_OUTLINE_SYSTEM_PROMPT,
  countTrailingPressureTurns,
  describeStageTempo,
  isOutlineEnumValue,
  listOutlineTurns,
  normalizeOutlineEnum,
  parseLoopTags,
  parseOutlineFromAiResponse,
  parseOutlineFromXmlTags,
  parseOutlineTags,
  planContinuationStageOutline,
  renderOutlinePacingContext,
  renderOutlineRepairRequest,
  renderOutlineRetryRequest,
  validateContinuationLoopTags,
  validateLoopTags,
  validateStageOutline,
  validateStageOutlinePacing,
  waitForPendingTurnOutcome,
  type ContinuationBridgePendingTurn,
  type OutlineTurnBeat,
  type RichStageOutline,
  type StageTempo,
} from '../../../src/domain/continuation';
import type { StageOutline } from '../../../src/domain/m5-contracts';

function createMockAiGateway(
  handler: (req: AiCompletionRequest) => Promise<AiCompletionResult> | AiCompletionResult,
): IAiGateway {
  return {
    complete: vi.fn(async (req: AiCompletionRequest) => handler(req)),
    testConnection: vi.fn(async () => ({ ok: true, latencyMs: 1, model: 'mock' })),
    fetchOpencodeGoUsage: vi.fn(async () => null),
    getCallLogs: vi.fn(() => []),
    clearCallLogs: vi.fn(),
    dispose: vi.fn(),
  };
}

function makeCompletion(content: string): AiCompletionResult {
  return { content, model: 'mock-model', protocol: 'openai', durationMs: 10, logId: 'log-1' };
}

function turn(goal: string, overrides: Partial<OutlineTurnBeat> = {}): OutlineTurnBeat {
  return { goal, ...overrides };
}

function pacedTurns(pacings: readonly string[]): OutlineTurnBeat[] {
  return pacings.map((pacing: string, index: number): OutlineTurnBeat =>
    turn(`第${index + 1}轮目标`, { pacing: pacing as OutlineTurnBeat['pacing'] }),
  );
}

function richOutline(turns: readonly OutlineTurnBeat[], tempo?: StageTempo): RichStageOutline {
  return {
    stageIndex: 0,
    title: '阶段标题',
    goal: '阶段目标',
    beats: turns.map((beat: OutlineTurnBeat): string => beat.goal),
    targetTurns: Math.max(1, turns.length),
    status: 'awaiting_review',
    ...(tempo !== undefined ? { tempo } : {}),
    turns: turns.slice(),
  };
}

function xmlWithPacings(tempo: string, pacings: readonly string[]): string {
  const turnTags: string = pacings
    .map((pacing: string, index: number): string => `  <turn pacing="${pacing}">第${index + 1}轮剧情</turn>`)
    .join('\n');
  return [
    '<stage_title>节奏测试阶段</stage_title>',
    '<stage_goal>验证节奏规则</stage_goal>',
    `<stage_tempo>${tempo}</stage_tempo>`,
    '<node>',
    '  <node_title>节点一</node_title>',
    '  <node_goal>节点目标</node_goal>',
    turnTags,
    '</node>',
  ].join('\n');
}

describe('W8A-4 V39 default outline prompt', () => {
  it('restores the QA-style V39 prompt with the full tag protocol', () => {
    const prompt: string = DEFAULT_OUTLINE_SYSTEM_PROMPT;
    expect(prompt).toContain('你是专业的小说阶段规划助手，你生活在一个虚拟的世界');
    expect(prompt).toContain('你的具体动作与最终交付采用什么格式？请说明字段、示例和提交约束。');
    expect(prompt).toContain('<stage_title>阶段标题</stage_title>');
    expect(prompt).toContain('<stage_goal>阶段整体目标</stage_goal>');
    expect(prompt).toContain('<stage_tempo>本阶段节奏形态，取值只能是 buildup / mixed / surge / aftermath 之一');
    expect(prompt).toContain('<stage_role>阶段结构职责，取值只能是 setup / development / escalation / turn / payoff / aftermath 之一');
    expect(prompt).toContain('<stage_time_span>可选');
    expect(prompt).toContain(
      '<turn pacing="setup" function="daily_bond" mainline="hold" time="days" anchor="入城后的第七天">',
    );
    expect(prompt).toContain('mainline 只能是 hold / micro / step / milestone');
    expect(prompt).toContain('time 为 weeks / months / years 时还必须提供非空 anchor');
    expect(prompt).toContain('不要输出 JSON，不要输出 id、编号或轮数统计字段');
  });

  it('carries the 4D pacing contract: floors, surge ban, consecutive-pressure cap', () => {
    const prompt: string = DEFAULT_OUTLINE_SYSTEM_PROMPT;
    expect(prompt).toContain('你怎样确定阶段形态和各轮节奏？');
    expect(prompt).toContain('【节奏：先定阶段形态，再排每轮松紧】');
    expect(prompt).toContain('- buildup 铺垫型：低压为主');
    expect(prompt).toContain('本阶段低压轮至少占一半');
    expect(prompt).toContain('本阶段低压轮至少占四分之一');
    expect(prompt).toContain('本阶段低压轮至少占六成');
    expect(prompt).toContain('上一阶段是 surge 时，本阶段不能再选 surge，只能选 aftermath 或 mixed');
    expect(prompt).toContain('连续高压轮（pressure + turn）不得超过给定的上限，该计数跨阶段累计');
    expect(prompt).toContain('surge 阶段豁免这一条');
    expect(prompt).toContain('不要均匀分散');
    expect(prompt).toContain('低压轮承担什么功能，故事时间怎样合理流逝？');
    expect(prompt).toContain('你怎样落实这些规划约束？');
    expect(prompt).toContain('请确保 <stage_title>、<stage_goal> 非空，且至少包含 1 个 <turn> 节拍。');
  });

  it('exposes the V39 alias constant and downtime floor table', () => {
    expect(V39_DEFAULT_OUTLINE_SYSTEM_PROMPT).toBe(DEFAULT_OUTLINE_SYSTEM_PROMPT);
    expect(STAGE_TEMPO_DOWNTIME_FLOOR).toEqual({ buildup: 0.5, mixed: 0.25, surge: 0, aftermath: 0.6 });
    expect(DEFAULT_MAX_CONSECUTIVE_PRESSURE_TURNS).toBe(8);
    expect(describeStageTempo('surge')).toBe('surge（高压型）');
    expect(describeStageTempo('aftermath')).toBe('aftermath（余波型）');
  });
});

describe('W8A-4 enum normalization', () => {
  it('normalizes case, separators and known aliases', () => {
    expect(normalizeOutlineEnum('pacing', ' Set-Up ')).toBe('setup');
    expect(normalizeOutlineEnum('function', 'DAILY BOND')).toBe('daily_bond');
    expect(normalizeOutlineEnum('pacing', '日常')).toBe('setup');
    expect(normalizeOutlineEnum('pacing', '余波消化轮')).toBe('cooldown');
    expect(normalizeOutlineEnum('function', '关系日常')).toBe('daily_bond');
    expect(normalizeOutlineEnum('mainline', '推进')).toBe('step');
    expect(normalizeOutlineEnum('time', '次日')).toBe('overnight');
    expect(normalizeOutlineEnum('tempo', '高压型')).toBe('surge');
    expect(normalizeOutlineEnum('role', '开局')).toBe('setup');
  });

  it('preserves unknown spellings for diagnostics and rejects blanks', () => {
    expect(normalizeOutlineEnum('pacing', 'hyper_drive')).toBe('hyper_drive');
    expect(normalizeOutlineEnum('pacing', '')).toBeNull();
    expect(normalizeOutlineEnum('pacing', null)).toBeNull();
    expect(normalizeOutlineEnum('pacing', undefined)).toBeNull();
    expect(isOutlineEnumValue('tempo', 'mixed')).toBe(true);
    expect(isOutlineEnumValue('tempo', 'Mixed')).toBe(false);
    expect(isOutlineEnumValue('tempo', undefined)).toBe(false);
  });
});

describe('W8A-4 XML 4D parsing', () => {
  const fullXml: string = [
    '<stage_title>入城第一夜</stage_title>',
    '<stage_goal>主角抵达临川城并摸清夜市门路</stage_goal>',
    '<stage_tempo>mixed</stage_tempo>',
    '<stage_role>development</stage_role>',
    '<stage_time_span>数日</stage_time_span>',
    '<node>',
    '  <node_title>抵达临川</node_title>',
    '  <node_goal>在城门处落脚并打听行情</node_goal>',
    '  <turn pacing="pressure" function="conflict" mainline="step" time="continuous">守卫在城门盘查信物，主角被迫交出一半银两换取放行</turn>',
    '  <turn pacing="setup" function="daily_world" mainline="hold" time="weeks" anchor="抵达临川城后 第七天">在驿站安顿下来，熟悉夜市的物价与规矩</turn>',
    '</node>',
  ].join('\n');

  it('parses stage_tempo/stage_role/time_span and every turn attribute', () => {
    const parsed: RichStageOutline | null = parseOutlineFromXmlTags(fullXml, 2);
    expect(parsed).not.toBeNull();
    expect(parsed?.stageIndex).toBe(2);
    expect(parsed?.tempo).toBe('mixed');
    expect(parsed?.stageTempo).toBe('mixed');
    expect(parsed?.role).toBe('development');
    expect(parsed?.stageRole).toBe('development');
    expect(parsed?.timeSpanGoal).toBe('数日');
    // Legacy beats contract unchanged (node-title prefixed goals).
    expect(parsed?.beats).toEqual([
      '抵达临川: 守卫在城门盘查信物，主角被迫交出一半银两换取放行',
      '抵达临川: 在驿站安顿下来，熟悉夜市的物价与规矩',
    ]);
    const first: OutlineTurnBeat | undefined = parsed?.turns?.[0];
    expect(first?.pacing).toBe('pressure');
    expect(first?.function).toBe('conflict');
    expect(first?.mainlineDelta).toBe('step');
    expect(first?.mainline).toBe('step');
    expect(first?.timeAdvance).toBe('continuous');
    expect(first?.time).toBe('continuous');
    const second: OutlineTurnBeat | undefined = parsed?.turns?.[1];
    expect(second?.pacing).toBe('setup');
    expect(second?.function).toBe('daily_world');
    // Quoted attribute values keep their internal spaces.
    expect(second?.timeAnchor).toBe('抵达临川城后 第七天');
    expect(second?.anchor).toBe('抵达临川城后 第七天');
    expect(second?.nodeIndex).toBe(0);
    expect(parsed?.nodes).toHaveLength(1);
    expect(parsed?.nodes?.[0]?.title).toBe('抵达临川');
    expect(parsed?.nodes?.[0]?.turns).toHaveLength(2);
    expect(listOutlineTurns(parsed as RichStageOutline)).toHaveLength(2);
    expect(validateStageOutline(parsed as RichStageOutline).valid).toBe(true);
  });

  it('parseOutlineTags exposes lenient markers and null without nodes', () => {
    const parsed = parseOutlineTags(fullXml);
    expect(parsed?.tempo).toBe('mixed');
    expect(parsed?.role).toBe('development');
    expect(parsed?.timeSpanGoal).toBe('数日');
    expect(parsed?.nodes[0]?.turns[1]?.timeAnchor).toBe('抵达临川城后 第七天');
    expect(parseOutlineTags('没有任何节点标签')).toBeNull();
    expect(parseOutlineTags('')).toBeNull();
  });

  it('accepts child-tag markers inside a turn', () => {
    const xml: string = [
      '<stage_title>T</stage_title><stage_goal>G</stage_goal>',
      '<node><node_title>N</node_title>',
      '<turn><pacing>pressure</pacing><function>conflict</function><mainline>step</mainline><time>continuous</time>城门盘查信物</turn>',
      '</node>',
    ].join('\n');
    const parsed: RichStageOutline | null = parseOutlineFromXmlTags(xml, 0);
    expect(parsed?.turns?.[0]?.goal).toBe('城门盘查信物');
    expect(parsed?.turns?.[0]?.pacing).toBe('pressure');
    expect(parsed?.turns?.[0]?.function).toBe('conflict');
    expect(parsed?.turns?.[0]?.mainlineDelta).toBe('step');
    expect(parsed?.turns?.[0]?.timeAdvance).toBe('continuous');
  });

  it('accepts positional and pair bracket prefixes on turn goals', () => {
    const xml: string = [
      '<stage_title>T</stage_title><stage_goal>G</stage_goal>',
      '<node><node_title>N</node_title>',
      '<turn>[setup|daily_bond|hold|days|入城后的第七天]两人在灶前分工做晚饭</turn>',
      '<turn>[pacing=cooldown; function=recovery; time=overnight]战后在客栈疗伤复盘</turn>',
      '</node>',
    ].join('\n');
    const parsed: RichStageOutline | null = parseOutlineFromXmlTags(xml, 0);
    expect(parsed?.turns?.[0]?.goal).toBe('两人在灶前分工做晚饭');
    expect(parsed?.turns?.[0]?.pacing).toBe('setup');
    expect(parsed?.turns?.[0]?.function).toBe('daily_bond');
    expect(parsed?.turns?.[0]?.mainlineDelta).toBe('hold');
    expect(parsed?.turns?.[0]?.timeAdvance).toBe('days');
    expect(parsed?.turns?.[0]?.timeAnchor).toBe('入城后的第七天');
    expect(parsed?.turns?.[1]?.goal).toBe('战后在客栈疗伤复盘');
    expect(parsed?.turns?.[1]?.pacing).toBe('cooldown');
    expect(parsed?.turns?.[1]?.function).toBe('recovery');
    expect(parsed?.turns?.[1]?.timeAdvance).toBe('overnight');
  });

  it('keeps bare-turn fallback and node-goal beats working (legacy)', () => {
    const bare: string = [
      '<stage_title>T</stage_title><stage_goal>G</stage_goal>',
      '<turn pacing="setup" function="daily_bond" mainline="hold" time="same_day">日常开场</turn>',
    ].join('\n');
    const parsedBare: RichStageOutline | null = parseOutlineFromXmlTags(bare, 0);
    expect(parsedBare?.beats).toEqual(['日常开场']);
    expect(parsedBare?.turns?.[0]?.pacing).toBe('setup');

    const nodeGoalOnly: string = [
      '<stage_title>T</stage_title><stage_goal>G</stage_goal>',
      '<node><node_title>节点一</node_title><node_goal>节点目标X</node_goal></node>',
    ].join('\n');
    const parsedNode: RichStageOutline | null = parseOutlineFromXmlTags(nodeGoalOnly, 0);
    expect(parsedNode?.beats[0]).toContain('节点目标X');
    expect(parsedNode?.turns).toBeUndefined();
  });

  it('preserves invalid enum spellings as structured diagnostics', () => {
    const xml: string = [
      '<stage_title>T</stage_title><stage_goal>G</stage_goal>',
      '<stage_tempo>turbo</stage_tempo>',
      '<node><node_title>N</node_title>',
      '<turn pacing="hyper" function="conflict" mainline="step" time="continuous">狂飙突进</turn>',
      '</node>',
    ].join('\n');
    const parsed: RichStageOutline | null = parseOutlineFromXmlTags(xml, 0);
    expect(parsed?.tempo).toBeUndefined();
    expect(parsed?.rawInvalid?.tempo).toBe('turbo');
    expect(parsed?.turns?.[0]?.pacing).toBeUndefined();
    expect(parsed?.turns?.[0]?.rawInvalid?.pacing).toBe('hyper');
    const result = validateStageOutline(parsed as RichStageOutline);
    expect(result.valid).toBe(false);
    expect(result.errors.some((error: string): boolean => error.includes('tempo must be one of'))).toBe(true);
    expect(result.errors.some((error: string): boolean => error.includes('pacing must be one of'))).toBe(true);
    expect(result.diagnostics?.some((d): boolean => d.field === 'pacing' && d.actual === 'hyper' && d.repair.includes('setup'))).toBe(true);
    expect(result.missing?.some((m): boolean => m.field === 'tempo' && m.defaulted === false)).toBe(true);
  });
});

describe('W8A-4 JSON & Markdown rich parsing', () => {
  it('parses object beats and stage tempo from JSON', () => {
    const raw: string = JSON.stringify({
      title: 'Json Stage',
      goal: 'Json goal',
      tempo: 'buildup',
      beats: [
        { goal: '灶前分工做晚饭', pacing: 'setup', function: 'daily_bond', mainline: 'hold', time: 'overnight' },
        { goal: '夜访老友', pacing: 'cooldown', function: 'recovery', mainline: 'micro', time: 'same_day' },
      ],
    });
    const parsed: RichStageOutline | null = parseOutlineFromAiResponse(raw, 0);
    expect(parsed?.tempo).toBe('buildup');
    expect(parsed?.beats).toEqual(['灶前分工做晚饭', '夜访老友']);
    expect(parsed?.turns?.[0]?.pacing).toBe('setup');
    expect(parsed?.turns?.[0]?.mainlineDelta).toBe('hold');
    expect(parsed?.turns?.[1]?.pacing).toBe('cooldown');
    expect(parsed?.turns?.[1]?.timeAdvance).toBe('same_day');
  });

  it('parses nested nodes/turns JSON into legacy beats plus rich nodes', () => {
    const raw: string = JSON.stringify({
      title: 'Nodes Stage',
      goal: 'goal',
      tempo: 'surge',
      role: 'escalation',
      nodes: [
        {
          title: '决战',
          goal: 'node goal',
          turns: [{ goal: '冲锋陷阵', pacing: 'pressure', function: 'conflict', mainline: 'milestone', time: 'continuous' }],
        },
      ],
    });
    const parsed: RichStageOutline | null = parseOutlineFromAiResponse(raw, 0);
    expect(parsed?.tempo).toBe('surge');
    expect(parsed?.role).toBe('escalation');
    expect(parsed?.beats).toEqual(['决战: 冲锋陷阵']);
    expect(parsed?.nodes?.[0]?.turns[0]?.mainlineDelta).toBe('milestone');
  });

  it('parses Markdown tempo lines and bracket-prefixed beats', () => {
    const raw: string = [
      '标题：余波阶段',
      '目标：消化上一段高压的代价',
      '节奏形态：aftermath',
      '剧情节拍：',
      '- [cooldown|recovery|hold|overnight]战后在客栈疗伤',
      '- [setup|daily_bond|hold|same_day]与同伴分工做饭',
    ].join('\n');
    const parsed: RichStageOutline | null = parseOutlineFromAiResponse(raw, 0);
    expect(parsed?.tempo).toBe('aftermath');
    expect(parsed?.beats).toEqual(['战后在客栈疗伤', '与同伴分工做饭']);
    expect(parsed?.turns?.[0]?.pacing).toBe('cooldown');
    expect(parsed?.turns?.[0]?.function).toBe('recovery');
    expect(parsed?.turns?.[1]?.pacing).toBe('setup');
  });

  it('falls back to a valid JSON candidate when the XML candidate breaks rhythm rules', () => {
    const mixed: string = [
      xmlWithPacings('aftermath', ['pressure', 'pressure', 'pressure', 'pressure']),
      '{"title":"Json Stage","goal":"Json goal","beats":["b1"],"targetTurns":1}',
    ].join('\n');
    const parsed: RichStageOutline | null = parseOutlineFromAiResponse(mixed, 0);
    expect(parsed?.title).toBe('Json Stage');
  });

  it('legacy JSON/markdown shapes gain no rich keys', () => {
    const legacyJson: RichStageOutline | null = parseOutlineFromAiResponse(
      JSON.stringify({ title: 'Plain', goal: 'g', beats: ['a', 'b'], targetTurns: 2 }),
      0,
    );
    expect(legacyJson).toEqual({
      stageIndex: 0,
      title: 'Plain',
      goal: 'g',
      beats: ['a', 'b'],
      targetTurns: 2,
      status: 'awaiting_review',
    });
    const legacy: StageOutline = {
      stageIndex: 0,
      title: 'T',
      goal: 'G',
      beats: ['x'],
      targetTurns: 1,
      status: 'awaiting_review',
    };
    expect(validateStageOutline(legacy)).toEqual({ valid: true, errors: [] });
  });
});

describe('W8A-4 rhythm validation & diagnostics', () => {
  it('flags downtime-floor violations per tempo', () => {
    const parsed: RichStageOutline | null = parseOutlineFromXmlTags(
      xmlWithPacings('aftermath', ['pressure', 'pressure', 'pressure', 'pressure']),
      0,
    );
    const result = validateStageOutline(parsed as RichStageOutline);
    expect(result.valid).toBe(false);
    expect(result.errors.some((error: string): boolean => error.includes('低压轮不足'))).toBe(true);
    expect(result.errors.some((error: string): boolean => error.includes('aftermath（余波型）'))).toBe(true);
    expect(result.diagnostics?.some((d): boolean => d.field === 'pacing' && d.repair.includes('setup 或 cooldown'))).toBe(true);

    const pacingResult = validateStageOutlinePacing(parsed as RichStageOutline);
    expect(pacingResult.valid).toBe(false);
  });

  it('passes when the downtime floor is met', () => {
    const outline: RichStageOutline = richOutline(
      [
        turn('a', { pacing: 'cooldown', function: 'recovery', mainlineDelta: 'hold', timeAdvance: 'overnight' }),
        turn('b', { pacing: 'setup', function: 'daily_bond', mainlineDelta: 'hold', timeAdvance: 'same_day' }),
        turn('c', { pacing: 'pressure', function: 'conflict', mainlineDelta: 'step', timeAdvance: 'continuous' }),
        turn('d', { pacing: 'pressure', function: 'conflict', mainlineDelta: 'step', timeAdvance: 'continuous' }),
        turn('e', { pacing: 'cooldown', function: 'recovery', mainlineDelta: 'micro', timeAdvance: 'overnight' }),
      ],
      'aftermath',
    );
    expect(validateStageOutline(outline).valid).toBe(true);
    expect(validateStageOutlinePacing(outline)).toEqual({ valid: true, errors: [] });
  });

  it('caps consecutive pressure turns converting inputs to structured diagnostics', () => {
    const outline: RichStageOutline = richOutline(
      pacedTurns(['pressure', 'pressure', 'pressure', 'pressure', 'setup', 'cooldown', 'pressure', 'setup']),
      'mixed',
    );
    const result = validateStageOutline(outline, { pacing: { maxConsecutivePressureTurns: 3 } });
    expect(result.valid).toBe(false);
    expect(result.errors.some((error: string): boolean => error.includes('连续高压轮超限'))).toBe(true);
    expect(result.errors.some((error: string): boolean => error.includes('上限是 3 轮'))).toBe(true);
    expect(result.errors.some((error: string): boolean => error.includes('第 4 轮'))).toBe(true);
    expect(result.diagnostics?.some((d): boolean => d.path === 'turns[3].pacing' && d.repair.includes('第 4 轮之前'))).toBe(true);
    // Same outline under the default cap of 8 is fine.
    expect(validateStageOutlinePacing(outline).valid).toBe(true);
  });

  it('inherits the cross-stage pressure streak', () => {
    const outline: RichStageOutline = richOutline(pacedTurns(['pressure', 'setup', 'setup']), 'mixed');
    const result = validateStageOutlinePacing(outline, {
      previousTempo: null,
      leadingPressureStreak: 3,
      maxConsecutivePressureTurns: 3,
    });
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('连续高压轮超限');
    expect(result.errors[0]).toContain('其中 3 轮来自前面已写完的剧情');
    expect(countTrailingPressureTurns([turn('a', { pacing: 'setup' }), turn('b', { pacing: 'pressure' }), turn('c', { pacing: 'turn' })])).toBe(2);
    expect(countTrailingPressureTurns([turn('a', { pacing: 'pressure' }), turn('b', { pacing: 'cooldown' })])).toBe(0);
  });

  it('exempts surge from the cap but bans consecutive surge stages', () => {
    const surgeOutline: RichStageOutline = richOutline(pacedTurns(['pressure', 'turn', 'pressure', 'pressure']), 'surge');
    expect(validateStageOutlinePacing(surgeOutline, { previousTempo: 'mixed', maxConsecutivePressureTurns: 2 })).toEqual({
      valid: true,
      errors: [],
    });
    const banned: ReturnType<typeof validateStageOutlinePacing> = validateStageOutlinePacing(surgeOutline, {
      previousTempo: 'surge',
    });
    expect(banned.valid).toBe(false);
    expect(banned.errors[0]).toContain('不能连续两个高压型阶段');
    expect(banned.diagnostics?.[0]?.repair).toContain('aftermath 或 mixed');

    const viaContext = validateStageOutline(surgeOutline, {
      pacingContext: { previousTempo: 'surge', leadingPressureStreak: 0 },
    });
    expect(viaContext.valid).toBe(false);
    expect(viaContext.errors.some((error: string): boolean => error.includes('不能连续两个高压型阶段'))).toBe(true);
  });

  it('requires an anchor for long time advances', () => {
    const noAnchor: RichStageOutline = richOutline(
      [turn('长途跋涉', { pacing: 'setup', function: 'transition', mainlineDelta: 'hold', timeAdvance: 'weeks' })],
      'mixed',
    );
    const result = validateStageOutline(noAnchor);
    expect(result.valid).toBe(false);
    expect(result.errors.some((error: string): boolean => error.includes('anchor is missing'))).toBe(true);
    expect(result.missing?.some((m): boolean => m.field === 'timeAnchor')).toBe(true);
    expect(result.diagnostics?.some((d): boolean => d.field === 'timeAnchor' && d.repair.includes('anchor='))).toBe(true);

    const withAnchor: RichStageOutline = richOutline(
      [
        turn('长途跋涉', {
          pacing: 'setup',
          function: 'transition',
          mainlineDelta: 'hold',
          timeAdvance: 'weeks',
          timeAnchor: '入城后的第七天',
          anchor: '入城后的第七天',
        }),
        turn('短暂停留', { pacing: 'cooldown', function: 'recovery', mainlineDelta: 'hold', timeAdvance: 'overnight' }),
      ],
      'mixed',
    );
    expect(validateStageOutline(withAnchor).valid).toBe(true);
  });

  it('collects missing soft fields as defaulted diagnostics and renders <fix> repair', () => {
    const outline: RichStageOutline = richOutline([turn('只有节奏', { pacing: 'setup' })], 'mixed');
    const result = validateStageOutline(outline);
    // Lenient: missing soft fields are warnings with safe defaults, not hard errors.
    expect(result.valid).toBe(true);
    expect(result.missing?.map((m): string => m.field)).toEqual(expect.arrayContaining(['function', 'mainlineDelta', 'timeAdvance']));
    expect(result.missing?.every((m): boolean => m.field === 'pacing' || m.defaulted)).toBe(true);
    const repair: string = renderOutlineRepairRequest(result.missing ?? []);
    expect(repair).toContain('缺 function（daily_bond');
    expect(repair).toContain('<fix node="1" turn="1" function="…"/>');
    expect(repair).toContain('不要重发整份大纲');

    const retry: string = renderOutlineRetryRequest(result);
    expect(retry).toContain('每个 <turn> 的写法示例');
    expect(retry).toContain('<stage_tempo>mixed</stage_tempo>');
  });

  it('missing pacing is a warning by default and an error when strict', () => {
    const outline: RichStageOutline = richOutline(
      [turn('无节奏', { function: 'daily_bond', mainlineDelta: 'hold', timeAdvance: 'same_day' })],
      'mixed',
    );
    const relaxed = validateStageOutline(outline);
    expect(relaxed.valid).toBe(true);
    expect(relaxed.missing?.some((m): boolean => m.field === 'pacing' && m.defaulted === false)).toBe(true);
    const strictResult = validateStageOutline(outline, { strict: true });
    expect(strictResult.valid).toBe(false);
    expect(strictResult.errors.some((error: string): boolean => error.includes('pacing is missing'))).toBe(true);
  });

  it('flags setup+conflict and downtime+milestone combos as warnings (errors when strict)', () => {
    const outline: RichStageOutline = richOutline(
      [
        turn('铺垫里的冲突', { pacing: 'setup', function: 'conflict', mainlineDelta: 'milestone', timeAdvance: 'same_day' }),
        turn('余波里的里程碑', { pacing: 'cooldown', function: 'recovery', mainlineDelta: 'milestone', timeAdvance: 'overnight' }),
      ],
      'buildup',
    );
    const relaxed = validateStageOutline(outline);
    expect(relaxed.diagnostics?.some((d): boolean => d.severity === 'warning' && d.message.includes('setup turns cannot carry'))).toBe(true);
    expect(relaxed.diagnostics?.some((d): boolean => d.message.includes('cannot advance mainline by milestone'))).toBe(true);
    expect(validateStageOutline(outline, { strict: true }).valid).toBe(false);
  });

  it('renders the pacing-context injection text', () => {
    const afterSurge: string = renderOutlinePacingContext({ previousTempo: 'surge', leadingPressureStreak: 8 }, 8);
    expect(afterSurge).toContain('上一阶段的节奏形态是 surge（高压型）');
    expect(afterSurge).toContain('只能选 aftermath 或 mixed，不能再选 surge');
    expect(afterSurge).toContain('连续高压轮上限是 8 轮，已经用满');
    const fresh: string = renderOutlinePacingContext({ previousTempo: null, leadingPressureStreak: 0 }, 8);
    expect(fresh).toContain('这是本次续写任务的第一个阶段');
    expect(fresh).toContain('本阶段开头最多还能接着写 8 轮高压');
  });
});

describe('W8A-4 planner integration', () => {
  it('sends the V39 system prompt and injects pacing context into the user section', async () => {
    let captured: AiCompletionRequest | undefined;
    const gateway: IAiGateway = createMockAiGateway((req: AiCompletionRequest): AiCompletionResult => {
      captured = req;
      return makeCompletion(xmlWithPacings('mixed', ['setup', 'pressure']));
    });
    const outline: RichStageOutline = await planContinuationStageOutline({
      sessionId: 'w8a4-1',
      stageIndex: 0,
      prompt: '规划本阶段',
      aiGateway: gateway,
      pacingContext: { previousTempo: 'surge', leadingPressureStreak: 2 },
    });
    expect(outline.tempo).toBe('mixed');
    expect(captured?.messages[0]?.content).toContain('<stage_tempo>');
    expect(captured?.messages[0]?.content).toContain('每个 <turn> 都必须带四个核心属性');
    const userText: string = captured?.messages.map((m): string => m.content).join('\n') ?? '';
    expect(userText).toContain('节奏状态');
    expect(userText).toContain('只能选 aftermath 或 mixed');
    expect(userText).toContain('连续 2 轮');
  });

  it('throws OutlineValidationError with diagnostics on consecutive-pressure violation', async () => {
    const gateway: IAiGateway = createMockAiGateway((): AiCompletionResult =>
      makeCompletion(xmlWithPacings('mixed', ['pressure', 'pressure', 'pressure', 'pressure', 'setup', 'cooldown', 'pressure', 'setup'])),
    );
    let caught: unknown;
    try {
      await planContinuationStageOutline({
        sessionId: 'w8a4-2',
        stageIndex: 0,
        prompt: '规划',
        aiGateway: gateway,
        maxConsecutivePressureTurns: 3,
      });
    } catch (error) {
      caught = error;
    }
    if (!(caught instanceof OutlineValidationError)) {
      throw new Error('expected OutlineValidationError');
    }
    expect(caught.errors.join(' ')).toContain('连续高压轮超限');
    expect(caught.diagnostics?.some((d): boolean => d.field === 'pacing' && d.severity === 'error')).toBe(true);
    expect(caught.rawText).toContain('<stage_tempo>mixed</stage_tempo>');
  });

  it('keeps lenient legacy planning working (plain JSON beats, no pacing options)', async () => {
    const gateway: IAiGateway = createMockAiGateway((): AiCompletionResult =>
      makeCompletion(JSON.stringify({ title: 'Legacy', goal: 'goal', beats: ['打开局面', '深入调查'], targetTurns: 2 })),
    );
    const outline: RichStageOutline = await planContinuationStageOutline({
      sessionId: 'w8a4-3',
      stageIndex: 0,
      prompt: '规划',
      aiGateway: gateway,
    });
    expect(outline).toEqual({
      stageIndex: 0,
      title: 'Legacy',
      goal: 'goal',
      beats: ['打开局面', '深入调查'],
      targetTurns: 2,
      status: 'awaiting_review',
    });
  });
});

describe('W8A-4 loopTags substring validation (#22)', () => {
  it('parses by comma / Chinese comma only, trimming and filtering empties', () => {
    expect(parseLoopTags('【完成】，<end>, </story> ,,')).toEqual(['【完成】', '<end>', '</story>']);
    expect(parseLoopTags('')).toEqual([]);
    expect(parseLoopTags('  ， , ')).toEqual([]);
    // Spaces inside a tag are part of the tag (only comma separators split).
    expect(parseLoopTags('【阶段 完成】')).toEqual(['【阶段 完成】']);
  });

  it('empty tag list always passes', () => {
    expect(validateContinuationLoopTags('any text', '')).toBe(true);
    expect(validateContinuationLoopTags('', '，,')).toBe(true);
    expect(validateContinuationLoopTags('', '   ')).toBe(true);
  });

  it('plain-text marker 【完成】 works as a substring', () => {
    expect(validateContinuationLoopTags('剧情推进到终点【完成】', '【完成】')).toBe(true);
    expect(validateContinuationLoopTags('剧情推进到终点', '【完成】')).toBe(false);
  });

  it('single tag <end> works without a closing pair', () => {
    expect(validateContinuationLoopTags('正文收尾<end>', '<end>')).toBe(true);
    expect(validateContinuationLoopTags('正文收尾 end', '<end>')).toBe(false);
  });

  it('closing XML tag </story> works as a literal substring', () => {
    expect(validateContinuationLoopTags('<story>hello</story>', '</story>')).toBe(true);
    expect(validateContinuationLoopTags('<story>hello', '</story>')).toBe(false);
  });

  it('regression: unclosed/plain occurrences pass (old paired-regex bug)', () => {
    expect(validateContinuationLoopTags('story told here', 'story')).toBe(true);
    expect(validateContinuationLoopTags('<story> unclosed but present', 'story')).toBe(true);
    expect(validateLoopTags('plain text', 'story')).toBe(false);
  });

  it('Chinese-comma separated multi-tags require every tag', () => {
    expect(validateContinuationLoopTags('收尾【完成】<end>', '【完成】，<end>')).toBe(true);
    expect(validateContinuationLoopTags('收尾【完成】', '【完成】，<end>')).toBe(false);
    expect(validateContinuationLoopTags('收尾<end>', '【完成】，<end>')).toBe(false);
    expect(validateContinuationLoopTags('<story>x</story><end>【完成】', '</story>，<end>，【完成】')).toBe(true);
  });

  it('is case-sensitive', () => {
    expect(validateContinuationLoopTags('Hello <END>', '<end>')).toBe(false);
    expect(validateContinuationLoopTags('hello <end>', '<END>')).toBe(false);
    expect(validateContinuationLoopTags('My Story is done', 'story')).toBe(false);
    expect(validateContinuationLoopTags('My story is done', 'story')).toBe(true);
  });

  it('missing tag yields false (bridge retry path), never throws', () => {
    expect(validateContinuationLoopTags('', '【完成】')).toBe(false);
    expect(validateContinuationLoopTags('no tags here', 'story')).toBe(false);
  });
});

describe('W8A-4 bridge integration with substring loopTags', () => {
  function makeBridge(): {
    bridge: ContinuationHostGenerationBridge;
    deleteLastMessage: ReturnType<typeof vi.fn>;
    triggerRegenerate: ReturnType<typeof vi.fn>;
  } {
    const deleteLastMessage: ReturnType<typeof vi.fn> = vi.fn(async (): Promise<boolean> => true);
    const triggerRegenerate: ReturnType<typeof vi.fn> = vi.fn((): boolean => true);
    const bridge: ContinuationHostGenerationBridge = new ContinuationHostGenerationBridge({
      host: {
        getChatId: (): string => 'chat-w8a4',
        getChat: (): never[] => [],
        deleteLastMessage,
        triggerRegenerate,
      } as never,
      schedule: (fn: () => void): ReturnType<typeof setTimeout> => {
        fn();
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
    });
    return { bridge, deleteLastMessage, triggerRegenerate };
  }

  function makeTurn(overrides: Partial<ContinuationBridgePendingTurn> = {}): ContinuationBridgePendingTurn {
    return {
      chatId: 'chat-w8a4',
      sessionId: 's-w8a4',
      stageIndex: 0,
      turnIndex: 0,
      attemptId: 'a-w8a4',
      loopTags: '【完成】，<end>',
      minGenerationTokens: 0,
      retryDelaySeconds: 0,
      generationRetryLimit: 1,
      retryCount: 0,
      autoNextStage: false,
      maxAutomaticStages: 0,
      loopDelaySeconds: 0,
      ...overrides,
    };
  }

  it('confirms when every substring tag is present', async () => {
    const { bridge } = makeBridge();
    const turn: ContinuationBridgePendingTurn = makeTurn();
    bridge.armPendingTurn(turn);
    const waiting: Promise<{ ok: boolean }> = waitForPendingTurnOutcome(bridge, turn);
    const outcome = await bridge.onGenerationEnded({
      chatId: 'chat-w8a4',
      generatedText: '正文推进完毕【完成】<end>',
    });
    expect(outcome.action).toBe('confirmed');
    expect((await waiting).ok).toBe(true);
    bridge.dispose();
  });

  it('schedules a missing-tags retry (delete + regenerate) when a tag is absent', async () => {
    const { bridge, deleteLastMessage, triggerRegenerate } = makeBridge();
    bridge.armPendingTurn(makeTurn());
    const outcome = await bridge.onGenerationEnded({
      chatId: 'chat-w8a4',
      generatedText: '正文推进完毕【完成】',
    });
    expect(outcome.action).toBe('retry_scheduled');
    if (outcome.action === 'retry_scheduled') {
      expect(outcome.reason).toBe('missing_tags');
      expect(outcome.retryCount).toBe(1);
    }
    expect(deleteLastMessage).toHaveBeenCalledTimes(1);
    expect(triggerRegenerate).toHaveBeenCalledTimes(1);
    bridge.dispose();
  });

  it('keeps minGenerationTokens enforcement after tag validation passes', async () => {
    const { bridge } = makeBridge();
    bridge.armPendingTurn(makeTurn({ loopTags: '【完成】', minGenerationTokens: 50, generationRetryLimit: 0 }));
    const outcome = await bridge.onGenerationEnded({
      chatId: 'chat-w8a4',
      generatedText: '短【完成】',
      tokenCount: 5,
    });
    expect(outcome.action).toBe('exhausted');
    if (outcome.action === 'exhausted') {
      expect(outcome.reason).toBe('short_generation');
    }
    bridge.dispose();
  });

  it('exhausts cleanly when the retry limit is spent on missing tags', async () => {
    const { bridge } = makeBridge();
    bridge.armPendingTurn(makeTurn({ generationRetryLimit: 0 }));
    const outcome = await bridge.onGenerationEnded({
      chatId: 'chat-w8a4',
      generatedText: '【完成】但缺另一个标记',
    });
    expect(outcome.action).toBe('exhausted');
    if (outcome.action === 'exhausted') {
      expect(outcome.reason).toBe('missing_tags');
    }
    expect(bridge.claimsGenerationEnded({ chatId: 'chat-w8a4' })).toBe(false);
    bridge.dispose();
  });

  it('waitForPendingTurnOutcome stays TDZ-safe with a pre-aborted signal', async () => {
    const { bridge } = makeBridge();
    const turn: ContinuationBridgePendingTurn = makeTurn();
    bridge.armPendingTurn(turn);
    const controller: AbortController = new AbortController();
    controller.abort();
    const result = await waitForPendingTurnOutcome(bridge, turn, controller.signal);
    expect(result.ok).toBe(false);
    expect(result.nonRetryable).toBe(true);
    bridge.dispose();
  });
});
