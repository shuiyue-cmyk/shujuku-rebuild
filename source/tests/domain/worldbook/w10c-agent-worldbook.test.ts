import { describe, expect, it, vi } from 'vitest';
import {
  AGENT_WORLDBOOK_CONTROL_SECTION_KEY,
  AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY,
  AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY,
  AgentWorldbookEngine,
  WorldbookDomainService,
  computeCommentHash,
  embedSkillMeta,
  embedTakeoverMeta,
  parseAgentDecisionResponseValue,
  stripSkillMeta,
  type ExtendedAgentDecisionResult,
} from '../../../src/domain/worldbook';
import { createMockAiGateway, createMockHost, createMockSettings, makeEntry } from './test-helpers';

const skillMeta = (skillName: string) => ({
  version: 1 as const,
  skillName,
  summary: `${skillName} summary`,
  triggers: [skillName],
  updatedAt: 100,
  updatedBy: 'manual' as const,
});

describe('w10c PW-34 clearSkillMetas sidecar + legacy', () => {
  it('clears sidecar-only, legacy-embedded, and orphan sidecar metas in one pass', async () => {
    const legacyComment = embedSkillMeta('遗留条目', skillMeta('遗留技能'));
    const { host, state } = createMockHost({
      books: {
        BookA: [
          makeEntry({ uid: 1, comment: '干净条目一', content: '正文一' }),
          makeEntry({ uid: 2, comment: legacyComment, content: '正文二' }),
        ],
      },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY]: {
        BookA: {
          '1': skillMeta('侧车技能'),
          '99': skillMeta('孤儿技能'),
        },
      },
    });
    const engine = new AgentWorldbookEngine({ host, settings });

    const cleared = await engine.clearSkillMetas(['BookA']);

    // uid 1 (sidecar-only) + uid 2 (legacy embedded) + uid 99 (orphan sidecar)
    expect(cleared).toBe(3);
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY]).toEqual({});
    expect(engine.getStoredSkillMeta('BookA', 1)).toBeNull();
    const legacyAfter = state.books.get('BookA')!.find(e => e.uid === 2)!;
    expect(legacyAfter.comment).toBe('遗留条目');
    expect(stripSkillMeta(legacyComment)).toBe('遗留条目');
  });

  it('clearing a taken-over sidecar entry restores its baseline and snapshot', async () => {
    const { host, state } = createMockHost({
      books: { BookA: [makeEntry({ uid: 1, comment: '王国历史', content: '正文', enabled: true, keys: ['王国'] })] },
    });
    const settings = createMockSettings();
    const engine = new AgentWorldbookEngine({ host, settings, clock: { now: () => 42 } });
    await engine.saveSkillMeta('BookA', 1, skillMeta('王国历史'));
    await engine.takeoverWorldbooks(['BookA']);
    expect(state.books.get('BookA')![0]?.enabled).toBe(false);

    const cleared = await engine.clearSkillMetas(['BookA']);

    expect(cleared).toBe(1);
    expect(state.books.get('BookA')![0]?.enabled).toBe(true);
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY]).toEqual({});
    expect(engine.getSnapshotBookNames()).toEqual([]);
  });
});

