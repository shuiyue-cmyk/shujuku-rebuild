/**
 * W4-F regression tests: continuation runtime/materials/session composables
 * and the support-assistant store (Wave 4 presentation fixes).
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

const hs = vi.hoisted(() => ({
  chatId: 'chat-a',
  sessions: [] as any[],
  materials: [] as any[],
  sections: {} as Record<string, unknown>,
  logEntries: [] as any[],
  writeFails: false,
  askImpl: null as any,
  testConnectionImpl: null as any,
  resolvePresetImpl: null as any,
  // continuation fakes
  createSessionImpl: null as any,
  startOrResumeWithHostImpl: null as any,
  submitImpl: null as any,
  approveImpl: null as any,
  pauseImpl: null as any,
  clearAllImpl: null as any,
  calls: [] as Array<{ name: string; args: any[] }>,
}));

function record(name: string, ...args: any[]): any[] {
  hs.calls.push({ name, args });
  return args;
}

function makeSession(overrides: Record<string, unknown> = {}): any {
  return {
    sessionId: 'sess-1',
    chatId: 'chat-a',
    status: 'paused',
    currentStageIndex: 0,
    currentTurnInStage: 0,
    totalTurnsCompleted: 0,
    maxStages: 6,
    maxDurationMs: 600_000,
    startedAt: 1000,
    outlines: [
      { stageIndex: 0, title: '阶段一', goal: '找到出口', beats: ['摸清守卫', '夺取钥匙'], targetTurns: 2, status: 'awaiting_review' },
    ],
    turnLogs: [
      { stageIndex: 0, turnIndex: 0, instruction: '观察守卫', generatedSummary: '观察守卫换班', timestamp: 2000 },
    ],
    ...overrides,
  };
}

vi.mock('../../src/ui-bridge/runtime-context', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/ui-bridge/runtime-context')>();
  const continuation = {
    listSessions: () => [...hs.sessions],
    getSession: (id: string) => hs.sessions.find((s: any) => s.sessionId === id) ?? null,
    createSession: (opts: any) => {
      record('createSession', opts);
      if (hs.createSessionImpl) return hs.createSessionImpl(opts);
      const session = makeSession({ chatId: opts?.chatId ?? 'chat-a', status: 'drafting', outlines: [], turnLogs: [] });
      hs.sessions = [session];
      return session;
    },
    planStageOutline: async (sid: string, prompt: string) => {
      record('planStageOutline', sid, prompt);
      const session = makeSession({ sessionId: sid, status: 'awaiting_outline_review' });
      hs.sessions = hs.sessions.map((s: any) => (s.sessionId === sid ? session : s));
      return session.outlines[0];
    },
    approveOutline: (sid: string, opts?: any) => {
      record('approveOutline', sid, opts);
      if (hs.approveImpl) return hs.approveImpl(sid, opts);
      return makeSession({ sessionId: sid, status: 'paused' });
    },
    updateStageOutline: (sid: string, outline: any, opts?: any) => {
      record('updateStageOutline', sid, outline, opts);
      return makeSession({ sessionId: sid, status: 'paused', outlines: [outline] });
    },
    saveActiveOutline: (sid: string, outline: any, baseRevision?: number) => {
      record('saveActiveOutline', sid, outline, baseRevision);
      return makeSession({ sessionId: sid, status: 'paused', outlines: [outline] });
    },
    startOrResumeWithHost: async (sid: string, signal?: AbortSignal, opts?: any) => {
      record('startOrResumeWithHost', sid, signal, opts);
      if (hs.startOrResumeWithHostImpl) return hs.startOrResumeWithHostImpl(sid, signal, opts);
      return makeSession({ sessionId: sid, status: 'completed' });
    },
    submitUserInstruction: async (sid: string, text: string, opts?: any) => {
      record('submitUserInstruction', sid, text, opts);
      if (hs.submitImpl) return hs.submitImpl(sid, text, opts);
      return { action: 'planned', session: makeSession({ sessionId: sid, status: 'awaiting_outline_review' }) };
    },
    replanRemaining: async (sid: string) => {
      record('replanRemaining', sid);
      return makeSession({ sessionId: sid }).outlines[0];
    },
    abandonAndCreateNewSession: (sid: string, opts?: any) => {
      record('abandonAndCreateNewSession', sid, opts);
      const session = makeSession({ sessionId: 'sess-2', chatId: opts?.chatId ?? 'chat-a' });
      hs.sessions = [session];
      return session;
    },
    getOriginInstruction: (sid: string) => (sid === 'sess-1' ? '让主角找到出口' : ''),
    getSessionRevision: () => 3,
    subscribeStateChanges: () => () => undefined,
    loadFromHost: () => ({ sessionsLoaded: hs.sessions.length, materialsLoaded: hs.materials.length }),
    flushPersist: async () => true,
    clearAll: (chatId?: string | null) => { record('clearAll', chatId); hs.clearAllImpl?.(chatId); },
    pause: (sid: string) => {
      record('pause', sid);
      if (hs.pauseImpl) return hs.pauseImpl(sid);
      return makeSession({ sessionId: sid, status: 'paused', stopReason: 'manual' });
    },
    stopAfterInflight: (sid: string) => makeSession({ sessionId: sid, status: 'paused' }),
    canResume: () => true,
    listMaterials: () => [...hs.materials],
    getMaterialSnapshot: () => hs.snapshotImpl?.() ?? null,
    upsertMaterial: (material: any) => {
      record('upsertMaterial', material);
      hs.materials = [...hs.materials.filter((m: any) => m.id !== material.id), material];
    },
    repairPendingMaterials: async () => ({ repaired: [], failed: [] }),
  };
  hs.snapshotImpl = null;
  (continuation as any).getMaterialSnapshot = (required?: any, chatId?: any) => {
    if (hs.snapshotImpl) return hs.snapshotImpl(required, chatId);
    return {
      materials: [...hs.materials],
      materialCompletion: { state: 'legacy_unknown', modules: {} },
      pendingFixes: [],
      revisions: {},
    };
  };
  return {
    ...actual,
    getCurrentChatId: () => hs.chatId,
    getUiLogBuffer: () => ({ getEntries: () => [...hs.logEntries] }),
    readSectionFromSettings: (key: string, fallback: unknown) => (key in hs.sections ? hs.sections[key] : fallback),
    writeSectionToSettings: async (key: string, updater: (current: unknown) => unknown, fallback: unknown) => {
      record('writeSectionToSettings', key);
      if (hs.writeFails) return false;
      hs.sections[key] = updater(hs.sections[key] ?? fallback);
      return true;
    },
    onContinuationSessionChanged: () => () => undefined,
    notifyContinuationSessionChanged: () => undefined,
    getUiBridge: () => ({
      runtime: {
        services: {
          host: {
            getChatId: () => hs.chatId,
            getRequestHeaders: () => ({}),
            stopGeneration: () => record('stopGeneration'),
            isHostReady: () => false,
            getChat: () => [],
            setChatMessages: async () => true,
          },
          settings: {
            getActiveIsolationCode: () => '',
            getActiveProfile: () => ({ activeApiPresetId: '', featurePresetIds: {}, sections: {} }),
            resolveApiPreset: (_scope: string, name?: string) => (hs.resolvePresetImpl ? hs.resolvePresetImpl(name) : null),
          },
          ai: {
            complete: async () => ({ content: '', model: '', protocol: 'openai', durationMs: 1, logId: 'x' }),
            testConnection: async (preset: unknown) => {
              record('testConnection', preset);
              if (hs.testConnectionImpl) return hs.testConnectionImpl(preset);
              return { ok: true, latencyMs: 1, model: '', reply: '' };
            },
          },
          continuation,
          supportAssistant: {
            getSettings: () => hs.sections['supportAssistantSettings'],
            listKnowledgeTopics: () => [{ id: 'fill', title: '填表专题' }],
            ask: async (req: any) => {
              record('supportAsk', req);
              if (hs.askImpl) return hs.askImpl(req);
              return { ok: true, reply: '这是回复', consultedTopics: [], diagnosticsAttached: false };
            },
          },
        },
      },
    }),
  };
});

// Extra hoisted field used by the mock factory above.
(hs as any).snapshotImpl = null;

import { useContinuationRuntime } from '../../src/presentation-v2/composables/useContinuationRuntime';
import { useContinuationMaterials } from '../../src/presentation-v2/composables/useContinuationMaterials';
import { useContinuationSession } from '../../src/presentation-v2/composables/useContinuationSession';
import { useSupportAssistantStore } from '../../src/presentation-v2/stores/support-assistant-store';

function callsNamed(name: string): any[][] {
  return hs.calls.filter(c => c.name === name).map(c => c.args);
}

beforeEach(() => {
  hs.chatId = 'chat-a';
  hs.sessions = [];
  hs.materials = [];
  hs.sections = {};
  hs.logEntries = [];
  hs.writeFails = false;
  hs.askImpl = null;
  hs.testConnectionImpl = null;
  hs.resolvePresetImpl = null;
  hs.createSessionImpl = null;
  hs.startOrResumeWithHostImpl = null;
  hs.submitImpl = null;
  hs.approveImpl = null;
  hs.pauseImpl = null;
  hs.clearAllImpl = null;
  (hs as any).snapshotImpl = null;
  hs.calls = [];
  setActivePinia(createPinia());
});

describe('useContinuationRuntime (W4-F)', () => {
  it('task view fills V3 fields: stageNumber, node/turn ids, tempo, origin, live pendingHostTurn', () => {
    hs.sessions = [makeSession({ status: 'running' })];
    const rt = useContinuationRuntime();
    rt.refresh();
    const task = rt.task.value!;
    expect(task.stages[0]!.stageNumber).toBe(1);
    expect(task.originInstruction).toBe('让主角找到出口');
    const revision = task.stages[0]!.revisions[0]!;
    expect(revision.revision).toBe(3);
    expect(revision.outline.tempo).toBe('mixed');
    expect(revision.outline.nodes[0]!.id).toBe('s0-n0');
    expect(revision.outline.nodes[0]!.turns[0]!.id).toBe('s0-n0-t0');
    expect(revision.outline.nodes[0]!.turns[0]!.goal).toBe('摸清守卫');
    expect(revision.outline.nodes[0]!.turns[0]!.pacing).toBeDefined();
    expect(task.pendingHostTurn?.identity.attemptId).toBeTruthy();
    expect(task.pendingHostTurn?.identity.stageId).toBe('stage_0');
    expect(rt.activeStage.value?.stageNumber).toBe(1);
  });

  it('createTask persists originInstruction into the session and keeps it for replan', async () => {
    const rt = useContinuationRuntime();
    rt.originInstruction.value = '主角要逃出禁区';
    await rt.createTask();
    const createArgs = callsNamed('createSession')[0]!;
    expect(createArgs[0].originInstruction).toBe('主角要逃出禁区');
    expect(rt.originInstruction.value).toBe('主角要逃出禁区');
    expect(callsNamed('planStageOutline').length).toBeGreaterThan(0);
  });

  it('continueTask drives the domain host executor and streams onStateChange into the view', async () => {
    hs.sessions = [makeSession({ status: 'paused' })];
    let emitState: ((s: any) => void) | null = null;
    let finishRun: ((s: any) => void) | null = null;
    hs.startOrResumeWithHostImpl = (_sid: string, _signal: AbortSignal, opts: any) => {
      emitState = opts.onStateChange;
      return new Promise<any>((resolve) => { finishRun = resolve; });
    };
    const rt = useContinuationRuntime();
    rt.refresh();
    const run = rt.continueTask();
    expect(rt.busy.value).toBe(true);
    emitState!(makeSession({ status: 'running' }));
    // Mid-run the UI already sees running/awaiting (P1-3), before completion.
    expect(rt.task.value?.status).toBe('running');
    expect(rt.isAwaitingHostResult.value).toBe(true);
    finishRun!(makeSession({ status: 'completed', stopReason: 'completed' }));
    await expect(run).resolves.toBe(true);
    expect(rt.task.value?.status).toBe('completed');
    expect(callsNamed('startOrResumeWithHost').length).toBe(1);
    // The signal handed to the domain is a live AbortSignal (stop wiring).
    expect(callsNamed('startOrResumeWithHost')[0]![1]).toBeInstanceOf(AbortSignal);
  });

  it('stopTask aborts the in-flight run controller and pauses via the domain', async () => {
    hs.sessions = [makeSession({ status: 'paused' })];
    let seenSignal: AbortSignal | null = null;
    hs.startOrResumeWithHostImpl = (_sid: string, signal: AbortSignal) => {
      seenSignal = signal;
      return new Promise<any>((resolve) => {
        signal.addEventListener('abort', () => resolve(makeSession({ status: 'paused', stopReason: 'manual' })), { once: true });
      });
    };
    const rt = useContinuationRuntime();
    rt.refresh();
    const run = rt.continueTask();
    await rt.stopTask();
    expect(seenSignal!.aborted).toBe(true);
    await run;
    expect(callsNamed('pause').length).toBeGreaterThan(0);
  });

  it('sendAgentMessage while running stops first, then submits (never concurrent planning)', async () => {
    hs.sessions = [makeSession({ status: 'running' })];
    const rt = useContinuationRuntime();
    rt.refresh();
    const accepted = await rt.sendAgentMessage('改走密道');
    expect(accepted).toBe(true);
    expect(callsNamed('pause').length).toBeGreaterThan(0);
    const submit = callsNamed('submitUserInstruction')[0]!;
    expect(submit[0]).toBe('sess-1');
    expect(submit[1]).toBe('改走密道');
    expect(submit[2]).toMatchObject({ mode: 'plan' });
    expect(callsNamed('planStageOutline').length).toBe(0);
  });

  it('sendAgentMessage on a completed session refuses instead of appending stages', async () => {
    hs.sessions = [makeSession({ status: 'completed', stopReason: 'completed' })];
    const rt = useContinuationRuntime();
    rt.refresh();
    await expect(rt.sendAgentMessage('继续下一章')).resolves.toBe(false);
    expect(callsNamed('submitUserInstruction').length).toBe(0);
    expect(callsNamed('planStageOutline').length).toBe(0);
  });

  it('acceptOutline strict-validates (empty goal rejected) and autoContinue runs the task', async () => {
    hs.sessions = [makeSession({ status: 'awaiting_outline_review' })];
    const rt = useContinuationRuntime();
    rt.refresh();
    const hollow = { title: 'T', goal: '', totalTurns: 1, nodes: [{ title: 'n', turns: [{ instruction: 'i' }] }] };
    await expect(rt.acceptOutline(hollow, { autoContinue: true })).resolves.toBe(false);
    expect(callsNamed('approveOutline').length).toBe(0);
    expect(callsNamed('startOrResumeWithHost').length).toBe(0);

    const valid = { title: '新大纲', goal: '找到出口', totalTurns: 1, nodes: [{ title: 'n', turns: [{ instruction: '观察守卫' }] }] };
    await expect(rt.acceptOutline(valid, { autoContinue: true })).resolves.toBe(true);
    expect(callsNamed('approveOutline').length).toBe(1);
    expect(callsNamed('startOrResumeWithHost').length).toBe(1);
  });

  it('saveSettings succeeds while a run is busy and reports stale for a switched chat', async () => {
    hs.sessions = [makeSession({ status: 'paused' })];
    let finishRun: ((s: any) => void) | null = null;
    hs.startOrResumeWithHostImpl = () => new Promise<any>((resolve) => { finishRun = resolve; });
    const rt = useContinuationRuntime();
    rt.refresh();
    const run = rt.continueTask();
    expect(rt.busy.value).toBe(true);
    const outcome = await rt.saveSettings(rt.settings.value, 'chat-a');
    expect(outcome).toBe('saved');
    await expect(rt.saveSettings(rt.settings.value, 'chat-b')).resolves.toBe('stale');
    finishRun!(makeSession({ status: 'completed', stopReason: 'completed' }));
    await run;
  });

  it('clearData clears only the current chat scope', async () => {
    hs.sessions = [makeSession({})];
    const rt = useContinuationRuntime();
    rt.refresh();
    await expect(rt.clearData()).resolves.toBe(true);
    expect(callsNamed('clearAll')[0]).toEqual(['chat-a']);
    expect(rt.task.value).toBeNull();
  });

  it('default settings align with upstream #20 defaults (no stored section)', () => {
    const rt = useContinuationRuntime();
    const s = rt.settings.value;
    expect(s.outlinePreview).toBe(false);
    expect(s.autoNextStage).toBe(true);
    expect(s.maxAutomaticStages).toBe(6);
    expect(s.generationRetryLimit).toBe(3);
    expect(s.minGenerationTokens).toBe(1000);
    expect(s.totalDurationMinutes).toBe(0);
    expect(s.webResearch.sources).toMatchObject({ moegirl: true, wikipediaZh: true });
  });

  it('prompt segments round-trip enabled/deletable flags (domain-readable schema)', () => {
    const rt = useContinuationRuntime();
    const bundle = rt.parsePromptBundle(JSON.stringify({
      outlinePrompt: [{ role: 'system', content: '大纲', enabled: false, deletable: true }],
      agentPrompts: { main: [{ role: 'system', content: '主控', enabled: true, deletable: false }] },
    }));
    expect(bundle.outlinePrompt[0]).toMatchObject({ content: '大纲', enabled: false, deletable: true });
    expect(bundle.agentPrompts.main[0]).toMatchObject({ content: '主控', enabled: true, deletable: false });
  });
});

describe('useContinuationMaterials (W4-F)', () => {
  it('snapshot always carries materialCompletion + pendingFixes even on partial domain data', () => {
    (hs as any).snapshotImpl = () => ({ materials: [...hs.materials] });
    const mats = useContinuationMaterials();
    mats.reload();
    expect(mats.snapshot.value).not.toBeNull();
    expect(mats.snapshot.value!.materialCompletion.state).toBe('legacy_unknown');
    expect(mats.snapshot.value!.pendingFixes).toEqual([]);
    expect(mats.snapshot.value!.hooks).toEqual([]);
    expect(mats.loadError.value).toBe('');
  });

  it('structured module record wins over legacy repair cards; javascript: webRef URLs are stripped', () => {
    hs.materials = [
      { id: 'repair_hooks_1', moduleKey: 'hooks', title: '补足', content: '纯文本卡片', updatedAt: 1 },
      { id: 'module:hooks', moduleKey: 'hooks', title: '伏笔账本', content: JSON.stringify([{ id: 'h1', status: 'planted', summary: '秘密' }]), updatedAt: 2 },
      { id: 'module:webRefs', moduleKey: 'webRefs', title: '百科资料库', content: JSON.stringify([{ id: 'w1', title: '设定', url: 'javascript:alert(1)' }, { id: 'w2', title: '正常', url: 'https://example.com/a' }]), updatedAt: 3 },
    ];
    const mats = useContinuationMaterials();
    mats.reload();
    const hooks = mats.snapshot.value!.hooks as any[];
    expect(hooks).toHaveLength(1);
    expect(hooks[0].summary).toBe('秘密');
    const webRefs = mats.snapshot.value!.webRefs as any[];
    expect(webRefs[0].url).toBe('');
    expect(webRefs[1].url).toBe('https://example.com/a');
    // Field snapshot is derived from real records, not an empty shell.
    expect(Object.keys(mats.fieldSnapshot.value.records['hooks'] ?? {}).length).toBeGreaterThan(0);
  });

  it('domain pendingFixes/materialCompletion flow into the view when the domain provides them', () => {
    (hs as any).snapshotImpl = () => ({
      materials: [],
      materialCompletion: { state: 'partial', modules: { hooks: 'pending', infoGap: 'complete_changed' } },
      pendingFixes: [{ module: 'hooks', attempts: 2, violations: [{ message: '缺字段' }], lastError: 'bad', firstFailedAtIndex: 4 }],
      revisions: { hooks: 7 },
    });
    const mats = useContinuationMaterials();
    mats.reload();
    expect(mats.snapshot.value!.materialCompletion.state).toBe('partial');
    expect(mats.snapshot.value!.materialCompletion.modules['hooks']).toBe('pending');
    expect(mats.snapshot.value!.pendingFixes[0]).toMatchObject({ module: 'hooks', attempts: 2 });
    expect(mats.snapshot.value!.revisions.hooks).toBe(7);
  });
});

describe('useContinuationSession (W4-F)', () => {
  it('entries use the full V3 contract (numeric id, at, status, agentName)', () => {
    hs.sessions = [makeSession({ status: 'paused' })];
    const session = useContinuationSession();
    session.hydrate();
    expect(session.entries.value.length).toBeGreaterThan(0);
    for (const entry of session.entries.value) {
      expect(typeof entry.id).toBe('number');
      expect(typeof entry.at).toBe('number');
      expect(new Date(entry.at).toString()).not.toBe('Invalid Date');
      expect(entry.agentName).toBeTruthy();
      expect(['running', 'done', 'failed']).toContain(entry.status);
      expect(typeof entry.ok).toBe('boolean');
    }
    expect(session.entries.value.some(e => e.kind === 'run_started')).toBe(true);
    expect(session.entries.value.some(e => e.detail === '观察守卫换班')).toBe(true);
  });
});

describe('support-assistant store (W4-F)', () => {
  it('offline errors carry a non-empty tag; dead presets are not ready', async () => {
    hs.logEntries = [{ id: 1, timestamp: 42, level: 'error', message: 'boom', detail: '' }];
    hs.resolvePresetImpl = () => null;
    const store = useSupportAssistantStore();
    store.refreshOfflineErrors();
    expect(store.recentErrors[0]!.tag).toBeTruthy();
    await store.updateSettings({ apiSource: 'preset', apiPresetName: '已删除预设' });
    expect(store.apiTargetSummary.ready).toBe(false);
  });

  it('testConnection maps the model reply and avoids duplicated latency in the note', async () => {
    hs.resolvePresetImpl = () => ({ id: 'p1', name: '预设一', endpoint: 'https://api.example.com', model: 'm1' });
    hs.testConnectionImpl = async () => ({ ok: true, latencyMs: 42, model: 'm1', reply: '你好，我在线' });
    const store = useSupportAssistantStore();
    await store.updateSettings({ apiSource: 'preset', apiPresetName: '预设一' });
    await store.testConnection();
    expect(store.testResult?.reply).toBe('你好，我在线');
    expect(store.testResult?.note).toBe('连接成功');
    expect(store.testResult?.elapsedMs).toBe(42);
  });

  it('sendQuestion persists first and passes a fresh settingsOverride snapshot to ask', async () => {
    const store = useSupportAssistantStore();
    await store.updateCustomApiConfig({ url: 'https://fresh.example.com/v1', model: 'fresh-model', apiKey: 'sk-fresh' });
    await store.updateSettings({ apiSource: 'custom', includeDiagnostics: true });
    await store.sendQuestion('怎么填表？');
    const askRequest = callsNamed('supportAsk')[0]![0];
    expect(askRequest.settingsOverride.customApiConfig.url).toBe('https://fresh.example.com/v1');
    expect(askRequest.settingsOverride.customApiConfig.model).toBe('fresh-model');
    expect(askRequest.settingsOverride.includeDiagnostics).toBe(true);
    // writeSection ran before ask (persist awaited before dispatch).
    const names = hs.calls.map(c => c.name);
    expect(names.indexOf('writeSectionToSettings')).toBeLessThan(names.indexOf('supportAsk'));
    expect(store.messages.some(m => m.content === '这是回复')).toBe(true);
  });

  it('settings write failure rolls back to the previous config', async () => {
    const store = useSupportAssistantStore();
    const before = store.settings.customApiConfig.url;
    hs.writeFails = true;
    await expect(store.updateCustomApiConfig({ url: 'https://will-fail.example.com' })).resolves.toBe(false);
    expect(store.settings.customApiConfig.url).toBe(before);
  });

  it('stop during flight ignores the late response entirely', async () => {
    let resolveAsk: ((v: any) => void) | null = null;
    hs.askImpl = () => new Promise<any>((resolve) => { resolveAsk = resolve; });
    const store = useSupportAssistantStore();
    const pending = store.sendQuestion('第一个问题');
    await vi.waitFor(() => { expect(resolveAsk).not.toBeNull(); });
    store.stopRequest();
    resolveAsk!({ ok: true, reply: '迟到的回复', consultedTopics: [], diagnosticsAttached: false });
    await pending;
    expect(store.sending).toBe(false);
    expect(store.messages).toHaveLength(1);
    expect(store.messages[0]!.content).toBe('第一个问题');
  });

  it('clear during flight leaves the conversation empty (late error ignored)', async () => {
    let rejectAsk: ((e: unknown) => void) | null = null;
    hs.askImpl = () => new Promise<any>((_resolve, reject) => { rejectAsk = reject; });
    const store = useSupportAssistantStore();
    const pending = store.sendQuestion('会被清空的问题');
    await vi.waitFor(() => { expect(rejectAsk).not.toBeNull(); });
    store.clearConversation();
    rejectAsk!(new Error('网络失败'));
    await pending;
    expect(store.messages).toEqual([]);
    expect(store.sending).toBe(false);
  });

  it('assistant message carries domain rounds/apiLabel/usage meta', async () => {
    hs.askImpl = async () => ({
      ok: true,
      reply: '查到专题了',
      consultedTopics: ['fill'],
      diagnosticsAttached: true,
      rounds: 3,
      apiLabel: '预设：P',
      model: 'gpt-x',
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    const store = useSupportAssistantStore();
    await store.sendQuestion('问题');
    const assistant = store.messages.find(m => m.role === 'assistant')!;
    expect(assistant.lookupRounds).toBe(3);
    expect(assistant.apiLabel).toBe('预设：P');
    expect(assistant.model).toBe('gpt-x');
    expect(assistant.usage).toMatchObject({ inputTokens: 10 });
    expect(assistant.matchedTopics).toEqual([{ id: 'fill', title: '填表专题' }]);
  });
});
