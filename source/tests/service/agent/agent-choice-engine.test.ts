import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  callAI: vi.fn(),
  getEntries: vi.fn(),
  refreshSnapshot: vi.fn(),
  resolveScopeBooks: vi.fn(async () => [] as string[]),
  isRecallTask: vi.fn(() => false),
  settings: {
    agentChoiceSettings: {
      provider: 'custom',
      customUrl: 'http://127.0.0.1:8080/v1/systemone',
      customApiKey: '',
      customModel: 'local-choice',
      openrouterApiKey: '',
      openrouterModel: 'or-m',
      siliconflowApiKey: '',
      siliconflowModel: 'sf-m',
      aihubmixApiKey: '',
      aihubmixModel: 'ah-m',
      batchSize: 20,
      concurrency: 3,
      threshold: 3.5,
      taskCandidateLimit: 20,
      maxRetries: 1,
      requestTimeoutMs: 5000,
      totalTimeoutMs: 10000,
      maxRequestsPerRun: 16,
    },
  },
}));

vi.mock('../../../src/service/ai/api-call', () => ({
  callAIWithPreset_ACU: mocks.callAI,
  isRetryableAiRequestError_ACU: () => false,
}));
vi.mock('../../../src/service/ai/token-counter', () => ({
  countTextTokens_ACU: vi.fn(async () => 10),
}));
vi.mock('../../../src/data/gateways/worldbook-gateway', () => ({
  getLorebookEntries_ACU: mocks.getEntries,
}));
vi.mock('../../../src/service/agent/agent-worldbook-takeover', () => ({
  refreshPlotAgentWorldbookSnapshotFromWorldbooks_ACU: mocks.refreshSnapshot,
}));
vi.mock('../../../src/service/agent/agent-worldbook-config-meta', () => ({
  resolveAgentWorldbookScopeBookNames_ACU: mocks.resolveScopeBooks,
}));
vi.mock('../../../src/service/agent/agent-skillify-service', () => ({
  getWorldbookEntryKeywordsForSkillify_ACU: vi.fn((e: any) => Array.isArray(e?.keys) ? e.keys : []),
  isWorldbookEntrySkillifyCandidate_ACU: vi.fn((e: any) => !!e && e.enabled !== false),
}));
vi.mock('../../../src/service/decision-recall/decision-recall-plot-task', () => ({
  isDecisionRecallPlotTask_ACU: mocks.isRecallTask,
}));
vi.mock('../../../src/service/runtime/state-manager', () => ({
  settings_ACU: mocks.settings,
}));

import { runAgentChoiceDecision_ACU } from '../../../src/service/agent/agent-choice-engine';
import { runAgentDecisionForPlot_ACU } from '../../../src/service/agent/agent-decision-engine';
import { buildDefaultAgentWorldbookControl_ACU } from '../../../src/shared/defaults';
import { buildDefaultAgentChoiceSettings_ACU } from '../../../src/shared/agent-choice-defaults';

function makeEntries(count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    uid: idx,
    comment: `条目${idx}`,
    keys: [`key${idx}`],
    content: `正文${idx}`,
    enabled: true,
  }));
}

function makeChoiceResponse(answers: Record<string, any>, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify({ answers }),
    json: async () => ({ answers }),
  } as unknown as Response;
}

function makeControl(overrides: Record<string, any> = {}) {
  return {
    ...buildDefaultAgentWorldbookControl_ACU(),
    enabled: true,
    mode: 'agent' as const,
    decisionEngine: 'decision' as const,
    ...overrides,
  };
}