describe('w10c PW-35 legacy hidden Agent entry migration', () => {
  it('migrates hidden v2 state (control + snapshot), legacy skill meta, and takeover-meta snapshot into sidecar once', async () => {
    const hiddenState = JSON.stringify({
      version: 2,
      kind: 'agent_worldbook_state',
      updatedAt: 1000,
      control: {
        mode: 'agent',
        enabled: true,
        agentApiPreset: 'PresetA',
        worldbookScope: { source: 'manual', manualSelection: ['LegacyBook'] },
      },
      snapshot: {
        active: true,
        selectionSignature: 'LegacyBook',
        books: {
          LegacyBook: [{
            uid: 1,
            takeoverStatus: 'applied',
            previousEnabled: true,
            previousKeys: ['k1'],
            previousType: 'selective',
            commentHash: computeCommentHash('条目一'),
          }],
        },
      },
    });
    const skillComment = embedSkillMeta('条目一', skillMeta('条目一技能'));
    const takenComment = embedTakeoverMeta('条目二', {
      version: 1,
      kind: 'agent_worldbook_takeover',
      originalEnabled: true,
      originalConstant: false,
      originalKeys: ['k2'],
      takenOverAt: 500,
      originalType: 'keyword',
      commentHash: computeCommentHash('条目二'),
    });
    const { host } = createMockHost({
      binding: { primary: 'LegacyBook', additional: [] },
      books: {
        LegacyBook: [
          makeEntry({ uid: 900, comment: 'TavernDB-ACU-AgentWorldbookConfig', content: hiddenState, enabled: false }),
          makeEntry({ uid: 1, comment: skillComment, content: '正文一', enabled: false, keys: ['changed'] }),
          makeEntry({ uid: 2, comment: takenComment, content: '正文二', enabled: false, keys: ['changed2'] }),
        ],
      },
    });
    const settings = createMockSettings();
    const domain = new WorldbookDomainService({ host, settings, clock: { now: () => 7000 } });

    const result = await domain.migrateLegacyHiddenAgentEntriesIfNeeded();

    expect(result.controlMigrated).toBe(true);
    expect(result.snapshotMigrated).toBe(true);
    expect(result.skillMetasMigrated).toBeGreaterThanOrEqual(1);
    expect(result.sourceBookName).toBe('LegacyBook');
    expect(domain.getAgentControlMode()).toBe('agent');
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SECTION_KEY]).toMatchObject({
      mode: 'agent',
      enabled: true,
      agentApiPreset: 'PresetA',
    });
    expect(domain.getStoredSkillMeta('LegacyBook', 1)?.skillName).toBe('条目一技能');
    const snapshot = settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY] as {
      active: boolean;
      selectionSignature: string;
      books: Record<string, Array<{ uid: number | string; previousKeys: string[]; previousEnabled: boolean }>>;
    };
    expect(snapshot.active).toBe(true);
    expect(snapshot.selectionSignature).toBe('LegacyBook');
    expect(snapshot.books['LegacyBook']?.map(entry => entry.uid).sort()).toEqual([1, 2]);
    expect(snapshot.books['LegacyBook']?.find(entry => entry.uid === 2)?.previousKeys).toEqual(['k2']);

    // Idempotent: a second pass writes nothing (sidecar no longer empty).
    const second = await domain.migrateLegacyHiddenAgentEntriesIfNeeded();
    expect(second.controlMigrated).toBe(false);
    expect(second.snapshotMigrated).toBe(false);
    expect(second.skillMetasMigrated).toBe(0);
    expect(second.migrated).toBe(false);

    domain.dispose();
  });

  it('migrates a v1 config-only hidden entry (control without snapshot)', async () => {
    const hiddenV1 = JSON.stringify({
      version: 1,
      kind: 'agent_worldbook_config',
      updatedAt: 10,
      control: { mode: 'passive', agentApiPreset: 'PresetB' },
    });
    const { host } = createMockHost({
      binding: { primary: 'LegacyBook', additional: [] },
      books: {
        LegacyBook: [
          makeEntry({ uid: 900, comment: 'TavernDB-ACU-AgentWorldbookConfig', content: hiddenV1, enabled: false }),
        ],
      },
    });
    const settings = createMockSettings();
    const engine = new AgentWorldbookEngine({ host, settings });

    const result = await engine.migrateLegacyHiddenAgentEntriesIfNeeded(['LegacyBook']);

    expect(result.controlMigrated).toBe(true);
    expect(result.snapshotMigrated).toBe(false);
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SECTION_KEY]).toMatchObject({
      mode: 'passive',
      agentApiPreset: 'PresetB',
    });
  });
});

