import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  readState: vi.fn(),
  getEntries: vi.fn(),
  getEntriesStrict: vi.fn(),
  refreshTakeoverCache: vi.fn(),
  callAI: vi.fn(),
  resolveScopeBooks: vi.fn(async () => ['书A']),
  settings: {
    dataIsolationCode: '',
    decisionApiPresets: [
      {
        id: 'dp_local',
        name: '本地决策',
        provider: 'custom',
        customUrl: 'http://127.0.0.1:8080/v1/systemone',
        apiKey: '',
        model: 'local-m',
      },
    ],
    decisionApiPresetsMigrationVersion: 1,
    plotSettings: { tasks: [] },
    agentChoiceSettings: {
      decisionPresetId: 'dp_local',
      batchSize: 20,
      concurrency: 3,
      threshold: 3.5,
      taskCandidateLimit: 20,
      maxRetries: 0,
      requestTimeoutMs: 5000,
      totalTimeoutMs: 10000,
      maxRequestsPerRun: 16,
    },
  },
}));

vi.mock('../../../src/service/agent/agent-worldbook-config-meta', () => ({
  readAgentWorldbookStateFromWorldbooks_ACU: mocks.readState,
  resolveAgentWorldbookScopeBookNames_ACU: mocks.resolveScopeBooks,
}));
vi.mock('../../../src/service/agent/agent-worldbook-takeover', () => ({
  refreshPlotAgentWorldbookSnapshotFromWorldbooks_ACU: mocks.refreshTakeoverCache,
}));
vi.mock('../../../src/data/gateways/worldbook-gateway', () => ({
  getLorebookEntries_ACU: mocks.getEntries,
}));
vi.mock('../../../src/service/worldbook/pipeline', () => ({
  getLorebookEntriesStrict_ACU: mocks.getEntriesStrict,
}));
vi.mock('../../../src/service/ai/api-call', () => ({
  callAIWithPreset_ACU: mocks.callAI,
  isRetryableAiRequestError_ACU: () => false,
}));
vi.mock('../../../src/service/ai/token-counter', () => ({
  countTextTokens_ACU: vi.fn(async () => 10),
}));
vi.mock('../../../src/service/agent/agent-skillify-service', () => ({
  getWorldbookEntryKeywordsForSkillify_ACU: vi.fn((e: any) => Array.isArray(e?.keys) ? e.keys : []),
  isWorldbookEntrySkillifyCandidate_ACU: vi.fn((e: any) => !!e && e.enabled !== false),
}));
vi.mock('../../../src/service/decision-recall/decision-recall-plot-task', () => ({
  isDecisionRecallPlotTask_ACU: () => false,
}));
vi.mock('../../../src/service/runtime/state-manager', () => ({
  settings_ACU: mocks.settings,
}));

import { estimateAgentSelectionPreview_ACU, runAgentSelectionPreview_ACU } from '../../../src/service/agent/agent-worldbook-preview';
import { buildDefaultAgentWorldbookControl_ACU } from '../../../src/shared/defaults';

describe('agent-worldbook-preview isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getEntries.mockResolvedValue([
      { uid: 1, comment: '设定A', keys: ['钥匙'], content: '正文', enabled: true },
    ]);
    mocks.getEntriesStrict.mockResolvedValue({
      status: 'success',
      entriesByBook: {
        书A: [{ uid: 1, comment: '设定A', keys: ['钥匙'], content: '正文', enabled: true }],
      },
      invalidBookNames: [],
      failedBookNames: [],
    });
    mocks.readState.mockResolvedValue({
      snapshot: { active: false, selectionSignature: '', createdAt: 0, books: {} },
    });
  });

  it('uses read-only snapshot clone without refreshing takeover cache and marks simulated candidates', async () => {
    const control = {
      ...buildDefaultAgentWorldbookControl_ACU(),
      enabled: true,
      mode: 'agent' as const,
      decisionEngine: 'decision' as const,
    };

    const estimate = await estimateAgentSelectionPreview_ACU({ control, enabledTasks: [] });
    expect(estimate.simulatedCandidates).toBe(true);
    expect(estimate.estimatedRequests).toBe(1);
    expect(mocks.refreshTakeoverCache).not.toHaveBeenCalled();

    const preview = await runAgentSelectionPreview_ACU({
      control,
      userMessage: '银钥匙',
      enabledTasks: [],
      recentContextMessages: [],
    }, {
      fetch: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ answers: { e1: { choice: '必需' } } }),
        json: async () => ({ answers: { e1: { choice: '必需' } } }),
      }) as unknown as Response,
    });
    expect(preview.simulatedCandidates).toBe(true);
    expect(preview.active).toBe(true);
    expect(preview.bodySelection?.selected).toHaveLength(1);
    expect(mocks.refreshTakeoverCache).not.toHaveBeenCalled();
  });

  it('LLM preview keeps original reasons without touching takeover cache', async () => {
    mocks.callAI.mockResolvedValueOnce(JSON.stringify({
      taskPlan: [],
      plotGreenlights: {},
      finalGenerationGreenlights: [{ index: 1, reason: '模型原话理由' }],
      fallbackMode: false,
    }));
    const preview = await runAgentSelectionPreview_ACU({
      control: { ...buildDefaultAgentWorldbookControl_ACU(), enabled: true, mode: 'agent' as const, decisionEngine: 'llm' as const },
      userMessage: '银钥匙',
      enabledTasks: [],
      recentContextMessages: [],
    });
    expect(preview.engine).toBe('llm');
    expect(preview.llmDecision?.finalGenerationGreenlights[0].reason).toBe('模型原话理由');
    expect(mocks.refreshTakeoverCache).not.toHaveBeenCalled();
  });
});
