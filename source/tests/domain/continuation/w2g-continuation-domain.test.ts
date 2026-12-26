import { describe, expect, it, vi } from 'vitest';
import type { Clock, IHostGateway } from '../../../src/core/contracts';
import type {
  AiCompletionRequest,
  AiCompletionResult,
  IAiGateway,
  ISettingsDomain,
  ProfileSettingsState,
  SettingsSnapshot,
} from '../../../src/domain/contracts';
import {
  CONTINUATION_CHAT_EXTRA_KEY,
  ContinuationDomainService,
  ContinuationHostGenerationBridge,
  executeHostGenerationTurn,
  getContinuationWebResearchUnsupportedReasons,
  OutlineValidationError,
  parseOutlineFromAiResponse,
  waitForPendingTurnOutcome,
} from '../../../src/domain/continuation';
import {
  applyContinuationContextRules,
  isContinuationMaterialContentComplete,
} from '../../../src/domain/continuation/material-store';
import type { StageOutline } from '../../../src/domain/m5-contracts';

function createClock(initial = 10_000): { clock: Clock; advance: (ms: number) => void } {
  let now = initial;
  return { clock: { now: () => now }, advance: (ms: number) => { now += ms; } };
}

function createGateway(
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

function completion(content: string): AiCompletionResult {
  return { content, model: 'mock', protocol: 'openai', durationMs: 1, logId: 'l1' };
}

function makeOutline(stageIndex: number, targetTurns = 2, title = `Stage ${stageIndex}`): StageOutline {
  return {
    stageIndex,
    title,
    goal: `Goal ${stageIndex}`,
    beats: ['Beat A', 'Beat B'],
    targetTurns,
    status: 'awaiting_review',
  };
}

function makeSettingsDomain(sections: Record<string, unknown>): ISettingsDomain {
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
  return {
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
}

function makeFakeHost(initialChatId = 'chat-A'): {
  host: IHostGateway;
  messages: Array<Record<string, unknown>>;
  setChatId: (id: string) => void;
  setChatMessages: ReturnType<typeof vi.fn>;
} {
  const messages: Array<Record<string, unknown>> = [{ is_user: false, mes: 'hi', extra: {} }];
  let chatId = initialChatId;
  const setChatMessages = vi.fn(async (msgs: readonly Record<string, unknown>[]) => {
    messages.splice(0, messages.length, ...msgs);
    return true;
  });
  const host = {
    isHostReady: () => true,
    getChat: () => messages as never[],
    getChatLength: () => messages.length,
    getChatId: () => chatId,
    getCharacterId: () => null,
    getUserName: () => 'User',
    getPersonaDescription: () => '',
    getCurrentCharacter: () => null,
    getExtensionSettings: () => null,
    saveSettingsDebounced: vi.fn(),
    saveChat: vi.fn(async () => true),
    beginCoalescedSaveWindow: () => async () => {},
    onPostChatSave: () => () => {},
    setChatMessages,
    deleteLastMessage: vi.fn(async () => true),
    stopGeneration: vi.fn(),
    getRequestHeaders: () => ({}),
    onHostEvent: () => () => {},
    emitHostEvent: vi.fn(),
    isWorldbookAvailable: () => false,
    listWorldbooks: async () => [],
    resolveRawWorldbookName: async () => null,
    getCharacterWorldbookBinding: async () => ({ primary: null, additional: [] }),
    getWorldbookEntries: async () => [],
    setWorldbookEntries: async () => false,
    createWorldbookEntries: async () => false,
    deleteWorldbookEntries: async () => false,
    dispose: () => {},
  };
  return {
    host: host as unknown as IHostGateway,
    messages,
    setChatId: (id: string) => { chatId = id; },
    setChatMessages,
  };
}

describe('W2-G settings schema (P0-5)', () => {
  it('parses UI prompt-segment arrays and per-agent preset objects instead of dropping them', () => {
    const settings = makeSettingsDomain({
      continuationSettings: {
        apiPresetMode: 'current',
        outlinePrompt: [
          { role: 'system', content: 'OUTLINE-SYS', deletable: false },
          { role: 'user', content: 'OUTLINE-USER' },
          { role: 'user', content: 'DISABLED', enabled: false },
        ],
        agentPrompts: {
          main: [{ role: 'system', content: 'MAIN-PROMPT' }],
          reviewer: 'plain string prompt',
        },
        agentApiPresets: {
          outline: { mode: 'fixed', presetName: 'outline-preset' },
          reviewer: { mode: 'inherit', presetName: '' },
          main: 'main-preset',
        },
        webResearch: { enabled: true, sources: { baidu: true }, searchProvider: 'duckduckgo', searxngBaseUrl: '' },
      },
    });
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: createGateway(() => completion('x')), settings });
    const cfg = domain.getRuntimeConfig();
    expect(cfg.outlinePrompt).toContain('OUTLINE-SYS');
    expect(cfg.outlinePrompt).toContain('OUTLINE-USER');
    expect(cfg.outlinePrompt).not.toContain('DISABLED');
    expect(cfg.agentPrompts['main']).toBe('MAIN-PROMPT');
    expect(cfg.agentPrompts['reviewer']).toBe('plain string prompt');
    expect(cfg.apiPresetMode).toBe('follow_current');
    expect(domain.resolveAgentPresetId('outline')).toBe('outline-preset');
    expect(domain.resolveAgentPresetId('main')).toBe('main-preset');
    // CT-11 (master parity): baidu + non-SearXNG only disable those
    // channels; the default-on Moegirl/Wikipedia sources keep research usable.
    expect(cfg.webResearch.effectiveEnabled).toBe(true);
    expect(cfg.webResearch.unsupportedReasons.join(' ')).toContain('百度');
    expect(cfg.webResearch.unsupportedReasons.join(' ')).toContain('通用网页搜索');
    domain.dispose();
  });

  it('TT web-research guard allows only SearXNG with an instance URL', () => {
    expect(getContinuationWebResearchUnsupportedReasons({
      enabled: true, sources: { baidu: false }, searchProvider: 'searxng', searxngBaseUrl: 'https://s.example.org',
    })).toEqual([]);
    expect(getContinuationWebResearchUnsupportedReasons({
      enabled: true, sources: { baidu: false }, searchProvider: 'tavily', searxngBaseUrl: '',
    }).length).toBeGreaterThan(0);
  });
});

