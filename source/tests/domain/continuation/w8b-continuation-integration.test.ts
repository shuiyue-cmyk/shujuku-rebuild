import { describe, expect, it, vi } from 'vitest';
import type { Clock, IHostGateway, WorldbookEntryRecord } from '../../../src/core/contracts';
import type {
  AiCompletionRequest,
  AiCompletionResult,
  IAiGateway,
  ISettingsDomain,
  ProfileSettingsState,
  SettingsSnapshot,
} from '../../../src/domain/contracts';
import {
  ContinuationDomainService,
  ContinuationMaterialStore,
  ContinuationRunner,
  type ContinuationTurnExecutor,
} from '../../../src/domain/continuation';
import type { ContinuationSessionState, StageOutline } from '../../../src/domain/m5-contracts';

// ─── Helpers ────────────────────────────────────────────────────────────────

function createClock(initial = 10_000): { clock: Clock } {
  let now = initial;
  return { clock: { now: () => now } };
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

function makeOutline(stageIndex: number, targetTurns = 1, title = `Stage ${stageIndex}`): StageOutline {
  return {
    stageIndex,
    title,
    goal: `Goal ${stageIndex}`,
    beats: ['Beat A', 'Beat B'],
    targetTurns,
    status: 'awaiting_review',
  };
}

function makeSettingsDomain(sections: Record<string, unknown>): { settings: ISettingsDomain; sections: Record<string, unknown> } {
  const profile: ProfileSettingsState = {
    version: 1,
    apiPresets: [],
    activeApiPresetId: '',
    featurePresetIds: {},
    autoFill: {
      enabled: true, updateFrequency: 1, floorThreshold: 0, tokenThreshold: 0,
      minResponseLength: 0, skipFloors: 0, batchSize: 5,
    },
    activeTemplatePresetName: '',
    tableUpdateLocks: {},
    specialIndexLocks: {},
    sections,
  };
  const snapshot: SettingsSnapshot = {
    version: 1,
    globalMeta: {
      version: 1, activeIsolationCode: '', isolationCodeList: [],
      summaryVectorIndexModeGlobal: false, plotEnabledGlobal: false, vectorMemoryConfigGlobal: null,
    },
    activeIsolationCode: '',
    profile,
    profiles: { default: profile },
    customTemplates: {},
    templatePresets: {},
    apiPresetRevision: 1,
    migratedFromLegacy: false,
  };
  const settings: ISettingsDomain = {
    load: async () => snapshot,
    getSnapshot: () => snapshot,
    getActiveProfile: () => profile,
    getActiveIsolationCode: () => '',
    withWrite: async () => ({ ok: true, persisted: true, snapshot }),
    resolveApiPreset: () => null,
    listApiPresets: () => [],
    upsertApiPreset: async () => ({ ok: true, persisted: true, snapshot }),
    deleteApiPreset: async () => ({ ok: true, persisted: true, snapshot }),
    switchIsolationCode: async () => ({ ok: true, persisted: true, snapshot }),
    listTemplatePresets: () => [],
    upsertTemplatePreset: async () => ({ ok: true, persisted: true, snapshot }),
    deleteTemplatePreset: async () => ({ ok: true, persisted: true, snapshot }),
    getActiveTemplateJson: () => '{}',
    subscribe: () => () => {},
    dispose: () => {},
  };
  return { settings, sections };
}

function makeWorldbookEntries(): WorldbookEntryRecord[] {
  return [
    {
      uid: 1, comment: '营地设定', content: '营地位于钟楼之下，夜晚有篝火与守夜人。',
      keys: ['营地'], secondaryKeys: [], constant: true, enabled: true, selective: false, order: 1, position: 0,
    },
    {
      uid: 2, comment: '钟楼典故', content: '钟楼在雨季会自行响动，钥匙由守夜人保管。',
      keys: ['钟楼'], secondaryKeys: [], constant: false, enabled: true, selective: false, order: 2, position: 0,
    },
  ];
}

function makeFakeHost(initialChatId = 'chat-A', worldbookAvailable = true): { host: IHostGateway; getWorldbookEntries: ReturnType<typeof vi.fn> } {
  const messages: Array<Record<string, unknown>> = [{ is_user: false, mes: 'hi', extra: {} }];
  const entries = makeWorldbookEntries();
  const getWorldbookEntries = vi.fn(async (_book: string) => entries);
  const host = {
    isHostReady: () => true,
    getChat: () => messages as never[],
    getChatLength: () => messages.length,
    getChatId: () => initialChatId,
    getCharacterId: () => null,
    getUserName: () => 'User',
    getPersonaDescription: () => '',
    getCurrentCharacter: () => null,
    getExtensionSettings: () => null,
    saveSettingsDebounced: vi.fn(),
    saveChat: vi.fn(async () => true),
    beginCoalescedSaveWindow: () => async () => {},
    onPostChatSave: () => () => {},
    setChatMessages: vi.fn(async (msgs: readonly Record<string, unknown>[]) => {
      messages.splice(0, messages.length, ...msgs);
      return true;
    }),
    deleteLastMessage: vi.fn(async () => true),
    stopGeneration: vi.fn(),
    getRequestHeaders: () => ({}),
    onHostEvent: () => () => {},
    emitHostEvent: vi.fn(),
    isWorldbookAvailable: () => worldbookAvailable,
    listWorldbooks: async () => (worldbookAvailable ? ['设定集'] : []),
    resolveRawWorldbookName: async (name: string) => (worldbookAvailable ? name : null),
    getCharacterWorldbookBinding: async () => ({ primary: worldbookAvailable ? '设定集' : null, additional: [] }),
    getWorldbookEntries,
    setWorldbookEntries: async () => false,
    createWorldbookEntries: async () => false,
    deleteWorldbookEntries: async () => false,
    dispose: () => {},
  };
  return { host: host as unknown as IHostGateway, getWorldbookEntries };
}

function okExecutor(output: string, received?: string[]): ContinuationTurnExecutor {
  return async (instruction: string) => {
    received?.push(instruction);
    return { ok: true, output };
  };
}

// ─── #20 master defaults ────────────────────────────────────────────────────

describe('W8B #20 master defaults (d681465c)', () => {
  it('restores outlinePreview/autoNextStage/caps/retries/tokens/duration/web sources', (): void => {
    const { gateway } = createGateway(() => completion('x'));
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: gateway });
    const cfg = domain.getRuntimeConfig();
    expect(cfg.outlinePreview).toBe(false);
    expect(cfg.autoNextStage).toBe(true);
    expect(cfg.maxAutomaticStages).toBe(6);
    expect(cfg.generationRetryLimit).toBe(3);
    expect(cfg.internalAiRetryLimit).toBe(3);
    expect(cfg.minGenerationTokens).toBe(1000);
    expect(cfg.totalDurationMinutes).toBe(0);
    expect(cfg.webResearch.sources).toEqual({
      moegirl: true, wikipediaZh: true, wikipediaEn: false, baidu: false,
    });
    const session = domain.createSession({ chatId: 'chat-defaults' });
    expect(session.maxDurationMs).toBe(0);
    domain.dispose();
  });

  it('keeps explicit settings authoritative over the restored defaults', (): void => {
    const { gateway } = createGateway(() => completion('x'));
    const { settings } = makeSettingsDomain({
      continuationSettings: {
        outlinePreview: true,
        autoNextStage: false,
        maxAutomaticStages: 2,
        generationRetryLimit: 0,
        minGenerationTokens: 0,
        totalDurationMinutes: 45,
        webResearch: { sources: { moegirl: false, wikipediaZh: false, wikipediaEn: true } },
      },
    });
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: gateway, settings });
    const cfg = domain.getRuntimeConfig();
    expect(cfg.outlinePreview).toBe(true);
    expect(cfg.autoNextStage).toBe(false);
    expect(cfg.maxAutomaticStages).toBe(2);
    expect(cfg.generationRetryLimit).toBe(0);
    expect(cfg.minGenerationTokens).toBe(0);
    expect(cfg.totalDurationMinutes).toBe(45);
    expect(cfg.webResearch.sources.moegirl).toBe(false);
    expect(cfg.webResearch.sources.wikipediaZh).toBe(false);
    expect(cfg.webResearch.sources.wikipediaEn).toBe(true);
    domain.dispose();
  });
});