describe('w10c PW-36 takeover safety', () => {
  it('aborts disabling host entries when the pending snapshot write fails', async () => {
    const skillComment = embedSkillMeta('王国历史', skillMeta('王国历史'));
    const { host, state } = createMockHost({
      books: {
        BookA: [makeEntry({ uid: 1, comment: skillComment, content: '正文', enabled: true, keys: ['王国'] })],
      },
    });
    const settings = createMockSettings();
    vi.spyOn(settings, 'withWrite').mockImplementation(async () => ({
      ok: false,
      persisted: false,
      snapshot: settings.getSnapshot(),
      error: 'forced settings failure',
    }));
    const engine = new AgentWorldbookEngine({ host, settings });

    const result = await engine.takeoverWorldbooks(['BookA']);

    expect(result.ok).toBe(false);
    expect(result.updated).toBe(0);
    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect(result.errors.join(' ')).toContain('snapshot');
    // Host entry untouched in its native state.
    expect(state.books.get('BookA')![0]?.enabled).toBe(true);
    expect(engine.readSnapshotBooksIncludingPending()).toEqual({});
  });

  it('distinguishes pending from applied snapshots on read and restore', async () => {
    const { host, state } = createMockHost({
      books: {
        BookA: [
          makeEntry({ uid: 1, comment: '原生条目', content: '正文一', enabled: true, keys: ['live'] }),
          makeEntry({ uid: 2, comment: '被接管条目', content: '正文二', enabled: false, keys: ['changed'] }),
        ],
      },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY]: {
        active: true,
        selectionSignature: 'BookA',
        updatedAt: 5,
        books: {
          BookA: [
            {
              uid: 1, takeoverStatus: 'pending', previousEnabled: true,
              previousKeys: ['orig1'], previousType: 'selective', commentHash: computeCommentHash('原生条目'),
            },
            {
              uid: 2, takeoverStatus: 'pending', previousEnabled: true,
              previousKeys: ['orig2'], previousType: 'selective', commentHash: computeCommentHash('被接管条目'),
            },
          ],
        },
      },
    });
    const engine = new AgentWorldbookEngine({ host, settings });

    // Public applied-only view hides both pending records.
    expect(engine.readSnapshotBooks()).toEqual({});
    expect(engine.readSnapshotBooksIncludingPending()['BookA']?.map(entry => entry.takeoverStatus))
      .toEqual(['pending', 'pending']);

    const restore = await engine.restoreWorldbooks(['BookA']);

    // uid 1 never reached the host (pending over native): untouched, record dropped.
    const first = state.books.get('BookA')!.find(e => e.uid === 1)!;
    expect(first.enabled).toBe(true);
    expect(first.keys).toEqual(['live']);
    // uid 2 was actually disabled before the crash: restored normally.
    const second = state.books.get('BookA')!.find(e => e.uid === 2)!;
    expect(restore.updated).toBe(1);
    expect(second.enabled).toBe(true);
    expect(second.keys).toEqual(['orig2']);
    expect(engine.readSnapshotBooksIncludingPending()).toEqual({});
  });
});

describe('w10c PW-38 pre-takeover read view + native fallback', () => {
  it('collectWorldbookContext overlays pre-takeover state for regular readers', async () => {
    const { host } = createMockHost({
      books: {
        BookA: [
          makeEntry({ uid: 1, comment: '龙族设定', content: 'Dragon lore body', enabled: false, constant: false, keys: ['changed'] }),
          makeEntry({ uid: 2, comment: '机密设定', content: 'Secret body', enabled: false, constant: false, keys: ['changed2'] }),
        ],
      },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY]: {
        active: true,
        selectionSignature: 'BookA',
        updatedAt: 9,
        books: {
          BookA: [
            {
              uid: 1, takeoverStatus: 'applied', previousEnabled: true,
              previousKeys: ['dragon'], previousType: 'keyword', commentHash: computeCommentHash('龙族设定'),
            },
            {
              uid: 2, takeoverStatus: 'applied', previousEnabled: false,
              previousKeys: [], previousType: 'constant', commentHash: computeCommentHash('机密设定'),
            },
          ],
        },
      },
    });
    const domain = new WorldbookDomainService({ host, settings });

    const collected = await domain.collectWorldbookContext(
      {
        sourceMode: 'manual',
        manualBookNames: ['BookA'],
        includeConstantEntries: true,
        includeKeywordEntries: true,
        excludeDatabaseGenerated: true,
      },
      'a dragon approaches',
    );

    // Pre-takeover: uid 1 was an enabled keyword entry keyed `dragon`;
    // uid 2 was disabled before takeover, so it stays unreadable.
    expect(collected.entries.map(entry => entry.entry.uid)).toEqual([1]);
    expect(collected.entries[0]?.matchedBy).toBe('keyword');
    expect(collected.formattedText).toContain('Dragon lore body');
    expect(collected.formattedText).not.toContain('Secret body');

    domain.dispose();
  });

  it('restoreNativeStateAfterAgentDecisionFailure restores managed entries', async () => {
    const skillComment = embedSkillMeta('王国历史', skillMeta('王国历史'));
    const { host, state } = createMockHost({
      binding: { primary: 'BookA', additional: [] },
      books: {
        BookA: [makeEntry({ uid: 1, comment: skillComment, content: '正文', enabled: true, keys: ['王国'] })],
      },
    });
    const settings = createMockSettings();
    const domain = new WorldbookDomainService({ host, settings, clock: { now: () => 11 } });
    await domain.setAgentControlMode('agent', { bookNames: ['BookA'] });
    expect(state.books.get('BookA')![0]?.enabled).toBe(false);

    const result = await domain.restoreNativeStateAfterAgentDecisionFailure();

    expect(result.updated).toBe(1);
    expect(state.books.get('BookA')![0]?.enabled).toBe(true);
    expect(domain.getSnapshotBookNames()).toEqual([]);

    domain.dispose();
  });
});