describe('W2-G persistence (P0-2)', () => {
  it('auto-persists sessions/materials on mutation and reloads them in a fresh domain', async () => {
    const { host, messages } = makeFakeHost('chat-A');
    const { clock } = createClock();
    const gateway = createGateway(() => completion('directive'));
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: gateway, host, clock });
    const session = domain.createSession({
      chatId: 'chat-A',
      seedOutlines: [makeOutline(0)],
      originInstruction: '写主角回城',
    });
    domain.upsertMaterial(
      { id: 'module:hooks', moduleKey: 'hooks', title: '伏笔', content: '[{"id":"h1"}]', updatedAt: 1 },
      'chat-A',
    );
    await domain.flushPersist();

    const extra = messages[0]?.['extra'] as Record<string, unknown>;
    expect(extra[CONTINUATION_CHAT_EXTRA_KEY]).toBeDefined();

    const restored = new ContinuationDomainService({ agenticMode: false, aiGateway: gateway, host, clock });
    const loaded = restored.loadFromHost('chat-A');
    expect(loaded.sessionsLoaded).toBe(1);
    expect(loaded.materialsLoaded).toBe(1);
    expect(restored.getSession(session.sessionId)?.outlines[0]?.title).toBe('Stage 0');
    expect(restored.getOriginInstruction(session.sessionId)).toBe('写主角回城');
    expect(restored.listMaterials('hooks', 'chat-A')).toHaveLength(1);
    domain.dispose();
    restored.dispose();
  });

  it('clearAll(chatId) is scoped to one chat (P1-8)', async () => {
    const { host } = makeFakeHost('chat-A');
    const gateway = createGateway(() => completion('x'));
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: gateway, host });
    domain.createSession({ chatId: 'chat-A' });
    const b = domain.createSession({ chatId: 'chat-B' });
    domain.upsertMaterial({ id: 'mB', moduleKey: 'hooks', title: 't', content: 'c', updatedAt: 1 }, 'chat-B');
    domain.clearAll('chat-A');
    expect(domain.listSessions('chat-A')).toHaveLength(0);
    expect(domain.listSessions('chat-B')).toHaveLength(1);
    expect(domain.getSession(b.sessionId)).not.toBeNull();
    expect(domain.listMaterials(undefined, 'chat-B')).toHaveLength(1);
    domain.dispose();
  });
});