describe('agent-choice-engine & mutual exclusion routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isRecallTask.mockReturnValue(false);
    const entries = makeEntries(100);
    mocks.getEntries.mockResolvedValue(entries);
    mocks.refreshSnapshot.mockResolvedValue({
      active: true,
      selectionSignature: 'sig',
      createdAt: 1,
      books: { 书A: entries.map(e => ({ uid: e.uid, previousEnabled: true, takeoverStatus: 'applied' })) },
    });
  });

  it('routes strictly by decisionEngine and rejects unknown values with zero model calls', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      mocks.callAI.mockResolvedValueOnce(JSON.stringify({
        taskPlan: [],
        plotGreenlights: {},
        finalGenerationGreenlights: [{ index: 1, reason: 'llm' }],
        fallbackMode: false,
      }));
      const llmRes = await runAgentDecisionForPlot_ACU({
        plotSettings: {},
        agentWorldbookControl: makeControl({ decisionEngine: 'llm' }),
        userMessage: 'hi',
        sharedContext: {},
        enabledTasks: [],
        requireTaskPlan: false,
      });
      expect(llmRes.active).toBe(true);
      expect(mocks.callAI).toHaveBeenCalledTimes(1);
      expect(fetchSpy).not.toHaveBeenCalled();

      mocks.callAI.mockClear();
      fetchSpy.mockImplementation(async (_url: string, init: any) => {
        const body = JSON.parse(init.body);
        const answers = Object.fromEntries(Object.keys(body.questions).map(k => [k, { choice: '需要' }]));
        return makeChoiceResponse(answers);
      });
      const choiceRes = await runAgentDecisionForPlot_ACU({
        plotSettings: {},
        agentWorldbookControl: makeControl({ decisionEngine: 'decision' }),
        userMessage: 'hi',
        sharedContext: {},
        enabledTasks: [],
        requireTaskPlan: false,
      });
      expect(choiceRes.active).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(5);
      expect(mocks.callAI).not.toHaveBeenCalled();

      // 显式未知值：两端请求数严格为零
      mocks.callAI.mockClear();
      fetchSpy.mockClear();
      const invalidRes = await runAgentDecisionForPlot_ACU({
        plotSettings: {},
        agentWorldbookControl: makeControl({ decisionEngine: 'unknown_engine' as any }),
        userMessage: 'hi',
        sharedContext: {},
        enabledTasks: [],
        requireTaskPlan: false,
      });
      expect(invalidRes.active).toBe(false);
      expect(invalidRes.fallbackReason).toBe('invalid_decision_engine');
      expect(mocks.callAI).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('sequential mode sends 1+5+2=8 requests, picks distinct task entries, and skips recall-replaced tasks', async () => {
    const entries = makeEntries(100);
    entries[99] = { uid: 99, comment: '工匠规则', keys: ['工匠修复'], content: '工匠内容', enabled: true };
    mocks.getEntries.mockResolvedValue(entries);
    mocks.refreshSnapshot.mockResolvedValue({
      active: true,
      selectionSignature: 'sig',
      createdAt: 1,
      books: { 书A: entries.map(e => ({ uid: e.uid, previousEnabled: true, takeoverStatus: 'applied' })) },
    });

    const requests: any[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      const answers: Record<string, any> = {};
      for (const [key, q] of Object.entries<any>(body.questions)) {
        if (key.startsWith('t')) {
          answers[key] = { choice: q.instructions.includes('任务C') ? '跳过' : '执行' };
        } else {
          const isCraftsman = q.instructions.includes('工匠规则');
          const isTaskPurpose = body.state.includes('检查修复条件');
          answers[key] = { choice: isTaskPurpose && isCraftsman ? '必需' : '仅提及' };
        }
      }
      return makeChoiceResponse(answers);
    });

    const tasks = [
      { id: 'tA', name: '检查修复条件', stage: 1, order: 0, description: '工匠修复', triggerWhen: '需要修复时' },
      { id: 'tB', name: '常规任务B', stage: 1, order: 1, description: '任务B描述', triggerWhen: '触发B' },
      { id: 'tC', name: '任务C', stage: 1, order: 2, description: '任务C描述', triggerWhen: '触发C' },
    ];
    const { result, diagnostics } = await runAgentChoiceDecision_ACU({
      control: makeControl({ agentPlotExecutionMode: 'sequential' }),
      userMessage: '把断掉的银钥匙交给守门人',
      sharedContext: {},
      enabledTasks: tasks,
      executionMode: 'sequential',
      requireCompleteDecision: true,
    }, { fetch: fetchImpl, settings: { ...buildDefaultAgentChoiceSettings_ACU(), provider: 'custom', customUrl: 'http://127.0.0.1:8080/v1/systemone', customModel: 'local-m' } });

    expect(result.active).toBe(true);
    expect(diagnostics.totalRequests).toBe(8);
    expect(result.effectiveTasks.map(t => t.id)).toEqual(['tA', 'tB']);
    expect(result.finalGenerationGreenlights).toEqual([]);
    expect(result.plotGreenlights.tA).toEqual([expect.objectContaining({ bookName: '书A', uid: 99 })]);
    // 无鉴权自定义接口不携带 Authorization，且强制 redirect=error / credentials=omit
    const firstInit = fetchImpl.mock.calls[0][1];
    expect(firstInit.redirect).toBe('error');
    expect(firstInit.credentials).toBe('omit');
    expect(firstInit.headers.Authorization).toBeUndefined();

    // 纪要召回替换的任务不再发条目题
    mocks.isRecallTask.mockImplementation((task: any) => task.id === 'tB');
    fetchImpl.mockClear();
    const res2 = await runAgentChoiceDecision_ACU({
      control: makeControl({ agentPlotExecutionMode: 'sequential' }),
      userMessage: '把断掉的银钥匙交给守门人',
      sharedContext: {},
      enabledTasks: tasks,
      executionMode: 'sequential',
      requireCompleteDecision: true,
    }, { fetch: fetchImpl, settings: { ...buildDefaultAgentChoiceSettings_ACU(), provider: 'custom', customUrl: 'http://127.0.0.1:8080/v1/systemone', customModel: 'local-m' } });
    expect(res2.diagnostics.totalRequests).toBe(7);
  });

  it('retries only missing questions without overwriting answered ones, and treats empty json object as missing', async () => {
    const entries = makeEntries(3);
    mocks.getEntries.mockResolvedValue(entries);
    mocks.refreshSnapshot.mockResolvedValue({
      active: true,
      selectionSignature: 'sig',
      createdAt: 1,
      books: { 书A: entries.map(e => ({ uid: e.uid, previousEnabled: true, takeoverStatus: 'applied' })) },
    });

    const sentSizes: number[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      const keys = Object.keys(body.questions);
      sentSizes.push(keys.length);
      if (sentSizes.length === 1) {
        return makeChoiceResponse({ e1: { choice: '必需' }, e2: { choice: '无关' } });
      }
      return makeChoiceResponse({ e1: { choice: '需要' } });
    });

    const { result } = await runAgentChoiceDecision_ACU({
      control: makeControl(),
      userMessage: '测试漏答',
      sharedContext: {},
      enabledTasks: [],
      executionMode: 'concurrent',
      requireCompleteDecision: true,
    }, { fetch: fetchImpl, sleep: async () => undefined, settings: { ...buildDefaultAgentChoiceSettings_ACU(), provider: 'custom', customUrl: 'http://127.0.0.1:8080/v1/systemone', customModel: 'local-m', maxRetries: 1 } });

    expect(sentSizes).toEqual([3, 1]);
    expect(result.finalGenerationGreenlights.map(r => r.uid)).toEqual([0, 2]);
  });

  it('handles empty body, request budget exhaustion, fatal auth error, invalid dependency, and pending exclusion', async () => {
    const entries = [
      { uid: 0, comment: '正式', keys: ['a'], content: 'x', enabled: true },
      { uid: 1, comment: '待接管', keys: ['b'], content: 'y', enabled: true },
    ];
    mocks.getEntries.mockResolvedValue(entries);
    mocks.refreshSnapshot.mockResolvedValue({
      active: true,
      selectionSignature: 'sig',
      createdAt: 1,
      books: {
        书A: [
          { uid: 0, previousEnabled: true, takeoverStatus: 'applied' },
          { uid: 1, previousEnabled: true, takeoverStatus: 'pending' },
        ],
      },
    });
    const baseSettings = { ...buildDefaultAgentChoiceSettings_ACU(), provider: 'custom' as const, customUrl: 'http://127.0.0.1:8080/v1/systemone', customModel: 'm', maxRetries: 1 };

    // pending 被排除 + 空响应体重试后返回 empty_agent_response
    const emptyFetch = vi.fn(async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      expect(Object.keys(body.questions)).toEqual(['e1']);
      return { ok: true, status: 200, text: async () => '   ' } as unknown as Response;
    });
    const emptyRes = await runAgentChoiceDecision_ACU({
      control: makeControl(),
      userMessage: 'test',
      sharedContext: {},
      enabledTasks: [],
      executionMode: 'concurrent',
      requireCompleteDecision: true,
    }, { fetch: emptyFetch, sleep: async () => undefined, settings: baseSettings });
    expect(emptyRes.result.active).toBe(false);
    expect(emptyRes.result.fallbackReason).toBe('empty_agent_response');
    expect(emptyFetch).toHaveBeenCalledTimes(2);

    // 401 鉴权失败不重试且脱敏
    const authFetch = vi.fn(async () => ({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ error: { message: 'bad key secret-123' } }),
      json: async () => ({ error: { message: 'bad key secret-123' } }),
    }) as unknown as Response);
    await expect(runAgentChoiceDecision_ACU({
      control: makeControl(),
      userMessage: 'test',
      sharedContext: {},
      enabledTasks: [],
      executionMode: 'concurrent',
      requireCompleteDecision: true,
    }, { fetch: authFetch, settings: { ...baseSettings, customApiKey: 'secret-123' } })).rejects.toThrow('choice_http_401');
    expect(authFetch).toHaveBeenCalledTimes(1);

    // 依赖无效抛错
    const depFetch = vi.fn(async () => makeChoiceResponse({ t1: { choice: '执行' } }));
    await expect(runAgentChoiceDecision_ACU({
      control: makeControl({ agentPlotExecutionMode: 'sequential' }),
      userMessage: 'test',
      sharedContext: {},
      enabledTasks: [
        { id: 't1', name: '任务1', stage: 1, order: 0, description: 'd', triggerWhen: 'w', agentControl: { dependsOnTaskIds: ['missing'] } },
      ],
      executionMode: 'sequential',
      requireCompleteDecision: true,
    }, { fetch: depFetch, settings: baseSettings })).rejects.toThrow('task_dependency_missing');

    // 超额立即拒绝
    const budgetFetch = vi.fn();
    await expect(runAgentChoiceDecision_ACU({
      control: makeControl({ agentPlotExecutionMode: 'sequential' }),
      userMessage: 'test',
      sharedContext: {},
      enabledTasks: [
        { id: 't1', name: '任务1', stage: 1, order: 0, description: 'd', triggerWhen: 'w' },
      ],
      executionMode: 'sequential',
      requireCompleteDecision: true,
    }, { fetch: budgetFetch, settings: { ...baseSettings, maxRequestsPerRun: 1 } })).rejects.toMatchObject({ code: 'request_budget_exhausted' });
    expect(budgetFetch).not.toHaveBeenCalled();
  });
});
