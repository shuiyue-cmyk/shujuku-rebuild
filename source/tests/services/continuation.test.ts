import { describe, expect, it, vi } from 'vitest';
import type { AiCompletionRequest, AiCompletionResponse } from '../../src/core/types/ai';
import type {
  AgentPendingFix,
  ContinuationAgentApiPresetRole,
  ContinuationAgentApiPresets,
  ContinuationAgentPrompts,
  ContinuationAgentRunBudgetSettings,
  ContinuationMaterialItem,
  ContinuationMaterialModuleId,
  ContinuationSettings,
  ContinuationWritableModuleId,
  StageOutline,
} from '../../src/core/types/continuation';
import {
  CONTINUATION_CONTEXT_SOURCE_LABELS,
  CONTINUATION_CONTEXT_SOURCE_PRIORITY,
  CONTINUATION_MATERIAL_MODULE_LABELS,
  CONTINUATION_MODULE_COMPLETION_LABELS,
  CONTINUATION_SESSION_SNAPSHOT_VERSION,
  CONTINUATION_WRITABLE_MODULE_IDS,
  ContinuationMaterialsService,
  ContinuationRuntimeService,
  ContinuationSessionService,
  applyContinuationMaterialBudget,
  applyContinuationMaterialFilters,
  buildContinuationPhaseMessages,
  buildPendingFixCard,
  buildPendingFixCards,
  collectContinuationMaterials,
  collectContinuationModuleMaterials,
  computeContinuationModuleCompletions,
  createContinuationRunBudget,
  formatContinuationMaterials,
  formatContinuationModuleMaterials,
  getContinuationModuleLabel,
  isContinuationWritableModule,
  normalizeContinuationPendingFix,
  normalizeContinuationPendingFixes,
  normalizeStageOutline,
  parseContinuationDraftResponse,
  parseContinuationFinalReview,
  parseStageOutlineResponse,
  resolveContinuationPresetName,
  type AiCompletionPort,
  type ContinuationParseContext,
  type ContinuationPromptBuildInput,
  type ContinuationRuntimeRunResult,
  type ContinuationSessionSnapshot,
} from '../../src/services/continuation';

// ─── Fixtures ───────────────────────────────────────────────────────────────

const AGENT_PROMPT_KEYS = [
  'main',
  'arcArchitect',
  'maintainer',
  'mainlinePlanner',
  'beatPlanner',
  'reviewer',
  'finalReviewer',
  'webResearcher',
  'instructionComposer',
  'requirementsMaintainer',
] as const;

const API_ROLES: readonly ContinuationAgentApiPresetRole[] = [
  'main',
  'outline',
  'arcArchitect',
  'maintainer',
  'mainlinePlanner',
  'beatPlanner',
  'reviewer',
  'finalReviewer',
  'webResearcher',
  'instructionComposer',
  'requirementsMaintainer',
];

function makeSettings(overrides: Partial<ContinuationSettings> = {}): ContinuationSettings {
  const agentPrompts = Object.fromEntries(AGENT_PROMPT_KEYS.map(key => [key, []])) as ContinuationAgentPrompts;
  const agentApiPresets = Object.fromEntries(
    API_ROLES.map(role => [role, { mode: 'inherit' as const, presetName: '' }]),
  ) as ContinuationAgentApiPresets;
  return {
    stageSize: 'standard',
    customTurnMin: null,
    customTurnMax: null,
    storyArcVolumePlan: 'medium',
    customStoryArcVolumeCount: null,
    outlinePreview: false,
    autoNextStage: true,
    maxAutomaticStages: 6,
    loopTags: '',
    loopDelaySeconds: 5,
    totalDurationMinutes: 0,
    retryDelaySeconds: 0,
    generationRetryLimit: 3,
    internalAiRetryLimit: 1,
    minGenerationTokens: 1000,
    maxConsecutivePressureTurns: 8,
    storyWindowFloors: 20,
    agentHistoryTokenBudget: 120000,
    storyTailFloors: 2,
    agentReadTokenBudget: '20%',
    agentReadFallbackTokens: 6000,
    finalReview: { enabled: false, readTokenBudget: '50%', maxExtraReads: 6 },
    workflow: { autoFixEnabled: true, autoFixMaxAttempts: 3, reviseLimit: 3, repairMaxExtraReads: 2 },
    webResearch: {
      enabled: false,
      sources: { moegirl: true, wikipediaZh: true, wikipediaEn: false, baidu: false },
      searchProvider: 'searxng',
      searxngBaseUrl: '',
      maxToolRounds: 8,
      maxPages: 8,
      pageCharLimit: 4000,
      blockedDomains: '',
    },
    contextExtractRules: [],
    contextExcludeRules: [],
    agentRunBudget: {
      maxIterations: 8,
      maxDelegations: 6,
      maxSameAgent: 2,
      maxConcurrent: 3,
      maxReads: 8,
      maxExtraReads: 3,
    },
    apiPresetMode: 'current',
    fixedApiPresetName: '',
    promptCacheEnabled: true,
    agentApiPresets,
    outlinePrompt: [],
    agentPrompts,
    ...overrides,
  };
}

function validOutlinePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: '山雨欲来',
    goal: '建立危机并推进关系',
    tempo: 'mixed',
    role: 'development',
    nodes: [
      {
        title: '第一夜',
        goal: '铺垫与转折',
        turns: [
          { goal: '日常相处', pacing: 'setup', function: 'daily_bond', mainlineDelta: 'hold', timeAdvance: 'same_day' },
          { goal: '突然袭击', pacing: 'pressure', mainlineDelta: 'step', timeAdvance: 'days', timeAnchor: '第三日黄昏' },
        ],
      },
    ],
    ...overrides,
  };
}

function validOutlineJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify(validOutlinePayload(overrides));
}

function makeOutline(): StageOutline {
  return normalizeStageOutline(validOutlinePayload());
}