describe('W2-G execution flow (P0-1, P1-3, P1-4, P1-6, P1-14)', () => {
  it('confirmOutlineAndContinue validates then actually runs multi-stage to completion', async () => {
    const { clock } = createClock();
    const gateway = createGateway(() => completion('writer directive'));
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: gateway, clock });
    const session = domain.createSession({
      chatId: 'c1',
      seedOutlines: [makeOutline(0, 1), makeOutline(1, 1)],
    });
    const seen: string[] = [];
    const final = await domain.confirmOutlineAndContinue(session.sessionId, async (instruction) => {
      seen.push(instruction);
      return { ok: true, output: 'ok' };
    });
    expect(final.status).toBe('completed');
    expect(seen).toHaveLength(2);
    domain.dispose();
  });

  it('approveOutline rejects invalid outlines and stale revisions', () => {
    const gateway = createGateway(() => completion('x'));
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: gateway });
    const session = domain.createSession({ chatId: 'c1', seedOutlines: [makeOutline(0)] });
    expect(() =>
      domain.approveOutline(session.sessionId, {
        outline: { stageIndex: 0, title: '', goal: '', beats: [], targetTurns: 0, status: 'awaiting_review' },
      }),
    ).toThrow(OutlineValidationError);
    expect(() => domain.approveOutline(session.sessionId, { baseRevision: 999 })).toThrow(/Stale outline revision/);
    domain.dispose();
  });

  it('per-run automatic-stage cap pauses, then confirm+continue finishes later stages', async () => {
    const settings = makeSettingsDomain({ continuationSettings: { maxAutomaticStages: 1 } });
    const gateway = createGateway(() => completion('directive'));
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: gateway, settings });
    const session = domain.createSession({
      chatId: 'c1',
      seedOutlines: [makeOutline(0, 1), makeOutline(1, 1)],
    });
    const first = await domain.confirmOutlineAndContinue(session.sessionId, async () => ({ ok: true }));
    expect(first.status).toBe('paused');
    expect(first.stopReason).toBe('stage_limit_reached');
    expect(first.currentStageIndex).toBe(1);
    const second = await domain.confirmOutlineAndContinue(session.sessionId, async () => ({ ok: true }));
    expect(second.status).toBe('completed');
    domain.dispose();
  });

  it('volume plan sets total maxStages, not the automatic-stage cap', () => {
    const settings = makeSettingsDomain({
      continuationSettings: {
        maxAutomaticStages: 1,
        storyArcVolumePlan: 'custom',
        customStoryArcVolumeCount: 7,
      },
    });
    const domain = new ContinuationDomainService({ agenticMode: false,
      aiGateway: createGateway(() => completion('x')),
      settings,
    });
    const session = domain.createSession({ chatId: 'c1' });
    expect(session.maxStages).toBe(7);
    domain.dispose();
  });

  it('non-retryable exhausted executor results are not resent by the runner (P0-7)', async () => {
    const gateway = createGateway(() => completion('directive'));
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: gateway, maxRetriesPerTurn: 3 });
    const session = domain.createSession({ chatId: 'c1', seedOutlines: [makeOutline(0, 2)] });
    let calls = 0;
    const final = await domain.confirmOutlineAndContinue(session.sessionId, async () => {
      calls += 1;
      return { ok: false, error: 'bridge exhausted', nonRetryable: true };
    });
    expect(calls).toBe(1);
    expect(final.stopReason).toBe('generation_retry_exhausted');
    domain.dispose();
  });

  it('internalAiRetryLimit retries composer failures before succeeding', async () => {
    let attempts = 0;
    const gateway = createGateway(() => {
      attempts += 1;
      if (attempts === 1) throw new Error('429 transient');
      return completion('recovered directive');
    });
    const settings = makeSettingsDomain({ continuationSettings: { internalAiRetryLimit: 2 } });
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: gateway, settings });
    const session = domain.createSession({ chatId: 'c1', seedOutlines: [makeOutline(0, 1)] });
    const final = await domain.confirmOutlineAndContinue(session.sessionId, async () => ({ ok: true }));
    expect(final.status).toBe('completed');
    expect(attempts).toBeGreaterThanOrEqual(2);
    domain.dispose();
  });

  it('submitUserInstruction pauses a running task before replanning; completed sessions accept a follow-up stage (P1-4/CT-16)', async () => {
    const gateway = createGateway((req) => {
      const text = req.messages.map((m) => m.content).join('\n');
      if (text.includes('规划') || text.includes('Planning')) {
        return completion(JSON.stringify({ title: 'Planned', goal: 'g', beats: ['b1'], targetTurns: 1 }));
      }
      return completion('directive');
    });
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: gateway });
    const session = domain.createSession({ chatId: 'c1', seedOutlines: [makeOutline(0, 3)] });
    domain.approveOutline(session.sessionId);

    let release!: (v: { ok: boolean }) => void;
    const gate = new Promise<{ ok: boolean }>((resolve) => { release = resolve; });
    let entered = false;
    const runPromise = domain.startOrResume(session.sessionId, async () => {
      entered = true;
      return gate;
    });
    while (!entered) await Promise.resolve();

    const submitted = domain.submitUserInstruction(session.sessionId, '重新规划：加速节奏', {});
    release({ ok: true });
    const [result] = await Promise.all([submitted, runPromise.catch(() => undefined)]);
    expect(result.action).toBe('planned');
    // CT-16: the directive revises the CURRENT stage in place (no disconnected append).
    expect(domain.getSession(session.sessionId)?.outlines.length).toBe(1);

    const done = domain.createSession({ chatId: 'c2', seedOutlines: [makeOutline(0, 1)] });
    await domain.confirmOutlineAndContinue(done.sessionId, async () => ({ ok: true }));
    // P0-06: follow-up text on a completed session starts a new stage.
    const followUp = await domain.submitUserInstruction(done.sessionId, 'more');
    expect(followUp.action).toBe('planned');
    expect(followUp.session.outlines.length).toBe(2);
    domain.dispose();
  });

  it('replanRemaining uses the persisted origin instruction (P2-8)', async () => {
    const gateway = createGateway(() =>
      completion(JSON.stringify({ title: 'Replanned', goal: 'g', beats: ['b'], targetTurns: 1 })),
    );
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: gateway });
    const session = domain.createSession({ chatId: 'c1', originInstruction: '主角必须在十章内回城' });
    const outline = await domain.replanRemaining(session.sessionId);
    expect(outline.title).toBe('Replanned');
    domain.dispose();
  });
});