// ─── Agentic multi-turn loop ────────────────────────────────────────────────

describe('W8B agentic multi-turn loop wiring', () => {
  it('read material + worldbook search + web research + SQL write tx + open_round', async (): Promise<void> => {
    const queue: string[] = [
      '{"action":"read","reads":["$HOOKS"]}',
      '{"action":"spawn_subagent","delegations":[{"agentName":"web-researcher","prompt":"查钟楼典故","reads":[]}]}',
      '{"action":"web_search","query":"钟楼典故"}',
      '{"summary":"钟楼资料已查清","detail":"钟楼在雨季会响动","findings":["钟楼"]}',
      '{"action":"write","sql":"INSERT INTO hooks (id, summary, status) VALUES (\'H100\', \'钟楼伏笔未回收\', \'planted\')"}',
      '{"action":"open_round","focus":"在篝火旁推进钟楼线索","summary":"开场轮"}',
    ];
    const { gateway, requests } = createGateway(() => {
      const next = queue.shift();
      return completion(next ?? '{"action":"finalize","instruction":"默认交付","summary":"默认"}');
    });
    const webResearchProvider = vi.fn(async (_query: string): Promise<string> => '网页资料：钟楼在雨季自行响动，钥匙由守夜人保管。');
    const { host, getWorldbookEntries } = makeFakeHost('chat-A');
    const { settings } = makeSettingsDomain({
      continuationSettings: {
        agenticMode: true,
        promptCacheEnabled: true,
        agentPrompts: { main: 'MAIN-SYS' },
        webResearch: {
          enabled: true,
          sources: { moegirl: true, wikipediaZh: true },
          searchProvider: 'searxng',
          searxngBaseUrl: 'https://s.example.org',
        },
      },
    });
    const domain = new ContinuationDomainService({
      aiGateway: gateway,
      settings,
      host,
      webResearchProvider,
    });
    const session = domain.createSession({
      chatId: 'chat-A',
      seedOutlines: [makeOutline(0, 1, '营地夜谈')],
    });
    domain.approveOutline(session.sessionId);
    const received: string[] = [];
    const final = await domain.startOrResume(session.sessionId, okExecutor('正文：篝火旁的对话。', received));

    expect(final.status).toBe('completed');
    expect(received).toEqual(['在篝火旁推进钟楼线索']);
    expect(webResearchProvider).toHaveBeenCalledWith('钟楼典故');
    expect(getWorldbookEntries).toHaveBeenCalled();
    // P0-05: open_round now executes the full Agentic role workflow stages,
    // so total AI calls include both the main loop (6) and workflow stages.
    expect(requests.length).toBeGreaterThanOrEqual(6);

    const hooks = domain.listMaterials('hooks', 'chat-A');
    expect(hooks.length).toBeGreaterThan(0);
    expect(hooks.map((m) => m.content).join('\n')).toContain('H100');
    expect(hooks.map((m) => m.content).join('\n')).toContain('钟楼伏笔未回收');

    const snapshot = domain.getLastWorldbookSnapshot(session.sessionId);
    expect(snapshot?.available).toBe(true);
    expect(snapshot?.entries.length).toBeGreaterThanOrEqual(2);

    // Worldbook catalog + main system prompt reached the model transcript.
    const transcript = requests.map((r) => r.messages.map((m) => m.content).join('\n')).join('\n');
    expect(transcript).toContain('MAIN-SYS');
    expect(transcript).toContain('营地设定');
    expect(transcript).toContain('网页资料');

    // Iteration cache checkpoint was written for the completed turn.
    const cached = domain.getRunCacheState(session.sessionId, 'chat-A');
    expect(cached).not.toBeNull();
    expect(cached?.lastCompletedIteration).toBe(1);

    domain.dispose();
  });

  it('falls back to the linear path when agentic mode is off (plain mock replies)', async (): Promise<void> => {
    const { gateway } = createGateway(() => completion('线性推进指令'));
    const { settings } = makeSettingsDomain({ continuationSettings: {} });
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: gateway, settings });
    const session = domain.createSession({
      chatId: 'chat-linear',
      seedOutlines: [makeOutline(0, 1)],
    });
    domain.approveOutline(session.sessionId);
    const received: string[] = [];
    const final = await domain.startOrResume(session.sessionId, okExecutor('输出', received));
    expect(final.status).toBe('completed');
    expect(received).toEqual(['线性推进指令']);
    domain.dispose();
  });
});

