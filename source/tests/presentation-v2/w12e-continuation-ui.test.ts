/**
 * W12-E regression tests: Smart Continuation UI composables parity with
 * master `d681465c` — V39 default prompts, aligned default settings, strict
 * prompt import validation, V39 rich outline preservation + frozen flag,
 * non-destructive send while running, retry-exhausted toast, real material
 * diagnostics + revision-conflict saves, and live session stream wiring.
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { createApp, defineComponent, nextTick } from 'vue';

const hs = vi.hoisted(() => ({
  chatId: 'chat-a',
  sessions: [] as any[],
  materials: [] as any[],
  sections: {} as Record<string, unknown>,
  hostChat: [] as any[],
  materialRevisions: {} as Record<string, number>,
  originBySession: {} as Record<string, string>,
  stateListeners: new Set<(state: any) => void>(),
  diagnosticsImpl: null as any,
  snapshotImpl: null as any,
  upsertImpl: null as any,
  submitImpl: null as any,
  approveImpl: null as any,
  startOrResumeWithHostImpl: null as any,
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
    totalTurnsCompleted: 1,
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

const RICH_OUTLINE_VIEW = {
  title: '新大纲',
  goal: '找到出口',
  totalTurns: 2,
  tempo: 'surge',
  role: 'escalation',
  timeSpanGoal: '三日后傍晚前',
  nodes: [{
    id: 'node-1',
    title: '潜入',
    goal: '利用换班空隙潜入',
    suggestedTurns: 2,
    turns: [
      {
        id: 'turn-1', goal: '观察守卫换班', instruction: '观察守卫换班',
        pacing: 'pressure', function: 'conflict', mainlineDelta: 'step',
        timeAdvance: 'days', timeAnchor: '入城后的第三日',
      },
      {
        id: 'turn-2', goal: '日常休整', instruction: '日常休整',
        pacing: 'setup', function: 'daily_bond', mainlineDelta: 'hold',
        timeAdvance: 'same_day',
      },
    ],
  }],
};

vi.mock('../../src/ui-bridge/runtime-context', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/ui-bridge/runtime-context')>();
  const continuation = {
    listSessions: () => [...hs.sessions],
    getSession: (id: string) => hs.sessions.find((s: any) => s.sessionId === id) ?? null,
    createSession: (opts: any) => {
      record('createSession', opts);
      const session = makeSession({ chatId: opts?.chatId ?? 'chat-a', status: 'drafting', outlines: [], turnLogs: [] });
      hs.sessions = [session];
      return session;
    },
    planStageOutline: async (sid: string, prompt: string) => {
      record('planStageOutline', sid, prompt);
      return makeSession({ sessionId: sid }).outlines[0];
    },
    approveOutline: (sid: string, opts?: any) => {
      record('approveOutline', sid, opts);
      if (hs.approveImpl) return hs.approveImpl(sid, opts);
      return makeSession({ sessionId: sid, status: 'paused', outlines: [opts?.outline ?? makeSession().outlines[0]] });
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
    getOriginInstruction: (sid: string) => hs.originBySession[sid] ?? '',
    getSessionRevision: () => 2,
    subscribeStateChanges: (listener: (state: any) => void) => {
      hs.stateListeners.add(listener);
      return () => { hs.stateListeners.delete(listener); };
    },
    loadFromHost: () => ({ sessionsLoaded: hs.sessions.length, materialsLoaded: hs.materials.length }),
    flushPersist: async () => true,
    pause: (sid: string) => {
      record('pause', sid);
      return makeSession({ sessionId: sid, status: 'paused', stopReason: 'manual' });
    },
    stopAfterInflight: (sid: string) => makeSession({ sessionId: sid, status: 'paused' }),
    canResume: () => true,
    listMaterials: () => [...hs.materials],
    getMaterialSnapshot: (required?: any, chatId?: any) => {
      record('getMaterialSnapshot', required, chatId);
      if (hs.snapshotImpl) return hs.snapshotImpl(required, chatId);
      return {
        materials: [...hs.materials],
        materialCompletion: { state: 'legacy_unknown', modules: {} },
        pendingFixes: [],
        revisions: { ...hs.materialRevisions },
      };
    },
    getMaterialsDiagnostics: () => (hs.diagnosticsImpl ? hs.diagnosticsImpl() : undefined),
    saveUserMaterial: (material: any, opts?: any) => {
      record('saveUserMaterial', material, opts);
      if (hs.upsertImpl) return hs.upsertImpl(material, opts);
      hs.materials = [...hs.materials.filter((m: any) => m.id !== material.id), material];
      hs.materialRevisions[material.moduleKey] = (hs.materialRevisions[material.moduleKey] ?? 0) + 1;
      return { ok: true, revision: hs.materialRevisions[material.moduleKey] };
    },
    upsertMaterial: (material: any) => {
      record('upsertMaterial', material);
      if (hs.upsertImpl) return hs.upsertImpl(material);
      hs.materials = [...hs.materials.filter((m: any) => m.id !== material.id), material];
      hs.materialRevisions[material.moduleKey] = (hs.materialRevisions[material.moduleKey] ?? 0) + 1;
      return undefined;
    },
    repairPendingMaterials: async () => ({ repaired: [], failed: [] }),
  };
  return {
    ...actual,
    getCurrentChatId: () => hs.chatId,
    readSectionFromSettings: (key: string, fallback: unknown) => (key in hs.sections ? hs.sections[key] : fallback),
    writeSectionToSettings: async (key: string, updater: (current: unknown) => unknown, fallback: unknown) => {
      record('writeSectionToSettings', key);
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
            getChat: () => [...hs.hostChat],
            stopGeneration: () => record('stopGeneration'),
            isHostReady: () => false,
            setChatMessages: async () => true,
          },
          settings: {
            getActiveIsolationCode: () => '',
            getActiveProfile: () => ({ activeApiPresetId: '', featurePresetIds: {}, sections: {} }),
            resolveApiPreset: () => null,
          },
          ai: {
            complete: async () => ({ content: '', model: '', protocol: 'openai', durationMs: 1, logId: 'x' }),
          },
          continuation,
        },
      },
    }),
  };
});

import { useContinuationRuntime } from '../../src/presentation-v2/composables/useContinuationRuntime';
import { useContinuationMaterials } from '../../src/presentation-v2/composables/useContinuationMaterials';
import { useContinuationSession } from '../../src/presentation-v2/composables/useContinuationSession';
import { useToastStore } from '../../src/presentation-v2/stores/toast-store';

function callsNamed(name: string): any[][] {
  return hs.calls.filter(c => c.name === name).map(c => c.args);
}

beforeEach(() => {
  hs.chatId = 'chat-a';
  hs.sessions = [];
  hs.materials = [];
  hs.sections = {};
  hs.hostChat = [];
  hs.materialRevisions = {};
  hs.originBySession = {};
  hs.stateListeners.clear();
  hs.diagnosticsImpl = null;
  hs.snapshotImpl = null;
  hs.upsertImpl = null;
  hs.submitImpl = null;
  hs.approveImpl = null;
  hs.startOrResumeWithHostImpl = null;
  hs.calls = [];
  setActivePinia(createPinia());
});

describe('W12-E defaults & V39 prompts (P0-03/CT-07)', () => {
  it('UI defaults match master: volume plan, pressure cap, windows, budgets, delays, workflow', () => {
    const rt = useContinuationRuntime();
    const s = rt.settings.value;
    expect(s.storyArcVolumePlan).toBe('medium');
    expect(['short', 'medium', 'long', 'custom']).toContain(s.storyArcVolumePlan);
    expect(s.maxConsecutivePressureTurns).toBe(8);
    expect(s.storyWindowFloors).toBe(20);
    expect(s.agentHistoryTokenBudget).toBe(120000);
    expect(s.agentReadTokenBudget).toBe('20%');
    expect(s.agentReadFallbackTokens).toBe(6000);
    expect(s.loopDelaySeconds).toBe(5);
    expect(s.retryDelaySeconds).toBe(3);
    expect(s.workflow).toMatchObject({ autoFixMaxAttempts: 3, reviseLimit: 3, repairMaxExtraReads: 2 });
    expect(s.promptForceDefaultVersion).toContain('v39');
  });

  it('default prompts are the real multi-paragraph V39 Chinese prompts, never one-line stubs', () => {
    const rt = useContinuationRuntime();
    const s = rt.settings.value;
    const joined = (segments: Array<{ content: string }>) => segments.map(seg => seg.content).join('\n');
    expect(joined(s.agentPrompts.main).length).toBeGreaterThan(500);
    expect(joined(s.agentPrompts.main)).toContain('主控');
    expect(joined(s.agentPrompts.arcArchitect).length).toBeGreaterThan(150);
    expect(joined(s.agentPrompts.maintainer).length).toBeGreaterThan(150);
    expect(joined(s.agentPrompts.reviewer)).toContain('verdict');
    expect(joined(s.agentPrompts.reviewer).length).toBeGreaterThan(200);
    expect(joined(s.agentPrompts.requirementsMaintainer)).toContain('requirements');
    expect(joined(s.agentPrompts.requirementsMaintainer).length).toBeGreaterThan(200);
    const outline = joined(s.outlinePrompt);
    expect(outline.length).toBeGreaterThan(800);
    expect(outline).toContain('<stage_tempo>');
    expect(outline).toContain('$STORY_TAIL');
    expect(outline).toContain('$PACING_CONTEXT');
  });

  it('restorePromptDefault brings back real V39 prompts instead of stubs', () => {
    const rt = useContinuationRuntime();
    const base = rt.settings.value;
    const draft = {
      ...base,
      outlinePrompt: [{ role: 'system', content: 'CUSTOM_OVERRIDE' }],
      agentPrompts: {
        ...base.agentPrompts,
        main: [{ role: 'system', content: 'CUSTOM_OVERRIDE' }],
        reviewer: [{ role: 'system', content: 'CUSTOM_OVERRIDE' }],
      },
    };
    const restoredMain = rt.restorePromptDefault(draft, 'agent_main');
    expect(restoredMain.agentPrompts.main[0]?.content).not.toBe('CUSTOM_OVERRIDE');
    expect(restoredMain.agentPrompts.main.map(seg => seg.content).join('\n').length).toBeGreaterThan(500);
    expect(restoredMain.agentPrompts.main.length).toBeGreaterThan(3);
    const restoredOutline = rt.restorePromptDefault(draft, 'outline');
    expect(restoredOutline.outlinePrompt[0]?.content).not.toBe('CUSTOM_OVERRIDE');
    expect(restoredOutline.outlinePrompt.map(seg => seg.content).join('\n')).toContain('<stage_tempo>');
    const restoredReviewer = rt.restorePromptDefault(draft, 'agent_reviewer');
    expect(restoredReviewer.agentPrompts.reviewer[0]?.content).toContain('verdict');
  });
});

describe('W12-E strict prompt import validation (CT-12)', () => {
  it('rejects empty arrays, empty content, invalid roles, unknown fields and malformed payloads', () => {
    const rt = useContinuationRuntime();
    const goodSegment = { role: 'system', content: '大纲提示词正文', enabled: true };
    const badPayloads: string[] = [
      JSON.stringify({ outlinePrompt: [], agentPrompts: { main: [goodSegment] } }),
      JSON.stringify({ outlinePrompt: [{ role: 'system', content: '   ' }], agentPrompts: { main: [goodSegment] } }),
      JSON.stringify({ outlinePrompt: [{ role: 'root', content: 'x' }], agentPrompts: { main: [goodSegment] } }),
      JSON.stringify({ outlinePrompt: [{ role: 'system', content: 'x', surprise: true }], agentPrompts: { main: [goodSegment] } }),
      JSON.stringify({ outlinePrompt: 'not-an-array', agentPrompts: { main: [goodSegment] } }),
      JSON.stringify({ outlinePrompt: [goodSegment], agentPrompts: { main: [] } }),
      JSON.stringify({ outlinePrompt: [goodSegment], agentPrompts: { main: [{ role: 'system', content: 'x', enabled: 'yes' }] } }),
      JSON.stringify({ outlinePrompt: [goodSegment], agentPrompts: { nope: [goodSegment] } }),
      JSON.stringify({ agentPrompts: { main: [goodSegment] } }),
      'not-json',
    ];
    for (const payload of badPayloads) {
      expect(() => rt.parsePromptBundle(payload)).toThrow();
    }
  });

  it('accepts a well-formed bundle and preserves segment flags', () => {
    const rt = useContinuationRuntime();
    const bundle = rt.parsePromptBundle(JSON.stringify({
      outlinePrompt: [{ role: 'system', content: '大纲', enabled: false, deletable: true }],
      agentPrompts: { main: [{ role: 'user', content: '主控', pinned: true }] },
    }));
    expect(bundle.outlinePrompt[0]).toMatchObject({ content: '大纲', enabled: false, deletable: true });
    expect(bundle.agentPrompts.main[0]).toMatchObject({ content: '主控', pinned: true });
    // Absent groups fall back to the real V39 defaults, not stubs.
    expect(bundle.agentPrompts.beatPlanner.map(seg => seg.content).join('\n').length).toBeGreaterThan(100);
  });
});

describe('W12-E V39 rich outline preservation & frozen (P0-04/CT-17)', () => {
  it('task view renders real tempo/role/timeSpanGoal/nodes from the domain outline and freezes a running stage', () => {
    hs.sessions = [makeSession({
      status: 'running',
      currentTurnInStage: 1,
      outlines: [{
        stageIndex: 0, title: '阶段一', goal: '找到出口', beats: ['观察守卫换班', '日常休整', '夺取钥匙'],
        targetTurns: 3, status: 'running',
        tempo: 'surge', role: 'escalation', timeSpanGoal: '三日后傍晚前',
        nodes: RICH_OUTLINE_VIEW.nodes,
      }],
    })];
    const rt = useContinuationRuntime();
    rt.refresh();
    const revision = rt.task.value!.stages[0]!.revisions[0]!;
    expect(revision.outline.tempo).toBe('surge');
    expect(revision.outline.role).toBe('escalation');
    expect(revision.outline.timeSpanGoal).toBe('三日后傍晚前');
    expect(revision.frozen).toBe(true);
    const turn = revision.outline.nodes[0]!.turns[0]!;
    expect(turn.pacing).toBe('pressure');
    expect(turn.function).toBe('conflict');
    expect(turn.mainlineDelta).toBe('step');
    expect(turn.timeAdvance).toBe('days');
    expect(turn.timeAnchor).toBe('入城后的第三日');
    expect(rt.activeStage.value?.activeNodeIndex).toBe(0);
    expect(rt.activeStage.value?.activeTurnIndex).toBe(1);
  });

  it('legacy beats-only outlines keep the mixed fallback and stay unfrozen while awaiting review', () => {
    hs.sessions = [makeSession({ status: 'awaiting_outline_review' })];
    const rt = useContinuationRuntime();
    rt.refresh();
    const revision = rt.task.value!.stages[0]!.revisions[0]!;
    expect(revision.outline.tempo).toBe('mixed');
    expect(revision.frozen).toBe(false);
  });

  it('acceptOutline preserves rich fields into the domain approve call', async () => {
    hs.sessions = [makeSession({ status: 'awaiting_outline_review' })];
    const rt = useContinuationRuntime();
    rt.refresh();
    await expect(rt.acceptOutline(RICH_OUTLINE_VIEW)).resolves.toBe(true);
    const approved = callsNamed('approveOutline')[0]![1].outline;
    expect(approved.tempo).toBe('surge');
    expect(approved.role).toBe('escalation');
    expect(approved.timeSpanGoal).toBe('三日后傍晚前');
    expect(approved.nodes[0].turns[0]).toMatchObject({
      pacing: 'pressure', function: 'conflict', mainlineDelta: 'step', timeAdvance: 'days', timeAnchor: '入城后的第三日',
    });
    expect(approved.beats).toEqual(['观察守卫换班', '日常休整']);
  });

  it('saveActiveOutline preserves rich fields into the domain save call', async () => {
    hs.sessions = [makeSession({ status: 'awaiting_outline_review' })];
    const rt = useContinuationRuntime();
    rt.refresh();
    await expect(rt.saveActiveOutline(RICH_OUTLINE_VIEW, { stageId: 'stage_0', revision: 2 })).resolves.toBe(true);
    const saved = callsNamed('saveActiveOutline')[0]![1];
    expect(saved.tempo).toBe('surge');
    expect(saved.nodes[0].turns[1]).toMatchObject({ pacing: 'setup', function: 'daily_bond' });
  });
});

describe('W12-E send while running & retry-exhausted toast (UI-15)', () => {
  it('delegates to domain submit without force-stopping host generation and tells the user it queued', async () => {
    hs.sessions = [makeSession({ status: 'running' })];
    const rt = useContinuationRuntime();
    rt.refresh();
    await expect(rt.sendAgentMessage('改走密道')).resolves.toBe(true);
    expect(callsNamed('pause').length).toBeGreaterThan(0);
    expect(callsNamed('stopGeneration').length).toBe(0);
    expect(callsNamed('submitUserInstruction').length).toBe(1);
    expect(callsNamed('planStageOutline').length).toBe(0);
    const toast = useToastStore();
    expect(toast.items.some(item => item.text.includes('消息已排队'))).toBe(true);
  });

  it('retry exhaustion shows a muteable:false toast with a「继续」action that resumes, deduped per episode', async () => {
    hs.sessions = [makeSession({ status: 'paused', stopReason: 'generation_retry_exhausted' })];
    const rt = useContinuationRuntime();
    rt.refresh();
    const toast = useToastStore();
    const exhausted = toast.items.filter(item => item.text.includes('重试次数用尽'));
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0]!.action?.label).toBe('继续');
    rt.refresh();
    expect(toast.items.filter(item => item.text.includes('重试次数用尽'))).toHaveLength(1);
    exhausted[0]!.action!.onClick();
    await vi.waitFor(() => {
      expect(callsNamed('startOrResumeWithHost').length).toBeGreaterThan(0);
    });
  });
});

describe('W12-E material diagnostics & revision saves (UI-16/CT-24)', () => {
  it('reads real floor diagnostics from the domain instead of hardcoding empty', () => {
    hs.diagnosticsImpl = () => ({
      candidates: [
        { index: 2, valid: false, problems: ['结构损坏'] },
        { index: 4, valid: true, problems: [] },
      ],
      adoptedIndex: 4,
      salvaged: false,
      checkpointIndex: 4,
      foldedDeltaCount: 0,
    });
    const mats = useContinuationMaterials();
    mats.reload();
    expect(mats.diagnostics.value.adoptedIndex).toBe(4);
    expect(mats.diagnostics.value.candidates).toHaveLength(2);
    expect(mats.diagnostics.value.candidates[0]).toMatchObject({ index: 2, valid: false });
  });

  it('maps real domain floor-anchor diagnostics (settledThroughIndex/anchorFloorIndex) into the view', () => {
    hs.diagnosticsImpl = () => ({
      chatId: 'chat-a',
      settledThroughIndex: 4,
      anchorFloorIndex: 4,
      lastAiFloorIndex: 6,
      floorCount: 7,
    });
    const mats = useContinuationMaterials();
    mats.reload();
    expect(mats.diagnostics.value.adoptedIndex).toBe(4);
    expect(mats.diagnostics.value.checkpointIndex).toBe(4);
    expect(mats.diagnostics.value.candidates).toEqual([{ index: 4, valid: true, problems: [] }]);
  });

  it('falls back to the host floor anchor when the domain has no diagnostics API', () => {
    hs.materials = [{
      id: 'module:hooks', moduleKey: 'hooks', title: '伏笔账本',
      content: JSON.stringify([{ id: 'h1', status: 'planted', summary: '秘密' }]), updatedAt: 2,
    }];
    hs.hostChat = [
      { extra: {} },
      { extra: { udb_v3_continuation: { materials: [{ id: 'module:hooks' }] } } },
    ];
    const mats = useContinuationMaterials();
    mats.reload();
    expect(mats.diagnostics.value.adoptedIndex).toBe(1);
    expect(mats.diagnostics.value.candidates).toEqual([{ index: 1, valid: true, problems: [] }]);
  });

  it('save passes expectedRevision from the loaded snapshot to the domain', async () => {
    hs.materialRevisions = { hooks: 7 };
    const mats = useContinuationMaterials();
    mats.reload();
    mats.updateDraft('hooks', JSON.stringify([{ id: 'h1', status: 'planted', summary: '新伏笔' }]));
    await expect(mats.save('hooks')).resolves.toBe(true);
    const saved = callsNamed('saveUserMaterial')[0]!;
    expect(saved[1].expectedRevision).toBe(7);
    expect(saved[0].expectedRevision).toBe(7);
    expect(saved[0].moduleKey).toBe('hooks');
  });

  it('save rejects with a clear revision-conflict error when the domain revision moved during editing', async () => {
    hs.materialRevisions = { hooks: 7 };
    const mats = useContinuationMaterials();
    mats.reload();
    hs.materialRevisions.hooks = 8;
    mats.updateDraft('hooks', JSON.stringify([{ id: 'h1', status: 'planted', summary: '新伏笔' }]));
    await expect(mats.save('hooks')).resolves.toBe(false);
    expect(mats.modules.hooks.error).toContain('修订冲突');
    expect(callsNamed('upsertMaterial').length).toBe(0);
  });

  it('save rejects schema-invalid drafts without touching the domain', async () => {
    const mats = useContinuationMaterials();
    mats.reload();
    mats.updateDraft('hooks', '[1, 2]');
    await expect(mats.save('hooks')).resolves.toBe(false);
    expect(mats.modules.hooks.error).toContain('必须是对象');
    mats.updateDraft('userRequirements', '["ok", 2]');
    await expect(mats.save('userRequirements')).resolves.toBe(false);
    expect(mats.modules.userRequirements.error).toContain('字符串数组');
    expect(callsNamed('upsertMaterial').length).toBe(0);
  });

  it('surfaces a clear conflict error when the domain rejects the revision', async () => {
    hs.materialRevisions = { hooks: 3 };
    hs.upsertImpl = () => { throw new Error('expected_revision mismatch for hooks'); };
    const mats = useContinuationMaterials();
    mats.reload();
    mats.updateDraft('hooks', JSON.stringify([{ id: 'h1', summary: 'x' }]));
    await expect(mats.save('hooks')).resolves.toBe(false);
    expect(mats.modules.hooks.error).toContain('资料修订冲突');
  });
});

describe('W12-E live session stream (CT-23)', () => {
  it('includes the origin instruction as a user_message and records sent messages', () => {
    hs.sessions = [makeSession({ status: 'paused' })];
    hs.originBySession['sess-1'] = '让主角找到出口';
    const session = useContinuationSession();
    session.hydrate();
    expect(session.entries.value.some(
      e => e.kind === 'user_message' && e.detail === '让主角找到出口' && e.agentName === '用户',
    )).toBe(true);
    session.recordUserMessage('改走密道');
    expect(session.entries.value.some(
      e => e.kind === 'user_message' && e.detail === '改走密道',
    )).toBe(true);
  });

  it('subscribes to domain state changes and streams live progress', async () => {
    hs.sessions = [makeSession({ status: 'paused' })];
    let captured: ReturnType<typeof useContinuationSession> | null = null;
    const app = createApp(defineComponent({
      setup() {
        captured = useContinuationSession();
        return () => null;
      },
    }));
    const el = document.createElement('div');
    document.body.appendChild(el);
    app.mount(el);
    await nextTick();
    expect(hs.stateListeners.size).toBeGreaterThan(0);
    const live = makeSession({
      status: 'running',
      turnLogs: [
        ...makeSession().turnLogs,
        { stageIndex: 0, turnIndex: 1, instruction: '夺取钥匙', generatedSummary: '已夺取钥匙', timestamp: 3000 },
      ],
    });
    for (const listener of [...hs.stateListeners]) listener(live);
    await nextTick();
    expect(captured!.running.value).toBe(true);
    expect(captured!.entries.value.some(e => e.detail === '已夺取钥匙')).toBe(true);
    app.unmount();
    el.remove();
  });
});