describe('W2-G materials snapshot & repair (P0-6, P1-7)', () => {
  it('snapshot always carries materialCompletion/pendingFixes; "[]" is pending not complete', () => {
    const gateway = createGateway(() => completion('x'));
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: gateway });
    domain.createSession({ chatId: 'c1' });
    domain.upsertMaterial(
      { id: 'module:hooks', moduleKey: 'hooks', title: '伏笔', content: '[]', updatedAt: 1 },
      'c1',
    );
    const snapshot = domain.getMaterialSnapshot(['hooks', 'storyArc'], 'c1');
    expect(snapshot.materialCompletion).toBeDefined();
    expect(snapshot.materialCompletion.modules['hooks']).toBe('pending');
    expect(snapshot.pendingFixes.map((f) => f.module)).toContain('hooks');
    expect(snapshot.pendingFixes.map((f) => f.module)).toContain('storyArc');
    expect(isContinuationMaterialContentComplete('[]')).toBe(false);
    expect(isContinuationMaterialContentComplete('[{"id":"h1","summary":"x"}]')).toBe(true);
    domain.dispose();
  });

  it('repair writes canonical module:<key> JSON and replaces legacy repair_* records', async () => {
    const gateway = createGateway(() => completion('自动补足的资料正文'));
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: gateway });
    const session = domain.createSession({ chatId: 'c1', seedOutlines: [makeOutline(0)] });
    domain.upsertMaterial(
      { id: 'repair_hooks_123', moduleKey: 'hooks', title: 'old', content: 'legacy text', updatedAt: 1 },
      'c1',
    );
    // Legacy text counts as complete for free-text, so force pending via empty canonical record:
    domain.upsertMaterial(
      { id: 'module:hooks', moduleKey: 'hooks', title: '伏笔', content: '[]', updatedAt: 2 },
      'c1',
    );
    expect(domain.listMaterials('hooks', 'c1').map((m) => m.id)).toEqual(['module:hooks']);

    const result = await domain.repairPendingMaterials(session.sessionId, ['hooks']);
    expect(result.repaired).toEqual(['hooks']);
    const materials = domain.listMaterials('hooks', 'c1');
    expect(materials).toHaveLength(1);
    expect(materials[0]?.id).toBe('module:hooks');
    expect(() => JSON.parse(materials[0]?.content ?? '')).not.toThrow();
    expect(Array.isArray(JSON.parse(materials[0]?.content ?? ''))).toBe(true);
    domain.dispose();
  });

  it('context rules extract/exclude marked segments', () => {
    const text = 'KEEP-START 保留这段 END ls 丢掉这段 ls 末尾';
    const extracted = applyContinuationContextRules(text, [{ start: 'KEEP-START ', end: ' END' }], []);
    expect(extracted).toContain('保留这段');
    expect(extracted).not.toContain('丢掉');
    const excluded = applyContinuationContextRules(
      'a <skip>gone</skip> b',
      [],
      [{ start: '<skip>', end: '</skip>' }],
    );
    expect(excluded.trim()).toBe('a  b');
  });
});