// ─── Handoff ledger across stages ───────────────────────────────────────────

describe('W8B V2 handoff ledger propagation', () => {
  it('carries foreshadowing/info-gaps/completed beats into the next stage prompt', async (): Promise<void> => {
    const { gateway, requests } = createGateway(() => completion('推进指令'));
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: gateway });
    const session = domain.createSession({
      chatId: 'chat-handoff',
      seedOutlines: [makeOutline(0, 1, '第一阶段'), makeOutline(1, 1, '第二阶段')],
    });
    domain.approveOutline(session.sessionId);
    let turn = 0;
    const executor: ContinuationTurnExecutor = async () => {
      turn += 1;
      return turn === 1
        ? { ok: true, output: '已完成节拍：营地对话，并埋下伏笔——钟楼钥匙在守夜人手中，读者知道但角色不知。' }
        : { ok: true, output: '第二阶段正文。' };
    };
    const final = await domain.startOrResume(session.sessionId, executor);
    expect(final.status).toBe('completed');

    const ledger = domain.getHandoffLedger(session.sessionId);
    expect(ledger).not.toBeNull();
    expect(ledger?.unresolvedForeshadowing.join('\n')).toContain('伏笔');
    expect(ledger?.infoGaps.join('\n')).toContain('读者知道');
    expect(ledger?.completedBeats.join('\n')).toContain('已完成');

    // The second stage instruction request carries the rendered ledger.
    const stageTwoUser = requests
      .map((r) => r.messages[r.messages.length - 1]?.content ?? '')
      .find((content) => content.includes('Stage 1'));
    expect(stageTwoUser).toContain('Handoff ledger (V2)');
    expect(stageTwoUser).toContain('钟楼钥匙');
    domain.dispose();
  });
});