describe('w10c PW-39 optional decision channels', () => {
  it('parses taskPlan / plotGreenlights / finalGenerationGreenlights grouped refs', () => {
    const parsed = parseAgentDecisionResponseValue({
      selectedUids: ['1'],
      greenlight: true,
      reasoning: 'ok',
      taskPlan: [{ taskId: 't1', run: false, effectiveStage: 2, effectiveOrder: 3, mode: 'sequential', reason: 'skip' }],
      plotGreenlights: { t1: [{ entries: [1, 2], reason: 'needed' }] },
      finalGenerationGreenlights: [{ bookName: 'BookA', uid: 2, reason: 'final' }],
    });

    expect(parsed?.taskPlan).toEqual([
      { taskId: 't1', run: false, effectiveStage: 2, effectiveOrder: 3, mode: 'sequential', reason: 'skip' },
    ]);
    expect(parsed?.plotGreenlights?.['t1']?.map(ref => ref.uid)).toEqual([1, 2]);
    expect(parsed?.finalGenerationGreenlights).toEqual([
      { bookName: 'BookA', uid: 2, reason: 'final' },
    ]);
  });

  it('evaluateAgentDecision returns optional channels while legacy responses omit them', async () => {
    const { host } = createMockHost({
      binding: { primary: 'MainBook', additional: [] },
      books: {
        MainBook: [
          makeEntry({ uid: 1, comment: '龙息术', content: '烈焰规则' }),
          makeEntry({ uid: 2, comment: '炼金术', content: '药水规则' }),
        ],
      },
    });
    const settings = createMockSettings();
    const planAi = createMockAiGateway(async () => JSON.stringify({
      selectedUids: ['1'],
      greenlight: true,
      reasoning: 'plan',
      taskPlan: [{ taskId: 't1', run: false, reason: 'not now' }],
      plotGreenlights: { t1: [{ entries: [1, 2], reason: 'for task' }] },
      finalGenerationGreenlights: [{ entries: [2], reason: 'final' }],
    }));
    const engine = new AgentWorldbookEngine({ host, settings, aiGateway: planAi.aiGateway });
    await engine.saveSkillMeta('MainBook', 1, { ...skillMeta('Dragon'), triggers: ['龙'] });
    await engine.saveSkillMeta('MainBook', 2, { ...skillMeta('Alchemy'), triggers: ['药水'] });

    const withPlan = await engine.evaluateAgentDecision({ userInput: '龙息' }) as ExtendedAgentDecisionResult;
    expect(withPlan.selectedEntries.map(entry => entry.entry.uid)).toEqual([1]);
    expect(withPlan.taskPlan).toEqual([{ taskId: 't1', run: false, reason: 'not now' }]);
    // Bare-uid refs gain the candidate's book name.
    expect(withPlan.plotGreenlights?.['t1']).toEqual([
      { bookName: 'MainBook', uid: 1, reason: 'for task' },
      { bookName: 'MainBook', uid: 2, reason: 'for task' },
    ]);
    expect(withPlan.finalGenerationGreenlights).toEqual([
      { bookName: 'MainBook', uid: 2, reason: 'final' },
    ]);

    const legacyAi = createMockAiGateway(async () =>
      JSON.stringify({ selectedUids: ['2'], greenlight: true, reasoning: 'legacy' }));
    const legacyEngine = new AgentWorldbookEngine({ host, settings, aiGateway: legacyAi.aiGateway });
    const legacy = await legacyEngine.evaluateAgentDecision({ userInput: '药水' }) as ExtendedAgentDecisionResult;
    expect(legacy.selectedEntries.map(entry => entry.entry.uid)).toEqual([2]);
    expect('taskPlan' in legacy).toBe(false);
    expect('plotGreenlights' in legacy).toBe(false);
    expect('finalGenerationGreenlights' in legacy).toBe(false);
  });
});