describe('W2-G bridge TDZ / attachability (P0-3, P0-7)', () => {
  function makeBridge(hostOverrides: Record<string, unknown> = {}): ContinuationHostGenerationBridge {
    return new ContinuationHostGenerationBridge({
      host: {
        getChatId: () => 'chat-b',
        getChat: () => [],
        deleteLastMessage: vi.fn(async () => true),
        triggerRegenerate: vi.fn(() => true),
        ...hostOverrides,
      } as never,
      schedule: (fn) => {
        fn();
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
    });
  }

  const turn = {
    chatId: 'chat-b', sessionId: 's1', stageIndex: 0, turnIndex: 0, attemptId: 'a1',
    loopTags: '', minGenerationTokens: 0, retryDelaySeconds: 0, generationRetryLimit: 1,
    retryCount: 0, autoNextStage: false, maxAutomaticStages: 0, loopDelaySeconds: 0,
  };

  it('waitForPendingTurnOutcome is safe with a pre-aborted signal (no TDZ)', async () => {
    const bridge = makeBridge();
    bridge.armPendingTurn(turn);
    const controller = new AbortController();
    controller.abort();
    const result = await waitForPendingTurnOutcome(bridge, turn, controller.signal);
    expect(result.ok).toBe(false);
    expect(result.nonRetryable).toBe(true);
    bridge.dispose();
  });

  it('waiter keeps waiting across retry_scheduled and resolves on confirm', async () => {
    const bridge = makeBridge();
    bridge.armPendingTurn({ ...turn, loopTags: 'story' });
    const waiting = waitForPendingTurnOutcome(bridge, { ...turn, attemptId: 'a1' });
    await bridge.onGenerationEnded({ chatId: 'chat-b', generatedText: 'no tags' });
    const confirmed = await bridge.onGenerationEnded({ chatId: 'chat-b', generatedText: '<story>ok</story>' });
    expect(confirmed.action).toBe('confirmed');
    const result = await waiting;
    expect(result.ok).toBe(true);
    bridge.dispose();
  });

  it('missing triggerRegenerate exhausts instead of hanging the claim', async () => {
    const bridge = makeBridge({ triggerRegenerate: undefined, deleteLastMessage: vi.fn(async () => true) });
    bridge.armPendingTurn({ ...turn, loopTags: 'story', generationRetryLimit: 3 });
    const outcome = await bridge.onGenerationEnded({ chatId: 'chat-b', generatedText: 'no tags' });
    expect(outcome.action).toBe('exhausted');
    expect(bridge.claimsGenerationEnded({ chatId: 'chat-b' })).toBe(false);
    bridge.dispose();
  });

  it('executeHostGenerationTurn fails non-retryable when the host has no send path', async () => {
    const bridge = makeBridge();
    const host = { getChatId: () => 'chat-b', getChat: () => [] } as never;
    const result = await executeHostGenerationTurn(host, bridge, turn, 'instruction');
    expect(result.ok).toBe(false);
    expect(result.nonRetryable).toBe(true);
    bridge.dispose();
  });
});

describe('W2-G abandon/recreate + web guard (P2-8, P0-4)', () => {
  it('abandonAndCreateNewSession carries the origin instruction into the fresh session', () => {
    const domain = new ContinuationDomainService({ agenticMode: false, aiGateway: createGateway(() => completion('x')) });
    const old = domain.createSession({ chatId: 'c1', originInstruction: '主角回城' });
    const fresh = domain.abandonAndCreateNewSession(old.sessionId);
    expect(domain.getSession(old.sessionId)?.status).toBe('abandoned');
    expect(fresh.sessionId).not.toBe(old.sessionId);
    expect(domain.getOriginInstruction(fresh.sessionId)).toBe('主角回城');
    domain.dispose();
  });

  it('web provider is never called when the TT guard rejects the channel (CT-11: only when NO channel is usable)', async () => {
    const provider = vi.fn(async () => 'web text');
    const settings = makeSettingsDomain({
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
      aiGateway: createGateway(() => completion('directive')),
      settings,
      webResearchProvider: provider,
    });
    const session = domain.createSession({ chatId: 'c1', seedOutlines: [makeOutline(0, 1)] });
    const final = await domain.confirmOutlineAndContinue(session.sessionId, async () => ({ ok: true }));
    expect(final.status).toBe('completed');
    expect(provider).not.toHaveBeenCalled();
    domain.dispose();
  });
});

describe('W2-G outline planner fallbacks (P2-10)', () => {
  it('falls back to JSON when XML is structurally incomplete', () => {
    const mixed = [
      '<stage_title>Only Title</stage_title>',
      '{"title":"Json Stage","goal":"Json goal","beats":["b1"],"targetTurns":1}',
    ].join('\n');
    const parsed = parseOutlineFromAiResponse(mixed, 0);
    expect(parsed?.title).toBe('Json Stage');
  });

  it('markdown negative targetTurns falls back to beat count', () => {
    const md = ['标题：M 阶段', '目标：推进', '轮数：-3', '节拍：', '- 第一拍', '- 第二拍'].join('\n');
    const parsed = parseOutlineFromAiResponse(md, 0);
    expect(parsed?.targetTurns).toBe(2);
  });

  it('XML node_goal becomes the beat when a node has no turns', () => {
    const xml = [
      '<stage_title>T</stage_title><stage_goal>G</stage_goal>',
      '<node><node_title>节点一</node_title><node_goal>节点目标X</node_goal></node>',
    ].join('\n');
    const parsed = parseOutlineFromAiResponse(xml, 0);
    expect(parsed?.beats[0]).toContain('节点目标X');
  });
});