// ─── History compaction ─────────────────────────────────────────────────────

describe('W8B token-budget history compaction', () => {
  it('compacts old turn logs via compactAgentHistory instead of naive truncation', async (): Promise<void> => {
    const { gateway, requests } = createGateway(() => completion('压缩后的推进指令'));
    const materialStore = new ContinuationMaterialStore();
    const runner = new ContinuationRunner({
      aiGateway: gateway,
      materialStore,
      historyTokenBudget: 120,
    });
    const oldTail = 'OLDTAILMARKER';
    const turnLogs: ContinuationSessionState['turnLogs'] = Array.from({ length: 25 }, (_v, i) => ({
      turnIndex: i + 1,
      stageIndex: 0,
      instruction: i === 0
        ? `开场。${'背景铺陈。'.repeat(120)}${oldTail}在结尾`
        : `指令${i + 1}：${'推进剧情细节，'.repeat(20)}`,
      generatedSummary: i === 24 ? 'RECENTMARKER 收官场景已完成。' : `摘要${i + 1}`,
      timestamp: 1000 + i,
    }));
    const session: ContinuationSessionState = {
      sessionId: 'hist-session',
      chatId: 'chat-hist',
      status: 'paused',
      currentStageIndex: 0,
      currentTurnInStage: 0,
      totalTurnsCompleted: 25,
      maxStages: 5,
      maxDurationMs: 0,
      startedAt: 1000,
      outlines: [makeOutline(0, 1)],
      turnLogs,
    };
    const final = await runner.run({
      session,
      turnExecutor: okExecutor('输出'),
    });
    expect(final.status).toBe('completed');
    const userContent = requests[0]?.messages.map((m) => m.content).join('\n') ?? '';
    expect(userContent).toContain('RECENTMARKER');
    expect(userContent).not.toContain(oldTail);
    runner.abortAll();
  });
});

// ─── Run cache + prompt drift ───────────────────────────────────────────────