function makeFix(
  module: ContinuationWritableModuleId,
  overrides: Partial<AgentPendingFix> = {},
): AgentPendingFix {
  return {
    module,
    agentName: 'arc-architect',
    violations: [{ path: 'hooks.summary', message: '缺少 summary' }],
    attempts: 1,
    firstFailedAtIndex: 3,
    lastError: '校验失败',
    source: 'contract_rejected',
    completion: 'partial',
    rangeStartIndex: 0,
    rangeEndIndex: 0,
    acceptedKeys: [],
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

function makeItem(
  module: ContinuationMaterialModuleId,
  id: string,
  title: string,
  content: string,
): ContinuationMaterialItem {
  return { module, id, title, content };
}

function createSequence(): {
  now: () => number;
  idFactory: (prefix: string) => string;
} {
  let clock = 1000;
  let sequence = 0;
  return {
    now: () => {
      clock += 10;
      return clock;
    },
    idFactory: (prefix: string) => `${prefix}-${(sequence += 1)}`,
  };
}

function makeSession(): {
  session: ContinuationSessionService;
  sequence: ReturnType<typeof createSequence>;
} {
  const sequence = createSequence();
  const session = new ContinuationSessionService({
    chatIdentity: 'chat-1',
    now: sequence.now,
    idFactory: sequence.idFactory,
  });
  return { session, sequence };
}

function makeResponse(text: string, extra: Partial<AiCompletionResponse> = {}): AiCompletionResponse {
  return { text, toolCalls: [], ...extra };
}

type PhaseKey = 'planning' | 'drafting' | 'final_review';
type PhaseHandler = (request: AiCompletionRequest) => AiCompletionResponse | Promise<AiCompletionResponse>;
type PhaseHandlers = Partial<Record<PhaseKey, PhaseHandler | PhaseHandler[]>>;

function phaseOfRequest(request: AiCompletionRequest): PhaseKey {
  const system = request.messages[0]?.content ?? '';
  if (system.includes('规划助手')) return 'planning';
  if (system.includes('起草助手')) return 'drafting';
  if (system.includes('终审助手')) return 'final_review';
  throw new Error(`无法识别请求阶段：${system.slice(0, 40)}`);
}

function createMockAi(handlers: PhaseHandlers): AiCompletionPort & {
  complete: ReturnType<typeof vi.fn>;
  calls: AiCompletionRequest[];
  phaseCounts: Record<PhaseKey, number>;
} {
  const calls: AiCompletionRequest[] = [];
  const phaseCounts: Record<PhaseKey, number> = { planning: 0, drafting: 0, final_review: 0 };
  const complete = vi.fn(async (request: AiCompletionRequest): Promise<AiCompletionResponse> => {
    calls.push(request);
    const phase = phaseOfRequest(request);
    const handler = handlers[phase];
    if (!handler) throw new Error(`未配置该阶段的 AI 响应：${phase}`);
    const index = phaseCounts[phase];
    phaseCounts[phase] += 1;
    const selected = Array.isArray(handler) ? handler[Math.min(index, handler.length - 1)] : handler;
    return await selected(request);
  });
  return { complete, calls, phaseCounts };
}

function createRuntimeFixture(
  handlers: PhaseHandlers,
  options: {
    settings?: Partial<ContinuationSettings>;
    session?: ContinuationSessionService;
    materials?: ContinuationMaterialsService;
    buildMessages?: (input: ContinuationPromptBuildInput) => ReturnType<typeof buildContinuationPhaseMessages>;
    defaultSettings?: ContinuationSettings;
  } = {},
): {
  ai: ReturnType<typeof createMockAi>;
  runtime: ContinuationRuntimeService;
  session: ContinuationSessionService;
  settings: ContinuationSettings;
} {
  const ai = createMockAi(handlers);
  const sequence = createSequence();
  const session =
    options.session ??
    new ContinuationSessionService({
      chatIdentity: 'chat-1',
      now: sequence.now,
      idFactory: sequence.idFactory,
    });
  const runtime = new ContinuationRuntimeService({
    ai,
    session,
    now: sequence.now,
    idFactory: sequence.idFactory,
    materials: options.materials,
    buildMessages: options.buildMessages,
    defaultSettings: options.defaultSettings,
  });
  return { ai, runtime, session, settings: makeSettings(options.settings ?? {}) };
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, label = 'condition'): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error(`等待超时：${label}`);
}

// ─── Materials: labels & source collection ──────────────────────────────────

describe('continuation materials — labels and collection', () => {
  it('exposes the persisted module labels and writable module list', () => {
    expect(CONTINUATION_MATERIAL_MODULE_LABELS).toEqual({
      hooks: '伏笔账本',
      infoGap: '认知与信息差',
      constraints: '长期约束',
      storyArc: '故事总纲',
      chronology: '故事年代学账本',
      webRefs: '百科资料库',
      userRequirements: '用户要求',
    });
    expect(CONTINUATION_WRITABLE_MODULE_IDS).toEqual([
      'hooks',
      'infoGap',
      'constraints',
      'storyArc',
      'chronology',
      'webRefs',
    ]);
    expect(getContinuationModuleLabel('hooks')).toBe('伏笔账本');
    expect(getContinuationModuleLabel('unknown')).toBe('unknown');
    expect(isContinuationWritableModule('webRefs')).toBe(true);
    expect(isContinuationWritableModule('userRequirements')).toBe(false);
    expect(CONTINUATION_CONTEXT_SOURCE_LABELS.customRules).toBe('自定义规则');
    expect(CONTINUATION_CONTEXT_SOURCE_PRIORITY.customRules).toBeGreaterThan(
      CONTINUATION_CONTEXT_SOURCE_PRIORITY.worldbook,
    );
  });

  it('collects, filters and labels every material source', () => {
    const collection = collectContinuationMaterials({
      sources: {
        chatHistory: [
          { index: 0, role: 'user', content: '你好' },
          { index: 1, role: 'assistant', speaker: '旁白', content: '夜色渐深' },
          { index: 2, role: 'system', content: '系统提示' },
          { index: 3, role: 'assistant', content: '隐藏内容', hidden: true },
          { index: 4, role: 'assistant', content: '   ' },
          { index: 5, role: 'tool', content: '工具调用' },
        ],
        tables: [
          { name: '角色表', headers: ['row_id', '名称'], rows: [['r1', '林'], ['r2', '苏']], note: '当前角色' },
          { name: '空表', headers: [], rows: [] },
        ],
        worldbook: [
          { uid: 2, title: '条目B', content: '世界B', order: 2 },
          { uid: 1, title: '条目A', content: '世界A', order: 1, keywords: ['甲'] },
          { uid: 3, title: '关闭条目', content: '不可见', enabled: false },
          { uid: 4, title: '空条目', content: '  ' },
        ],
        characterCard: {
          name: '林',
          description: '主角',
          personality: '冷静',
          scenario: '雨夜',
          firstMessage: '你来了',
          mesExample: '',
          systemPrompt: '保持克制',
        },
        plotNotes: [
          { id: 'n1', title: '序章纪要', content: '故事开始' },
          { title: '空纪要', content: ' ' },
        ],
        customRules: [{ start: '<rule>', end: '</rule>' }],
      },
    });

    const byId = new Map(collection.entries.map(entry => [entry.id, entry]));
    expect(collection.entries.map(entry => entry.id)).toEqual([
      'chat:0',
      'chat:1',
      'table:角色表',
      'worldbook:1',
      'worldbook:2',
      'character-card',
      'plot-note:n1',
      'custom-rules',
    ]);
    expect(byId.get('chat:0')?.title).toBe('用户 #0');
    expect(byId.get('chat:0')?.content).toBe('你好');
    expect(byId.get('chat:1')?.title).toBe('旁白 #1');
    expect(byId.get('chat:1')?.content).toBe('夜色渐深');
    const table = byId.get('table:角色表');
    expect(table?.content).toBe('当前角色\nrow_id | 名称\nr1 | 林\nr2 | 苏');
    expect(table?.metadata).toEqual({ rowCount: 2 });
    expect(byId.get('worldbook:1')?.title).toBe('条目A');
    expect(byId.get('worldbook:1')?.content).toBe('世界A');
    expect(byId.get('worldbook:1')?.metadata).toEqual({ uid: '1', keywords: ['甲'] });
    const card = byId.get('character-card');
    expect(card?.title).toBe('林');
    expect(card?.content).toContain('【系统提示词】\n保持克制');
    expect(card?.content).toContain('【角色描述】\n主角');
    expect(card?.content).toContain('【开场白】\n你来了');
    expect(card?.content).not.toContain('【对话示例】');
    expect(byId.get('plot-note:n1')?.content).toBe('故事开始');
    expect(byId.get('custom-rules')?.content).toBe('- <rule> … </rule>');
    expect(collection.entries.every(entry => entry.included)).toBe(true);
    expect(collection.includedTokens).toBe(collection.totalTokens);
    expect(collection.totalTokens).toBe(collection.entries.reduce((sum, entry) => sum + entry.tokens, 0));
    expect(collection.droppedSources).toEqual([]);
  });

  it('honors chat inclusion flags and maxChatMessages', () => {
    const messages = [
      { index: 0, role: 'user', content: '用户一' },
      { index: 1, role: 'system', content: '系统一' },
      { index: 2, role: 'assistant', content: '助手一' },
      { index: 3, role: 'assistant', content: '隐藏一', hidden: true },
      { index: 4, role: 'assistant', content: '助手二' },
    ];
    const includeAll = collectContinuationMaterials({
      sources: { chatHistory: messages },
      options: { includeSystemMessages: true, includeHiddenMessages: true },
    });
    expect(includeAll.entries.map(entry => entry.id)).toEqual(['chat:0', 'chat:1', 'chat:2', 'chat:3', 'chat:4']);

    const noUser = collectContinuationMaterials({
      sources: { chatHistory: messages },
      options: { includeUserMessages: false },
    });
    expect(noUser.entries.map(entry => entry.id)).toEqual(['chat:2', 'chat:4']);

    const lastTwo = collectContinuationMaterials({
      sources: { chatHistory: messages },
      options: { maxChatMessages: 2 },
    });
    expect(lastTwo.entries.map(entry => entry.id)).toEqual(['chat:2', 'chat:4']);
  });

  it('supports string plot notes / custom rules and skips empty character cards', () => {
    const notes = collectContinuationMaterials({
      sources: { plotNotes: '  前情提要  ', customRules: '总规则' },
    });
    expect(notes.entries.map(entry => [entry.id, entry.title, entry.content])).toEqual([
      ['plot-notes', '剧情纪要', '前情提要'],
      ['custom-rules', '自定义规则', '总规则'],
    ]);
    expect(collectContinuationMaterials({ sources: { characterCard: { name: '空' } } }).entries).toEqual([]);
    expect(collectContinuationMaterials({ sources: { plotNotes: '  ', customRules: [] } }).entries).toEqual([]);
  });

  it('deduplicates source heading and title when they are identical', () => {
    const formatted = formatContinuationMaterials(
      collectContinuationMaterials({ sources: { plotNotes: '前情提要' } }),
    );
    expect(formatted).toBe('【剧情纪要】\n前情提要');
  });
});

// ─── Materials: context filters & budgets ───────────────────────────────────

describe('continuation materials — filters and token budgets', () => {
  it('applies legacy last-boundary extract and boundary removal exclude rules', () => {
    const source = '<a>first</a> mid <b>one</b> tail <b>two</b>';
    expect(
      applyContinuationMaterialFilters(source, {
        extractRules: [{ start: '<b>', end: '</b>' }],
      }),
    ).toBe('<b>two</b>');
    expect(
      applyContinuationMaterialFilters(source, {
        extractRules: [
          { start: '<a>', end: '</a>' },
          { start: '<b>', end: '</b>' },
        ],
      }),
    ).toBe('<a>first</a>\n\n<b>two</b>');
    expect(
      applyContinuationMaterialFilters('<x>drop1</x> keep <x>drop2</x>', {
        excludeRules: [{ start: '<x>', end: '</x>' }],
      }),
    ).toBe('keep');
    // Unmatched extract rules keep the original text, matching legacy behaviour.
    expect(
      applyContinuationMaterialFilters('plain text', {
        extractRules: [{ start: '<none>', end: '</none>' }],
      }),
    ).toBe('plain text');
    expect(applyContinuationMaterialFilters('   ', { excludeRules: [{ start: '<a>', end: '</a>' }] })).toBe('');
    expect(applyContinuationMaterialFilters('abc', { excludeRules: [{ start: '', end: '' }] })).toBe('abc');
  });

  it('filters collected source content and marks emptied entries as filtered', () => {
    const collection = collectContinuationMaterials({
      sources: {
        chatHistory: [
          { index: 0, role: 'assistant', content: '<keep>保留</keep><drop>删除</drop>' },
          { index: 1, role: 'assistant', content: '<drop>全删</drop>' },
        ],
      },
      filters: { excludeRules: [{ start: '<drop>', end: '</drop>' }] },
    });
    expect(collection.entries[0].content).toBe('<keep>保留</keep>');
    expect(collection.entries[0].included).toBe(true);
    expect(collection.entries[1].content).toBe('');
    expect(collection.entries[1].included).toBe(false);
    expect(collection.entries[1].excludedReason).toBe('filtered');
    expect(collection.includedTokens).toBe(collection.entries[0].tokens);
    expect(collection.totalTokens).toBe(collection.entries[0].tokens);
    expect(formatContinuationMaterials(collection)).toBe('【最近对话 · 助手 #0】\n<keep>保留</keep>');
    expect(collection.droppedSources).toEqual(['chatHistory']);
  });

  it('admits entries by priority and truncates or skips overflow entries', () => {
    const estimator = (text: string) => text.length;
    const sources = {
      customRules: '1234',
      characterCard: { name: '卡', description: '12345678' },
      chatHistory: [{ index: 0, role: 'assistant', content: 'abcd' }],
      worldbook: [{ title: '书', content: 'wxyz' }],
    };
    // customRules(4, p100) + characterCard(8+label, p90) + chat(4, p80) + worldbook(4, p50)
    const collection = collectContinuationMaterials(
      {
        sources,
        tokenBudget: 11,
        options: { estimateTokens: estimator, truncateOnOverflow: false },
      },
    );
    const bySource = (source: string) => collection.entries.find(entry => entry.source === source);
    expect(bySource('customRules')?.included).toBe(true);
    expect(bySource('tableSnapshot')).toBeUndefined();
    expect(bySource('chatHistory')?.included).toBe(true);
    // character card content is larger than the remaining budget and is skipped without truncation.
    expect(bySource('characterCard')?.included).toBe(false);
    expect(bySource('characterCard')?.excludedReason).toBe('budget');
    expect(bySource('worldbook')?.included).toBe(false);
    expect(bySource('worldbook')?.excludedReason).toBe('budget');
    expect(collection.includedTokens).toBeLessThanOrEqual(16);
    expect(collection.totalTokens).toBe(
      collection.entries.reduce((sum, entry) => sum + entry.tokens, 0),
    );
    expect(collection.droppedSources).toEqual(expect.arrayContaining(['characterCard', 'worldbook']));

    const truncated = collectContinuationMaterials({
      sources: { worldbook: [{ title: '书', content: 'a'.repeat(80) }] },
      tokenBudget: 4,
      options: { truncateOnOverflow: true },
    });
    const entry = truncated.entries[0];
    expect(entry.included).toBe(true);
    expect(entry.truncated).toBe(true);
    expect(entry.tokens).toBeLessThanOrEqual(4);
    expect(entry.content.length).toBeLessThan(80);
    expect(entry.content.length).toBeGreaterThan(0);
  });

  it('treats missing, zero or negative budgets as unlimited', () => {
    const baseEntry = {
      source: 'worldbook' as const,
      id: 'w',
      title: 'W',
      content: '世界',
      tokens: 0,
      priority: 50,
      included: true,
    };
    for (const budget of [undefined, null, 0, -5, Number.NaN]) {
      const result = applyContinuationMaterialBudget([baseEntry], budget);
      expect(result.entries[0].included).toBe(true);
      expect(result.includedTokens).toBe(result.totalTokens);
    }
    const limited = applyContinuationMaterialBudget([baseEntry, { ...baseEntry, id: 'w2', priority: 10 }], 1, {
      estimateTokens: () => 1,
    });
    expect(limited.entries.map(entry => entry.included)).toEqual([true, false]);
    expect(limited.entries[1].excludedReason).toBe('budget');
  });

  it('returns a cloned entry list and drops filtered entries from budget candidates', () => {
    const entries = [
      { source: 'chatHistory' as const, id: 'c1', title: 'C1', content: '', tokens: 0, priority: 80, included: true, excludedReason: 'filtered' as const },
      { source: 'worldbook' as const, id: 'w1', title: 'W1', content: 'abcd', tokens: 0, priority: 50, included: true },
    ];
    const result = applyContinuationMaterialBudget(entries, 1, { estimateTokens: text => text.length });
    expect(result.entries[0].included).toBe(false);
    expect(result.entries[0].excludedReason).toBe('filtered');
    expect(result.entries[1].included).toBe(true);
    expect(entries[0].excludedReason).toBe('filtered');
  });

  it('merges service defaults with request options in ContinuationMaterialsService', () => {
    const service = new ContinuationMaterialsService({
      estimateTokens: (text: string) => text.length,
      sourceLabels: { worldbook: '设定书' },
      moduleLabels: { hooks: '自定义伏笔' },
      priorities: { worldbook: 999 },
    });
    expect(service.getModuleLabel('hooks')).toBe('自定义伏笔');
    expect(service.getSourceLabel('worldbook')).toBe('设定书');
    expect(service.getSourceLabel('chatHistory')).toBe('最近对话');
    const { collection, text } = service.collectAndFormat({
      sources: {
        worldbook: [{ title: '书', content: '世界' }],
        chatHistory: [{ index: 0, role: 'assistant', content: '一二三四五' }],
      },
      tokenBudget: 2,
    });
    expect(collection.entries[0].source).toBe('chatHistory');
    expect(collection.entries[1].source).toBe('worldbook');
    expect(collection.entries.find(entry => entry.source === 'worldbook')?.included).toBe(true);
    expect(text).toContain('【设定书 · 书】');
    expect(collection.includedTokens).toBeLessThanOrEqual(2);
  });
});

// ─── Materials: module completion & module materials ────────────────────────

describe('continuation materials — module completion and module materials', () => {
  it('computes completion state from pending fixes, legacy completion records and module presence', () => {
    const input = {
      modules: {
        hooks: [makeItem('hooks', 'h1', '伏笔一', '内容一')],
        infoGap: [],
        constraints: [makeItem('constraints', 'c1', '约束一', '内容二')],
        storyArc: [makeItem('storyArc', 's1', '总纲', '内容三')],
        chronology: [],
        webRefs: [makeItem('webRefs', 'w1', '百科', '内容四')],
        userRequirements: ['保持文风'],
      },
      materialCompletion: {
        state: 'partial',
        modules: {
          hooks: 'complete_no_change',
          constraints: 'partial',
          storyArc: 'complete_changed',
          webRefs: 'legacy_unknown',
        },
      },
      pendingFixes: [
        makeFix('hooks', { completion: 'partial', attempts: 2 }),
        makeFix('infoGap', { completion: 'failed', attempts: 3 }),
      ],
    };
    const completions = computeContinuationModuleCompletions(input);
    const byModule = new Map(completions.map(item => [item.module, item]));

    expect(completions.map(item => item.module)).toEqual([
      'hooks',
      'infoGap',
      'constraints',
      'storyArc',
      'chronology',
      'webRefs',
      'userRequirements',
    ]);
    // Pending fix overrides the legacy material completion record.
    expect(byModule.get('hooks')).toMatchObject({
      label: '伏笔账本',
      state: 'partial',
      itemCount: 1,
      pendingFixCount: 1,
      attempts: 2,
    });
    expect(byModule.get('infoGap')).toMatchObject({ state: 'failed', pendingFixCount: 1, attempts: 3 });
    expect(byModule.get('constraints')?.state).toBe('partial');
    expect(byModule.get('storyArc')?.state).toBe('complete');
    expect(byModule.get('chronology')?.state).toBe('complete');
    expect(byModule.get('webRefs')?.state).toBe('legacy_unknown');
    expect(byModule.get('userRequirements')).toMatchObject({
      label: '用户要求',
      state: 'complete',
      itemCount: 0,
      pendingFixCount: 0,
    });
    expect(byModule.get('hooks')?.tokens).toBeGreaterThan(0);
  });

  it('distinguishes missing modules from legacy-unknown snapshots', () => {
    const partial = computeContinuationModuleCompletions({
      modules: { hooks: [] },
    });
    expect(partial.find(item => item.module === 'hooks')?.state).toBe('complete');
    expect(partial.find(item => item.module === 'infoGap')?.state).toBe('missing');
    expect(partial.find(item => item.module === 'storyArc')?.state).toBe('missing');

    const legacy = computeContinuationModuleCompletions({
      materialCompletion: { state: 'legacy_unknown', modules: {} },
      pendingFixes: [],
    });
    expect(legacy.every(item => item.state === 'legacy_unknown')).toBe(true);
    expect(computeContinuationModuleCompletions({}).every(item => item.state === 'legacy_unknown')).toBe(true);

    const recordMissing = computeContinuationModuleCompletions({
      materialCompletion: { state: 'partial', modules: { constraints: 'failed' } },
    });
    expect(recordMissing.find(item => item.module === 'constraints')?.state).toBe('failed');
    expect(recordMissing.find(item => item.module === 'hooks')?.state).toBe('missing');
  });

  it('collects module materials and formats sections with optional completion suffixes', () => {
    const input = {
      modules: {
        hooks: [
          makeItem('hooks', 'h1', '伏笔甲', '埋设于第一章'),
          { module: 'hooks' as const, id: 'h2', title: '', content: '', data: { summary: '结构化条目' } },
          makeItem('hooks', 'h3', '空条目', '   '),
        ],
        storyArc: [makeItem('storyArc', 's1', '总纲', '主线方向')],
      },
      pendingFixes: [makeFix('hooks', { completion: 'partial', attempts: 1 })],
    };
    const materials = collectContinuationModuleMaterials(input);
    const hooks = materials.find(item => item.module === 'hooks')!;
    expect(hooks.label).toBe('伏笔账本');
    expect(hooks.entries).toHaveLength(3);
    expect(hooks.entries[1].title).toBe('h2');
    expect(hooks.entries[1].content).toContain('结构化条目');
    expect(hooks.entries[2].content).toBe('');
    expect(hooks.content).toBe('- 伏笔甲：埋设于第一章\n- h2：{\n  "summary": "结构化条目"\n}');
    expect(hooks.tokens).toBe(hooks.entries.reduce((sum, entry) => sum + entry.tokens, 0));
    expect(hooks.completion.state).toBe('partial');

    const formatted = formatContinuationModuleMaterials(materials);
    expect(formatted).toBe(
      '【伏笔账本】\n- 伏笔甲：埋设于第一章\n- h2：{\n  "summary": "结构化条目"\n}\n\n【故事总纲】\n- 总纲：主线方向',
    );
    const withCompletion = formatContinuationModuleMaterials(materials, {
      includeCompletion: true,
      includeEmpty: true,
    });
    expect(withCompletion).toContain('【伏笔账本】（部分完成）');
    expect(withCompletion).toContain('【认知与信息差】（缺失）');
    expect(CONTINUATION_MODULE_COMPLETION_LABELS.failed).toBe('失败');

    const service = new ContinuationMaterialsService();
    const viaService = service.collectModules({ modules: { storyArc: [makeItem('storyArc', 's1', '总纲', '主线')] } });
    expect(service.formatModules(viaService)).toBe('【故事总纲】\n- 总纲：主线');
  });
});

// ─── Session lifecycle & pending fix cards ──────────────────────────────────

describe('continuation session — lifecycle, drafts and stages', () => {
  it('starts a task with a draft and requires a non-empty origin instruction', () => {
    const { session } = makeSession();
    expect(() => session.startTask({ originInstruction: '   ' })).toThrow('续写任务需要非空的初始要求。');
    expect(session.getTaskId()).toBeNull();

    const settings = makeSettings();
    const taskId = session.startTask({ originInstruction: '继续雨夜对峙', settings });
    expect(taskId).toBe('task-1');
    expect(session.isEnabled()).toBe(true);
    expect(session.getStatus()).toBe('drafting');
    expect(session.getOriginInstruction()).toBe('继续雨夜对峙');
    const draft = session.getDraft();
    expect(draft).toMatchObject({
      taskId: 'task-1',
      stageNumber: 1,
      originInstruction: '继续雨夜对峙',
      outline: null,
      text: '',
      planningCompleted: false,
      draftingCompleted: false,
      finalReviewCompleted: false,
    });
    expect(session.getSettings()).toEqual(settings);

    const state = session.captureState();
    expect(state).toMatchObject({
      enabled: true,
      chatIdentity: 'chat-1',
      taskId: 'task-1',
      status: 'drafting',
      stageNumber: 1,
      completedTurns: 0,
      totalTurns: null,
      running: false,
      awaitingHost: false,
      stopReason: null,
      lastError: null,
    });
  });

  it('mutates drafts immutably through the public getter', () => {
    const { session } = makeSession();
    session.startTask({ originInstruction: '开始' });
    const outline = makeOutline();
    const saved = session.saveDraft({
      outline,
      text: '初稿',
      planningCompleted: true,
      stageNumber: 2,
    });
    expect(saved.planningCompleted).toBe(true);
    expect(saved.draftingCompleted).toBe(false);
    expect(saved.outline?.title).toBe('山雨欲来');
    // Mutating the returned outline must not alter the session state.
    saved.outline!.title = '篡改';
    saved.text = '篡改';
    expect(session.getDraft()?.outline?.title).toBe('山雨欲来');
    expect(session.getDraft()?.text).toBe('初稿');

    const clearedOutline = session.saveDraft({ outline: null });
    expect(clearedOutline.outline).toBeNull();
    session.clearDraft();
    expect(session.getDraft()).toBeNull();
  });

  it('manages stage creation, outline acceptance, revisions, progress and completion', () => {
    const { session } = makeSession();
    session.startTask({ originInstruction: '开始' });
    const outline = makeOutline();
    const created = session.createStage({ outline, status: 'awaiting_review' });
    expect(created.stageId).toBe('stage-2');
    expect(created.stageNumber).toBe(1);
    expect(created.status).toBe('awaiting_review');
    expect(created.revisions).toHaveLength(1);
    expect(created.revisions[0]).toMatchObject({
      revision: 1,
      reason: 'initial',
      replanInstruction: '',
      frozen: false,
    });
    expect(created.activeRevision).toBe(1);
    expect(session.getActiveStage()?.stageId).toBe(created.stageId);
    expect(session.getStageByNumber(1)?.stageId).toBe(created.stageId);

    const acceptedOutline = makeOutline();
    acceptedOutline.title = '覆盖后的阶段';
    const accepted = session.acceptStageOutline(created.stageId, acceptedOutline);
    expect(accepted?.status).toBe('running');
    expect(accepted?.revisions).toHaveLength(1);
    expect(accepted?.revisions[0].outline.title).toBe('覆盖后的阶段');

    const replannedOutline = makeOutline();
    replannedOutline.title = '重规划阶段';
    replannedOutline.nodes.push({
      id: 'node-2',
      title: '第二节点',
      goal: '收束',
      suggestedTurns: 1,
      turns: [{ id: 'node-2-turn-1', goal: '尾声', pacing: 'cooldown' }],
    });
    replannedOutline.totalTurns = 3;
    const replanned = session.replaceStageOutline(created.stageId, replannedOutline, {
      reason: 'manual_replan',
      replanInstruction: '加快节奏',
      resetProgress: true,
      status: 'awaiting_review',
    });
    expect(replanned?.activeRevision).toBe(2);
    expect(replanned?.revisions).toHaveLength(2);
    expect(replanned?.revisions[1]).toMatchObject({
      revision: 2,
      reason: 'manual_replan',
      replanInstruction: '加快节奏',
    });
    expect(replanned?.activeNodeIndex).toBe(0);
    expect(replanned?.status).toBe('awaiting_review');

    session.updateStageProgress(created.stageId, { completedTurns: 1, activeNodeIndex: 1 });
    session.setStageStatus(created.stageId, 'running');
    const completed = session.completeStage(created.stageId);
    expect(completed).toMatchObject({
      status: 'completed',
      completedTurns: 3,
      activeNodeIndex: 1,
      activeTurnIndex: 0,
    });
    expect(session.getRunStageCount()).toBe(1);
    // Second stage numbering continues from the existing stage list.
    const second = session.createStage({ outline: makeOutline(), status: 'planning' });
    expect(second.stageNumber).toBe(2);
    expect(session.getStageByNumber(2)?.stageId).toBe(second.stageId);
    expect(session.getStage('missing')).toBeNull();
  });

  it('tracks prepared and pending host turns in session state', () => {
    const { session } = makeSession();
    session.startTask({ originInstruction: '开始' });
    const outline = makeOutline();
    const stage = session.createStage({ outline, status: 'running' });
    session.setActiveStage(stage.stageId);
    session.markRunning();
    const identity = {
      chatIdentity: 'chat-1',
      taskId: 'task-1',
      stageId: stage.stageId,
      revision: 1,
      nodeId: 'node-1',
      turnId: 'node-1-turn-1',
      attemptId: 'attempt-1',
    };
    session.setPreparedTurn({ instruction: '写下一轮', identity });
    let state = session.captureState();
    expect(state.running).toBe(true);
    expect(state.awaitingHost).toBe(true);
    expect(state.stageNumber).toBe(1);
    expect(state.totalTurns).toBe(2);

    session.setPreparedTurn(null);
    session.setPendingHostTurn({
      identity,
      capture: {
        capturedAt: 123,
        capturedChatLength: 4,
        capturedAiFloorCount: 2,
        generationSeq: null,
      },
      retryCount: 0,
      status: 'awaiting_generation',
    });
    state = session.captureState();
    expect(state.awaitingHost).toBe(true);

    const pending = session.getPendingHostTurn();
    pending!.status = 'exhausted';
    expect(session.getPendingHostTurn()?.status).toBe('awaiting_generation');
    session.setPendingHostTurn({ ...pending!, status: 'exhausted' });
    expect(session.captureState().awaitingHost).toBe(false);
  });

  it('records task lifecycle markers and clears terminal handles', () => {
    const { session } = makeSession();
    session.startTask({ originInstruction: '开始' });
    session.markAwaitingOutlineReview();
    expect(session.getStatus()).toBe('awaiting_outline_review');
    session.markStoppingAfterInflight();
    expect(session.getStatus()).toBe('stopping_after_inflight');
    expect(session.captureState().running).toBe(true);

    const error = {
      code: 'CONTINUATION_AI_CALL_FAILED',
      message: '失败',
      phase: 'outline_call' as const,
      retryable: true,
    };
    session.markPaused({ stopReason: 'manual', error });
    expect(session.captureState()).toMatchObject({
      status: 'paused',
      stopReason: 'manual',
      lastError: error,
      running: false,
    });
    session.markFailed(error, 'outline_validation_failed');
    expect(session.getStatus()).toBe('failed');
    expect(session.captureState().stopReason).toBe('outline_validation_failed');

    const identity = {
      chatIdentity: 'chat-1',
      taskId: 'task-1',
      stageId: 'stage',
      revision: 1,
      nodeId: 'node',
      turnId: 'turn',
      attemptId: 'attempt',
    };
    session.setPreparedTurn({ instruction: '写', identity });
    session.markCompleted();
    expect(session.captureState()).toMatchObject({
      status: 'completed',
      stopReason: 'completed',
      lastError: null,
      awaitingHost: false,
    });
    expect(session.getPreparedTurn()).toBeNull();

    session.markAbandoned();
    expect(session.getStatus()).toBe('abandoned');
    expect(session.captureState().stopReason).toBe('manual');

    session.setDeadline(999);
    expect(session.captureState().deadlineAt).toBe(999);
    session.setStageBudgetBaseCount(4);
    expect(session.exportSnapshot().stageBudgetBaseCount).toBe(4);
  });

  it('resets state when switching chats', () => {
    const { session } = makeSession();
    session.startTask({ originInstruction: '开始' });
    session.saveDraft({ text: '草稿' });
    session.setPendingFixes([makeFix('hooks')]);
    session.setChatIdentity('chat-1');
    expect(session.getTaskId()).toBe('task-1');

    session.switchChat('chat-2');
    expect(session.getChatIdentity()).toBe('chat-2');
    expect(session.isEnabled()).toBe(false);
    expect(session.getTaskId()).toBeNull();
    expect(session.getDraft()).toBeNull();
    expect(session.getPendingFixCards()).toEqual([]);
    expect(session.captureState()).toMatchObject({
      enabled: false,
      chatIdentity: 'chat-2',
      status: null,
      stageNumber: null,
      stopReason: null,
    });
  });
});

describe('continuation session — pending fix cards and snapshots', () => {
  it('formats pending fix cards with legacy detail and meta fields', () => {
    const fix = makeFix('hooks', {
      agentName: 'arc-architect',
      violations: [
        { path: 'a', message: '缺少 stageNumbers' },
        { path: 'b', message: '' },
        { path: 'c', message: 'targetStageRange 非法' },
      ],
      attempts: 2,
      firstFailedAtIndex: 7,
      lastError: '校验失败',
      completion: 'failed',
    });
    expect(buildPendingFixCard(fix)).toEqual({
      module: 'hooks',
      title: '伏笔账本',
      attempts: 2,
      detail: '缺少 stageNumbers；targetStageRange 非法',
      meta: 'arc-architect · 第 2 次 · 自楼层 7 · 校验失败',
    });
    expect(
      buildPendingFixCard(makeFix('infoGap', { agentName: '', violations: [], lastError: '字段缺失' })),
    ).toEqual({
      module: 'infoGap',
      title: '认知与信息差',
      attempts: 1,
      detail: '字段缺失',
      meta: '未记录角色 · 第 1 次 · 自楼层 3 · 字段缺失',
    });
    expect(buildPendingFixCards([fix])).toHaveLength(1);
    expect(buildPendingFixCards(null)).toEqual([]);
  });

  it('registers, accumulates, applies, dismisses and retries pending fix cards', () => {
    const { session } = makeSession();
    session.startTask({ originInstruction: '开始' });
    session.setPendingFixes([
      makeFix('hooks', { attempts: 2, rangeStartIndex: 1, rangeEndIndex: 2 }),
      makeFix('webRefs', { rangeStartIndex: 0, rangeEndIndex: 0 }),
    ]);
    expect(session.getPendingFixCards()).toHaveLength(2);
    expect(session.getPendingFixEntries().every(entry => entry.state === 'pending')).toBe(true);

    // Re-registering the same module + range accumulates attempts and updates the card.
    const [updated] = session.registerPendingFixes([
      makeFix('hooks', {
        attempts: 1,
        rangeStartIndex: 1,
        rangeEndIndex: 2,
        violations: [{ path: '', message: '新错误' }],
        lastError: '新错误',
      }),
      makeFix('constraints', { attempts: 1 }),
    ]);
    expect(updated.fix.attempts).toBe(3);
    expect(updated.card.detail).toBe('新错误');
    expect(session.getPendingFixCards()).toHaveLength(3);
    const hooksCard = session.getPendingFixCards().find(card => card.module === 'hooks');
    expect(hooksCard?.attempts).toBe(3);

    const applied = session.applyPendingFixCard('hooks', 1);
    expect(applied?.module).toBe('hooks');
    expect(applied?.attempts).toBe(3);
    expect(session.getPendingFixCards().map(card => card.module)).toEqual(['webRefs', 'constraints']);
    expect(session.applyPendingFixCard('hooks', 1)).toBeNull();
    expect(session.getPendingFixEntries().find(entry => entry.module === 'hooks')?.state).toBe('applied');

    const dismissed = session.dismissPendingFixCard('webRefs');
    expect(dismissed?.module).toBe('webRefs');
    expect(session.getPendingFixCards().map(card => card.module)).toEqual(['constraints']);
    expect(session.dismissPendingFixCard('webRefs')).toBeNull();

    const retried = session.retryPendingFixCard('constraints');
    expect(retried?.attempts).toBe(2);
    expect(session.getPendingFixCards()[0]).toMatchObject({ module: 'constraints', attempts: 2 });
    expect(session.retryPendingFixCard('storyArc')).toBeNull();

    // Re-registering a resolved module/range revives it as pending.
    const revived = session.registerPendingFixes([makeFix('webRefs', { attempts: 1 })])[0];
    expect(revived.state).toBe('pending');
    expect(session.getPendingFixCards().map(card => card.module)).toEqual(['webRefs', 'constraints']);

    session.setPendingFixes([makeFix('storyArc')]);
    expect(session.getPendingFixEntries()).toHaveLength(1);
    session.clearPendingFixes();
    expect(session.getPendingFixCards()).toEqual([]);
  });

  it('exports and restores a full session snapshot', () => {
    const { session } = makeSession();
    const settings = makeSettings({ outlinePreview: true });
    session.startTask({ originInstruction: '完整快照', settings });
    const outline = makeOutline();
    session.saveDraft({ outline, text: '草稿正文', planningCompleted: true, draftingCompleted: true });
    const stage = session.createStage({ outline, status: 'running' });
    session.setActiveStage(stage.stageId);
    session.markRunning();
    session.setDeadline(123456);
    session.setFinalReview({
      ran: true,
      approved: false,
      summary: '需要修正',
      issues: [{ severity: 'warning', message: '节奏偏快' }],
    });
    session.setPendingHostTurn({
      identity: {
        chatIdentity: 'chat-1',
        taskId: 'task-1',
        stageId: stage.stageId,
        revision: 1,
        nodeId: 'node-1',
        turnId: 'node-1-turn-1',
        attemptId: 'attempt-1',
      },
      capture: { capturedAt: 1, capturedChatLength: 2, capturedAiFloorCount: 1, generationSeq: null },
      retryCount: 0,
      status: 'awaiting_generation',
    });
    session.setPendingFixes([makeFix('hooks', { attempts: 2 })]);

    const snapshot = session.exportSnapshot();
    expect(snapshot.version).toBe(CONTINUATION_SESSION_SNAPSHOT_VERSION);
    expect(snapshot.pendingFixes).toHaveLength(1);
    const serialized = JSON.parse(JSON.stringify(snapshot)) as ContinuationSessionSnapshot;

    const restored = new ContinuationSessionService().restoreSnapshot(serialized);
    expect(restored).toEqual(snapshot);
    const { session: fresh } = makeSession();
    fresh.restoreSnapshot(serialized);
    expect(fresh.exportSnapshot()).toEqual(snapshot);
    expect(fresh.getPendingFixCards()).toHaveLength(1);
    expect(fresh.getPendingFixCards()[0].attempts).toBe(2);
    expect(fresh.captureState().status).toBe('running');
    // Restored cards stay operable.
    expect(fresh.retryPendingFixCard('hooks')?.attempts).toBe(3);
  });

  it('rejects malformed or incompatible snapshots', () => {
    const { session } = makeSession();
    expect(() => session.restoreSnapshot(null)).toThrow('续写会话快照格式无效。');
    expect(() => session.restoreSnapshot({ version: 2 })).toThrow('不支持的续写会话快照版本：2');
  });

  it('persists and restores snapshots through the storage port', async () => {
    const store = new Map<string, ContinuationSessionSnapshot>();
    const storage = {
      save: (snapshot: ContinuationSessionSnapshot) => {
        store.set(snapshot.chatIdentity, snapshot);
      },
      load: (chatIdentity: string) => store.get(chatIdentity) ?? null,
    };
    const sequence = createSequence();
    const source = new ContinuationSessionService({
      chatIdentity: 'chat-1',
      now: sequence.now,
      idFactory: sequence.idFactory,
      storage,
    });
    source.startTask({ originInstruction: '持久化任务' });
    source.saveDraft({ text: '阶段草稿', draftingCompleted: true });
    source.markPaused({ stopReason: 'manual', error: null });
    source.setPendingFixes([makeFix('storyArc')]);

    const persisted = await source.persist();
    expect(store.get('chat-1')).toBeDefined();
    expect(persisted).toEqual(source.exportSnapshot());

    const target = new ContinuationSessionService({ storage });
    expect(await target.restore()).toBe(false); // identity matches nothing yet
    expect(await target.restore('missing-chat')).toBe(false);
    expect(await target.restore('chat-1')).toBe(true);
    expect(target.exportSnapshot()).toEqual(source.exportSnapshot());
    expect(target.getPendingFixCards()).toHaveLength(1);

    const noStorage = new ContinuationSessionService();
    expect(await noStorage.restore('chat-1')).toBe(false);
    expect(await noStorage.persist()).toEqual(noStorage.exportSnapshot());
  });
});

// ─── Materials: estimator-aware budget truncation ──────────────────────────

describe('continuation materials — estimator-aware truncation', () => {
  it('truncates using the injected estimator so included tokens stay within budget', () => {
    const collection = collectContinuationMaterials({
      sources: { worldbook: [{ title: '书', content: 'a'.repeat(80) }] },
      tokenBudget: 4,
      options: { estimateTokens: text => text.length, truncateOnOverflow: true },
    });
    const entry = collection.entries[0];
    expect(entry.included).toBe(true);
    expect(entry.truncated).toBe(true);
    expect(entry.tokens).toBeLessThanOrEqual(4);
    expect(entry.content.length).toBeLessThanOrEqual(4);
    expect(collection.includedTokens).toBeLessThanOrEqual(4);
  });
});

// ─── Parsing: protocol JSON draft responses ────────────────────────────────

describe('continuation parsing — draft protocol responses', () => {
  it('rejects protocol JSON objects that omit a string draft', () => {
    const context = { agentName: 'main', now: 1 };
    expect(() => parseContinuationDraftResponse('{"pendingFixes":[]}', context)).toThrow('正文草稿为空。');
    expect(() => parseContinuationDraftResponse('{"draft":123}', context)).toThrow('正文草稿为空。');
    expect(parseContinuationDraftResponse('{"draft":"  正文  "}', context)).toEqual({
      draftText: '正文',
      pendingFixes: [],
    });
  });
});

// ─── Runtime: multi-stage budget, pause/resume/abort ───────────────────────

describe('continuation runtime — multi-stage runs, pause/resume/abort', () => {
  it('completes an automatic multi-stage run under the default per-agent budget', async () => {
    const { runtime, ai, session } = createRuntimeFixture({
      planning: () => makeResponse(validOutlineJson()),
      drafting: () => makeResponse(JSON.stringify({ draft: '阶段正文' })),
    });
    const settings = makeSettings();
    const result = await runtime.run({ originInstruction: '写三阶段', settings, stages: 3 });

    expect(result.ok).toBe(true);
    expect(result.status).toBe('completed');
    expect(result.stages).toHaveLength(3);
    expect(result.stages.every(stage => stage.status === 'completed')).toBe(true);
    expect(result.budget.iterations).toBe(6);
    expect(result.budget.exhaustedReason).toBeNull();
    expect(ai.phaseCounts).toEqual({ planning: 3, drafting: 3, final_review: 0 });
    expect(session.getStages()).toHaveLength(3);
    expect(session.getRunStageCount()).toBe(3);
    expect(result.stages.map(stage => stage.draftText)).toEqual(['阶段正文', '阶段正文', '阶段正文']);
  });

  it('applies a resume preset outline to the next stage instead of re-planning', async () => {
    const { runtime, ai, session } = createRuntimeFixture({
      planning: () => makeResponse(validOutlineJson()),
      drafting: () => makeResponse('正文一'),
    });
    const settings = makeSettings();
    const first = await runtime.run({ originInstruction: '开始', settings, stages: 1 });
    expect(first.ok).toBe(true);
    const planningCallsBefore = ai.phaseCounts.planning;

    const preset = normalizeStageOutline(validOutlinePayload({ title: '预设下一阶段' }));
    const resumed = await runtime.resume({ settings, stages: 1, outline: preset });

    expect(resumed.ok).toBe(true);
    expect(resumed.status).toBe('completed');
    expect(resumed.stages).toHaveLength(1);
    expect(ai.phaseCounts.planning).toBe(planningCallsBefore);
    expect(resumed.stages[0].outline?.title).toBe('预设下一阶段');
    expect(session.getStageByNumber(2)?.revisions[0].outline.title).toBe('预设下一阶段');
  });

  it('pauses an in-flight phase cleanly and resumes to completion', async () => {
    let draftingCalls = 0;
    const { runtime, session } = createRuntimeFixture({
      planning: () => makeResponse(validOutlineJson()),
      drafting: (request) => {
        draftingCalls += 1;
        if (draftingCalls > 1) return makeResponse('恢复后的正文');
        return new Promise<AiCompletionResponse>((_resolve, reject) => {
          request.signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
            { once: true },
          );
        });
      },
    });
    const settings = makeSettings();
    const runPromise = runtime.run({ originInstruction: '暂停测试', settings, stages: 1 });
    await waitFor(() => runtime.hasActiveRun() && draftingCalls === 1, 'drafting start');

    expect(runtime.pause()).toBe(true);
    const paused = await runPromise;
    expect(paused.paused).toBe(true);
    expect(paused.aborted).toBe(false);
    expect(paused.ok).toBe(true);
    expect(paused.status).toBe('paused');
    expect(session.getDraft()?.planningCompleted).toBe(true);
    expect(session.getDraft()?.draftingCompleted).toBe(false);

    const resumed = await runtime.resume({ settings, stages: 1 });
    expect(resumed.ok).toBe(true);
    expect(resumed.status).toBe('completed');
    expect(resumed.stages[0].status).toBe('completed');
    expect(session.getDraft()?.text).toBe('恢复后的正文');
    expect(draftingCalls).toBe(2);
  });

  it('marks an in-flight stage abandoned and session paused on abort', async () => {
    let draftingCalls = 0;
    const { runtime, session } = createRuntimeFixture({
      planning: () => makeResponse(validOutlineJson()),
      drafting: (request) => {
        draftingCalls += 1;
        return new Promise<AiCompletionResponse>((_resolve, reject) => {
          request.signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
            { once: true },
          );
        });
      },
    });
    const settings = makeSettings();
    const runPromise = runtime.run({ originInstruction: '中止测试', settings, stages: 1 });
    await waitFor(() => runtime.hasActiveRun() && draftingCalls === 1, 'aborting drafting');

    expect(runtime.abort()).toBe(true);
    const result = await runPromise;
    expect(result.aborted).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.status).toBe('paused');
    expect(result.stages[0].status).toBe('abandoned');
    expect(session.getStageByNumber(1)?.status).toBe('abandoned');
    expect(session.getStatus()).toBe('paused');
    expect(session.captureState().stopReason).toBe('manual');
  });
});