describe('W8B run-cache resume + prompt drift (promptCacheEnabled)', () => {
  it('checkpoints iterations, resumes, and detects system-prefix drift', async (): Promise<void> => {
    const { gateway } = createGateway(() => completion('推进指令'));
    const { settings, sections } = makeSettingsDomain({
      continuationSettings: {
        promptCacheEnabled: true,
        maxAutomaticStages: 1,
        agentPrompts: { instructionComposer: 'PROMPT-A' },
      },
    });
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: gateway, settings });
    const session = domain.createSession({
      chatId: 'chat-cache',
      seedOutlines: [makeOutline(0, 1), makeOutline(1, 1)],
    });
    domain.approveOutline(session.sessionId);

    const first = await domain.startOrResume(session.sessionId, okExecutor('第一阶段输出'));
    expect(first.status).toBe('paused');
    expect(first.stopReason).toBe('stage_limit_reached');

    const cached = domain.getRunCacheState(session.sessionId, 'chat-cache');
    expect(cached).not.toBeNull();
    expect(cached?.lastCompletedIteration).toBe(1);
    expect(cached?.cursorKey).toContain('#1#0');

    const reportBefore = domain.getPromptDriftReport(session.sessionId);
    expect(reportBefore).toBeDefined();

    sections['continuationSettings'] = {
      promptCacheEnabled: true,
      maxAutomaticStages: 6,
      agentPrompts: { instructionComposer: 'PROMPT-B-CHANGED' },
    };
    const second = await domain.confirmOutlineAndContinue(session.sessionId, okExecutor('第二阶段输出'));
    expect(second.status).toBe('completed');

    const reportAfter = domain.getPromptDriftReport(session.sessionId);
    expect(reportAfter?.baseline).toBe(false);
    expect(reportAfter?.systemDrift).toBe(true);
    expect(reportAfter?.headDrift).toBe(true);

    const cachedAfter = domain.getRunCacheState(session.sessionId, 'chat-cache');
    expect(cachedAfter?.lastCompletedIteration).toBe(2);
    domain.dispose();
  });

  it('skips cache and drift entirely when promptCacheEnabled is false', async (): Promise<void> => {
    const { gateway } = createGateway(() => completion('推进指令'));
    const { settings } = makeSettingsDomain({
      continuationSettings: { promptCacheEnabled: false },
    });
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: gateway, settings });
    const session = domain.createSession({
      chatId: 'chat-nocache',
      seedOutlines: [makeOutline(0, 1)],
    });
    domain.approveOutline(session.sessionId);
    const final = await domain.startOrResume(session.sessionId, okExecutor('输出'));
    expect(final.status).toBe('completed');
    expect(domain.getPromptDriftReport(session.sessionId)).toBeUndefined();
    expect(domain.getRunCacheState(session.sessionId, 'chat-nocache')).toBeNull();
    domain.dispose();
  });
});

// ─── Opening web research (linear) ──────────────────────────────────────────

describe('W8B opening web research', () => {
  it('invokes the provider once through the TT guard and injects truncated text', async (): Promise<void> => {
    const { gateway, requests } = createGateway(() => completion('推进指令'));
    const provider = vi.fn(async (_query: string): Promise<string> => `网页Opening资料：${'钟楼典故段落。'.repeat(50)}`);
    const { settings } = makeSettingsDomain({
      continuationSettings: {
        webResearch: {
          enabled: true,
          sources: { moegirl: true, wikipediaZh: true },
          searchProvider: 'searxng',
          searxngBaseUrl: 'https://s.example.org',
          pageCharLimit: 120,
        },
      },
    });
    const domain = new ContinuationDomainService({ agenticMode: false,
      aiGateway: gateway,
      settings,
      webResearchProvider: provider,
    });
    const session = domain.createSession({
      chatId: 'chat-web',
      seedOutlines: [makeOutline(0, 1, '钟楼之谜')],
    });
    domain.approveOutline(session.sessionId);
    const final = await domain.startOrResume(session.sessionId, okExecutor('输出'));
    expect(final.status).toBe('completed');
    expect(provider).toHaveBeenCalledTimes(1);
    const query = provider.mock.calls[0]?.[0] ?? '';
    expect(query).toContain('钟楼之谜');
    const userContent = requests[0]?.messages.map((m) => m.content).join('\n') ?? '';
    expect(userContent).toContain('网页Opening资料');
    expect(userContent.length).toBeLessThan(4000);
    domain.dispose();
  });

  it('never calls the provider when the TT guard blocks the channel (CT-11: only when NO channel is usable)', async (): Promise<void> => {
    const { gateway } = createGateway(() => completion('推进指令'));
    const provider = vi.fn(async (): Promise<string> => '不应出现');
    const { settings } = makeSettingsDomain({
      continuationSettings: {
        webResearch: {
          enabled: true,
          sources: { moegirl: false, wikipediaZh: false, wikipediaEn: false, baidu: true },
          searchProvider: 'duckduckgo',
          searxngBaseUrl: '',
        },
      },
    });
    const domain = new ContinuationDomainService({ agenticMode: false,
      aiGateway: gateway,
      settings,
      webResearchProvider: provider,
    });
    const session = domain.createSession({
      chatId: 'chat-web-blocked',
      seedOutlines: [makeOutline(0, 1)],
    });
    domain.approveOutline(session.sessionId);
    const final = await domain.startOrResume(session.sessionId, okExecutor('输出'));
    expect(final.status).toBe('completed');
    expect(provider).not.toHaveBeenCalled();
    domain.dispose();
  });
});
