/**
 * @vitest-environment jsdom
 *
 * W4-B regressions: Agent prompt-key/protocol alignment, Skillify
 * skip + batching, scope-switch snapshot restore, Skill-meta deletion
 * restore, favorite mount-copy naming/cleaning, protected-entry
 * filtering, and load-failure surfacing.
 */
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_WORLDBOOK_CONTROL_SECTION_KEY,
  AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY,
  AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY,
  embedSkillMeta,
  embedTakeoverMeta,
  WorldbookDomainService,
} from '../../src/domain/worldbook';
import { useAgentWorldbookEntries } from '../../src/presentation-v2/composables/useAgentWorldbookEntries';
import {
  buildFavoriteCopyEntries,
  buildMountedFavoriteWorldbookName,
  sanitizeFavoriteWorldbookNamePart,
  useFavoriteWorldbooks,
} from '../../src/presentation-v2/composables/useFavoriteWorldbooks';
import { usePlotWorldbookAgentControl } from '../../src/presentation-v2/composables/usePlotWorldbookAgentControl';
import {
  buildWorldbookEntryDisplayView_ACU,
  isWorldbookEntryBlockedByDefault_ACU,
  readAgentSnapshotFromSettings,
  resolveWorldbookEntryTakeoverState_ACU,
  toNumericWorldbookUid,
} from '../../src/presentation-v2/composables/worldbook-entry-display';
import { useToastStore } from '../../src/presentation-v2/stores/toast-store';
import type { UdbAppRuntime } from '../../src/app/contracts';
import { bindUiBridge, unbindUiBridge } from '../../src/ui-bridge/runtime-context';
import {
  createMockAiGateway,
  createMockHost,
  createMockSettings,
  makeEntry,
} from '../domain/worldbook/test-helpers';
import type { WorldbookEntryRecord } from '../../src/core/contracts';

const dialogHarness = vi.hoisted(() => ({
  confirm: vi.fn(async (): Promise<boolean> => true),
  choose: vi.fn(async (): Promise<string | null> => null),
}));
vi.mock('../../src/presentation-v2/stores/dialog-store', () => ({
  useDialogStore: () => ({
    confirm: dialogHarness.confirm,
    choose: dialogHarness.choose,
  }),
}));

const SKILL_MANUAL = embedSkillMeta('手写条目', {
  version: 1,
  skillName: '手写条目',
  summary: '手写摘要不可覆盖',
  triggers: ['手写'],
  updatedAt: 1000,
  updatedBy: 'manual',
});

const SKILL_AI = embedSkillMeta('技能条目', {
  version: 1,
  skillName: '技能条目',
  summary: 'AI 摘要',
  triggers: ['技能'],
  updatedAt: 1000,
  updatedBy: 'ai',
});

function loggerStub(): { debug: () => void; info: () => void; warn: () => void; error: () => void } {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function bindBridge(
  host: ReturnType<typeof createMockHost>['host'],
  settings: ReturnType<typeof createMockSettings>,
  worldbook?: WorldbookDomainService,
): void {
  bindUiBridge({
    services: {
      host,
      settings,
      ...(worldbook ? { worldbook } : {}),
    },
    logger: loggerStub(),
  } as unknown as UdbAppRuntime);
}

describe('w4b worldbook/agent/favorites regressions', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    dialogHarness.confirm.mockReset();
    dialogHarness.confirm.mockResolvedValue(true);
    dialogHarness.choose.mockReset();
    dialogHarness.choose.mockResolvedValue(null);
  });

  afterEach(() => {
    unbindUiBridge();
    vi.restoreAllMocks();
  });

  it('P0-E6: built-in default prompts share the engine JSON protocol (selectedUids/greenlight, skillName/summary/triggers)', async () => {
    const { host } = createMockHost({ binding: { primary: 'Book', additional: [] }, books: { Book: [] } });
    const settings = createMockSettings();
    const worldbook = new WorldbookDomainService({ host, settings });
    bindBridge(host, settings, worldbook);

    const control = usePlotWorldbookAgentControl();
    await control.retryInitialization();

    const decisionText = control.getBuiltInPromptSegments('decision').map(s => s.content).join('\n');
    expect(decisionText).toContain('selectedUids');
    expect(decisionText).toContain('greenlight');
    const skillifyText = control.getBuiltInPromptSegments('skillify').map(s => s.content).join('\n');
    expect(skillifyText).toContain('skillName');
    expect(skillifyText).toContain('summary');
    expect(skillifyText).toContain('triggers');
    expect(skillifyText).not.toContain('description');
    expect(skillifyText).not.toContain('triggerWhen');

    // The live (settings-backed) defaults use the same protocol, not the
    // old divergent description/triggerWhen wording.
    const liveSkillify = control.agentSkillifyPromptSegments.value.map(s => s.content).join('\n');
    expect(liveSkillify).toContain('skillName');

    worldbook.dispose();
  });

  it('P0-E6/upgrade: legacy plotSettings control + decisionPromptSegments keys are read back', async () => {
    const { host } = createMockHost({ binding: { primary: 'LegacyBook', additional: [] }, books: { LegacyBook: [] } });
    const settings = createMockSettings({
      plotSettings: {
        agentWorldbookControl: {
          mode: 'passive',
          enabled: true,
          worldbookScope: { source: 'manual', manualSelection: ['LegacyBook'] },
          decisionPromptSegments: [{ role: 'system', content: 'LEGACY-DECISION', deletable: false }],
        },
        agentPromptTemplates: {
          agentSkillifyPromptSegments: [{ role: 'system', content: 'LEGACY-SKILLIFY', deletable: false }],
        },
        agentWorldbookControlSnapshot: {
          active: true,
          selectionSignature: 'legacy',
          books: { LegacyBook: [{ uid: 7, previousEnabled: true, previousType: 'selective', previousKeys: ['k'] }] },
        },
      },
      agentFavoriteWorldbooks: ['LegacyFav'],
    });
    const worldbook = new WorldbookDomainService({ host, settings });
    bindBridge(host, settings, worldbook);

    const control = usePlotWorldbookAgentControl();
    await control.retryInitialization();
    expect(control.mode.value).toBe('passive');
    expect(control.worldbookScope.value).toEqual({ source: 'manual', manualSelection: ['LegacyBook'] });
    expect(control.agentDecisionPromptSegments.value.map(s => s.content)).toContain('LEGACY-DECISION');
    expect(control.agentSkillifyPromptSegments.value.map(s => s.content)).toContain('LEGACY-SKILLIFY');

    const snapshot = readAgentSnapshotFromSettings();
    expect(snapshot.books['LegacyBook']).toHaveLength(1);

    const favorites = useFavoriteWorldbooks({ skillifyBooks: async () => true });
    await favorites.refresh();
    expect(favorites.favorites.value).toContain('LegacyFav');

    worldbook.dispose();
  });

  it('P0-E6: saving prompt segments writes the canonical agent* keys the engine reads', async () => {
    const { host } = createMockHost({ binding: { primary: 'Book', additional: [] }, books: { Book: [] } });
    const settings = createMockSettings();
    const worldbook = new WorldbookDomainService({ host, settings });
    bindBridge(host, settings, worldbook);

    const control = usePlotWorldbookAgentControl();
    await control.retryInitialization();
    await control.setPromptSegments('skillify', [{ role: 'system', content: 'MY-SKILLIFY', deletable: false }]);

    const saved = settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SECTION_KEY] as Record<string, unknown>;
    const segments = saved['agentSkillifyPromptSegments'] as Array<{ content: string }>;
    expect(segments.map(s => s.content)).toContain('MY-SKILLIFY');

    worldbook.dispose();
  });

  it('recent-context layer alias: decisionRecentContextLayers is honoured when the legacy char key is absent', async () => {
    const { host } = createMockHost({ binding: { primary: 'Book', additional: [] }, books: { Book: [] } });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_CONTROL_SECTION_KEY]: {
        mode: 'disabled',
        contextSettings: { decisionRecentContextLayers: 4 },
      },
    });
    const worldbook = new WorldbookDomainService({ host, settings });
    bindBridge(host, settings, worldbook);

    const control = usePlotWorldbookAgentControl();
    await control.retryInitialization();
    expect(control.contextSettings.value.decisionRecentContextCharLimit).toBe(4);

    worldbook.dispose();
  });

  it('P0-E8: whole-book Skillify skips existing manual Skill meta, batches by skillifyMaxEntries and resumes via cursor', async () => {
    const { host, state } = createMockHost({
      binding: { primary: 'Book', additional: [] },
      books: {
        Book: [
          makeEntry({ uid: 1, comment: '条目一', content: '正文一' }),
          makeEntry({ uid: 2, comment: '条目二', content: '正文二' }),
          makeEntry({ uid: 3, comment: '条目三', content: '正文三' }),
          makeEntry({ uid: 4, comment: SKILL_MANUAL, content: '手写正文' }),
          makeEntry({ uid: 5, comment: '关闭条目', content: '关闭正文', enabled: false }),
          makeEntry({ uid: 6, comment: '常驻条目', content: '常驻正文', constant: true }),
        ],
      },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_CONTROL_SECTION_KEY]: {
        mode: 'disabled',
        enabled: false,
        worldbookScope: { source: 'manual', manualSelection: ['Book'] },
        contextSettings: {
          skillifyMaxEntries: 2,
          skillifyContentPreviewLimit: 1200,
          agentAiMaxRetries: 1,
        },
      },
    });
    const { aiGateway, requests } = createMockAiGateway(async () =>
      JSON.stringify({ skillName: '自动技能', summary: '自动摘要', triggers: ['触发词'] }));
    const worldbook = new WorldbookDomainService({ host, settings, aiGateway, clock: { now: () => 9000 } });
    bindBridge(host, settings, worldbook);

    const toast = useToastStore();
    const successSpy = vi.spyOn(toast, 'success');

    const control = usePlotWorldbookAgentControl();
    await control.retryInitialization();

    await control.skillifyAll();
    expect(requests).toHaveLength(2);
    expect(control.skillifyBatchStats.value).toMatchObject({ remaining: 1, truncated: true, skipped: 1 });
    expect(control.skillifyCursor.value).toBeDefined();
    expect(successSpy).toHaveBeenCalledWith(expect.stringContaining('跳过 1 条'), expect.objectContaining({ muteable: false }));
    expect(successSpy).toHaveBeenCalledWith(expect.stringContaining('还有 1 条待处理'), expect.anything());

    const manualAfter = state.books.get('Book')?.find(e => e.uid === 4);
    expect(manualAfter?.comment).toContain('手写摘要不可覆盖');
    expect(state.books.get('Book')?.find(e => e.uid === 5)?.comment).toBe('关闭条目');

    await control.skillifyAll();
    expect(requests).toHaveLength(3);
    expect(control.skillifyBatchStats.value).toMatchObject({ remaining: 0, truncated: false });
    expect(control.skillifyCursor.value).toBeUndefined();
    // Skillify writes sidecar storage only: visible titles stay clean.
    expect(state.books.get('Book')?.find(e => e.uid === 1)?.comment).toBe('条目一');
    expect(state.books.get('Book')?.find(e => e.uid === 3)?.comment).toBe('条目三');
    expect(state.books.get('Book')?.find(e => e.uid === 1)?.comment).not.toContain('ACU_SKILL_META_START');
    expect(worldbook.getStoredSkillMeta('Book', 1)?.summary).toBe('自动摘要');
    expect(worldbook.getStoredSkillMeta('Book', 3)?.summary).toBe('自动摘要');
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY]).toMatchObject({
      Book: { '1': { summary: '自动摘要' }, '3': { summary: '自动摘要' } },
    });

    worldbook.dispose();
  });

  it('P0-E9: scope switch while Agent is on restores the old book and takes over the new book', async () => {
    const { host, state } = createMockHost({
      binding: { primary: 'BookA', additional: [] },
      books: {
        BookA: [makeEntry({ uid: 1, comment: SKILL_AI, content: 'A 正文' })],
        BookB: [makeEntry({ uid: 1, comment: SKILL_AI, content: 'B 正文' })],
      },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_CONTROL_SECTION_KEY]: {
        mode: 'disabled',
        enabled: false,
        worldbookScope: { source: 'manual', manualSelection: ['BookA'] },
      },
    });
    const worldbook = new WorldbookDomainService({ host, settings, clock: { now: () => 5000 } });
    bindBridge(host, settings, worldbook);

    const control = usePlotWorldbookAgentControl();
    await control.retryInitialization();
    await control.setMode('agent');
    expect(state.books.get('BookA')?.[0]?.enabled).toBe(false);

    await control.setWorldbookScope('manual', ['BookB']);
    expect(state.books.get('BookA')?.[0]?.enabled).toBe(true);
    expect(state.books.get('BookB')?.[0]?.enabled).toBe(false);
    expect(Object.keys(readAgentSnapshotFromSettings().books)).toEqual(['BookB']);

    worldbook.dispose();
  });

  it('P0-E9: disabling Agent passes the snapshot-union book list so out-of-scope books are restored', async () => {
    const { host, state } = createMockHost({
      binding: { primary: 'BookA', additional: [] },
      books: {
        BookA: [makeEntry({ uid: 1, comment: SKILL_AI, content: 'A 正文' })],
        BookB: [makeEntry({ uid: 1, comment: SKILL_AI, content: 'B 正文' })],
      },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_CONTROL_SECTION_KEY]: {
        mode: 'disabled',
        enabled: false,
        worldbookScope: { source: 'manual', manualSelection: ['BookA'] },
      },
    });
    const worldbook = new WorldbookDomainService({ host, settings, clock: { now: () => 5000 } });
    bindBridge(host, settings, worldbook);

    const control = usePlotWorldbookAgentControl();
    await control.retryInitialization();
    await control.setMode('agent');
    expect(state.books.get('BookA')?.[0]?.enabled).toBe(false);

    // Simulate an out-of-band scope edit (settings changed without the
    // control composable running its sync), then disable via the composable.
    await settings.withWrite((draft) => {
      const profile = draft.profiles[settings.getActiveIsolationCode()]!;
      const section = profile.sections[AGENT_WORLDBOOK_CONTROL_SECTION_KEY] as Record<string, unknown>;
      profile.sections[AGENT_WORLDBOOK_CONTROL_SECTION_KEY] = {
        ...section,
        worldbookScope: { source: 'manual', manualSelection: ['BookB'] },
      };
    });
    await control.refresh();

    const spy = vi.spyOn(worldbook, 'setAgentControlMode');
    await control.setMode('disabled');
    const disableCall = spy.mock.calls.find(call => call[0] === 'disabled');
    expect(disableCall?.[1]?.bookNames).toContain('BookA');
    expect(state.books.get('BookA')?.[0]?.enabled).toBe(true);

    worldbook.dispose();
  });

  it('P0-E9: deleting Skill meta of a taken-over entry restores its baseline and cleans the snapshot', async () => {
    const takenComment = embedTakeoverMeta(SKILL_AI, {
      version: 1,
      kind: 'agent_worldbook_takeover',
      originalEnabled: true,
      originalConstant: false,
      originalKeys: ['技能'],
      takenOverAt: 2000,
    });
    const { host, state } = createMockHost({
      binding: { primary: 'BookA', additional: [] },
      books: { BookA: [makeEntry({ uid: 1, comment: takenComment, content: 'A 正文', enabled: false })] },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_CONTROL_SECTION_KEY]: {
        mode: 'agent',
        enabled: true,
        worldbookScope: { source: 'manual', manualSelection: ['BookA'] },
      },
      [AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY]: {
        active: true,
        selectionSignature: 'BookA',
        books: { BookA: [{ uid: 1, previousEnabled: true, previousType: 'selective', previousKeys: ['技能'] }] },
      },
    });
    const worldbook = new WorldbookDomainService({ host, settings });
    bindBridge(host, settings, worldbook);

    const control = usePlotWorldbookAgentControl();
    await control.retryInitialization();
    const entriesApi = useAgentWorldbookEntries({
      onSkillMetaChanged: control.syncAgentWorldbookTakeoverAfterSkillChange,
    });
    await entriesApi.deleteEntrySkillMeta('BookA', 1);

    const restored = state.books.get('BookA')?.[0];
    expect(restored?.enabled).toBe(true);
    expect(restored?.comment).not.toContain('ACU_SKILL_META_START');
    expect(restored?.comment).not.toContain('ACU_AGENT_WORLDBOOK_TAKEOVER_META_START');
    expect(readAgentSnapshotFromSettings().books['BookA'] ?? []).toHaveLength(0);

    worldbook.dispose();
  });

  it('deleting Skill meta in non-Agent mode resolves cleanly (no false active-snapshot failure)', async () => {
    const { host, state } = createMockHost({
      binding: { primary: 'BookA', additional: [] },
      books: { BookA: [makeEntry({ uid: 1, comment: SKILL_AI, content: 'A 正文' })] },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_CONTROL_SECTION_KEY]: {
        mode: 'disabled',
        enabled: false,
        worldbookScope: { source: 'manual', manualSelection: ['BookA'] },
      },
    });
    const worldbook = new WorldbookDomainService({ host, settings });
    bindBridge(host, settings, worldbook);

    const control = usePlotWorldbookAgentControl();
    await control.retryInitialization();
    const entriesApi = useAgentWorldbookEntries({
      onSkillMetaChanged: control.syncAgentWorldbookTakeoverAfterSkillChange,
    });

    await expect(entriesApi.deleteEntrySkillMeta('BookA', 1)).resolves.toBeUndefined();
    const restored = state.books.get('BookA')?.[0];
    expect(restored?.enabled).toBe(true);
    expect(restored?.comment).not.toContain('ACU_SKILL_META_START');

    worldbook.dispose();
  });

  it('protected Agent entries are filtered out of the Agent entry list and favorite status counts', async () => {
    const { host } = createMockHost({
      binding: { primary: 'BookX', additional: [] },
      books: {
        BookX: [
          makeEntry({ uid: 1, comment: '普通条目', content: '普通正文' }),
          makeEntry({ uid: 2, comment: 'TavernDB-ACU-AgentWorldbookConfig', content: '{}' }),
          makeEntry({ uid: 3, comment: 'TavernDB-ACU-AgentGreenlight', content: '绿灯残留' }),
          makeEntry({ uid: 4, comment: 'TavernDB-ACU-OutlineTable', content: '大纲' }),
        ],
      },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_CONTROL_SECTION_KEY]: {
        mode: 'disabled',
        worldbookScope: { source: 'manual', manualSelection: ['BookX'] },
      },
      favoriteWorldbooks: ['BookX'],
    });
    const worldbook = new WorldbookDomainService({ host, settings });
    bindBridge(host, settings, worldbook);

    const entriesApi = useAgentWorldbookEntries();
    await entriesApi.loadEntries();
    const uids = (entriesApi.groups.value[0]?.entries ?? []).map(e => e.uid);
    expect(uids).toEqual([1]);

    const favorites = useFavoriteWorldbooks({ skillifyBooks: async () => true });
    await favorites.refresh();
    expect(favorites.statuses.value['BookX']).toMatchObject({ exists: true, candidateCount: 1, skilledCount: 0 });

    worldbook.dispose();
  });

  it('agent entry load failure surfaces as error and preserves the previous groups', async () => {
    const { host } = createMockHost({
      binding: { primary: 'BookX', additional: [] },
      books: { BookX: [makeEntry({ uid: 1, comment: '普通条目', content: '普通正文' })] },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_CONTROL_SECTION_KEY]: {
        mode: 'disabled',
        worldbookScope: { source: 'manual', manualSelection: ['BookX'] },
      },
    });
    const worldbook = new WorldbookDomainService({ host, settings });
    bindBridge(host, settings, worldbook);

    const entriesApi = useAgentWorldbookEntries();
    await entriesApi.loadEntries();
    expect(entriesApi.groups.value[0]?.entries.map(e => e.uid)).toEqual([1]);

    Object.assign(host, {
      getWorldbookEntries: async (): Promise<WorldbookEntryRecord[]> => { throw new Error('boom'); },
    });
    await entriesApi.loadEntries();
    expect(entriesApi.status.value).toBe('error');
    expect(entriesApi.error.value).toContain('部分世界书读取失败');
    expect(entriesApi.groups.value[0]?.entries.map(e => e.uid)).toEqual([1]);

    worldbook.dispose();
  });

  it('favorite mount naming restores the baseline sanitiser and source-character order', () => {
    expect(sanitizeFavoriteWorldbookNamePart('a/b:c*d?e"f<g>h|i')).toBe('a_b_c_d_e_f_g_h_i');
    expect(sanitizeFavoriteWorldbookNamePart('书名. . ')).toBe('书名');
    expect(buildMountedFavoriteWorldbookName('战斗技能', '艾琳')).toBe('战斗技能-艾琳');
    expect(buildMountedFavoriteWorldbookName('a/b', 'c?d')).toBe('a_b-c_d');
  });

  it('favorite copy cleaning drops DB/Agent runtime entries and restores taken-over baselines', () => {
    const takenComment = embedTakeoverMeta(SKILL_AI, {
      version: 1,
      kind: 'agent_worldbook_takeover',
      originalEnabled: true,
      originalConstant: false,
      originalKeys: ['技能'],
      takenOverAt: 2000,
      originalType: 'vectorized',
      commentHash: 'x',
    });
    const cleaned = buildFavoriteCopyEntries([
      makeEntry({ uid: 1, comment: takenComment, content: '正文', enabled: false, constant: true, keys: ['残留'] }),
      makeEntry({ uid: 2, comment: 'TavernDB-ACU-OutlineTable', content: '大纲' }),
      makeEntry({ uid: 3, comment: 'TavernDB-ACU-AgentWorldbookSnapshot', content: '{}' }),
      makeEntry({ uid: 4, comment: 'TavernDB-ACU-AgentGreenlight', content: '绿灯' }),
      makeEntry({ uid: 5, comment: '普通', content: '普通正文' }),
    ]);
    expect(cleaned.map(e => e.uid)).toEqual([1, 5]);
    const restored = cleaned[0]!;
    expect(restored.enabled).toBe(true);
    expect(restored.constant).toBe(false);
    expect(restored.keys).toEqual(['技能']);
    expect(restored.comment).not.toContain('ACU_AGENT_WORLDBOOK_TAKEOVER_META_START');
    expect(restored.comment).toContain('ACU_SKILL_META_START');
    expect(restored.raw?.['type']).toBe('vectorized');
  });

  function patchFavoriteHost(
    host: ReturnType<typeof createMockHost>['host'],
    state: ReturnType<typeof createMockHost>['state'],
  ): { createWorldbook: ReturnType<typeof vi.fn>; bindWorldbookToCharacter: ReturnType<typeof vi.fn> } {
    const createWorldbook = vi.fn(async (name: string, entries?: readonly Partial<WorldbookEntryRecord>[]): Promise<boolean> => {
      state.books.set(name, (entries ?? []).map(e => makeEntry({ ...e })));
      return true;
    });
    const bindWorldbookToCharacter = vi.fn(async (): Promise<boolean> => true);
    Object.assign(host, {
      createWorldbook,
      bindWorldbookToCharacter,
      getCurrentCharacter: () => ({ id: 'char-1', name: '艾琳', raw: {} }),
    });
    return { createWorldbook, bindWorldbookToCharacter };
  }

  it('mountSelected creates a clean baseline-named copy and binds it', async () => {
    const takenComment = embedTakeoverMeta(SKILL_AI, {
      version: 1, kind: 'agent_worldbook_takeover', originalEnabled: true,
      originalConstant: false, originalKeys: ['技能'], takenOverAt: 2000,
    });
    const { host, state } = createMockHost({
      binding: { primary: '主书', additional: [] },
      books: {
        '战斗书': [
          makeEntry({ uid: 1, comment: takenComment, content: '被接管正文', enabled: false }),
          makeEntry({ uid: 2, comment: 'TavernDB-ACU-AgentWorldbookConfig', content: '{}' }),
        ],
      },
    });
    const { createWorldbook, bindWorldbookToCharacter } = patchFavoriteHost(host, state);
    const settings = createMockSettings({ favoriteWorldbooks: ['战斗书'] });
    const worldbook = new WorldbookDomainService({ host, settings });
    bindBridge(host, settings, worldbook);

    const favorites = useFavoriteWorldbooks({ skillifyBooks: async () => true });
    await favorites.refresh();
    favorites.toggleSelected('战斗书', true);
    const ok = await favorites.mountSelected();

    expect(ok).toBe(true);
    expect(createWorldbook).toHaveBeenCalledTimes(1);
    const [targetName, copiedEntries] = createWorldbook.mock.calls[0] as [string, WorldbookEntryRecord[]];
    expect(targetName).toBe('战斗书-艾琳');
    expect(copiedEntries).toHaveLength(1);
    expect(copiedEntries[0]?.enabled).toBe(true);
    expect(bindWorldbookToCharacter).toHaveBeenCalledWith('战斗书-艾琳');

    worldbook.dispose();
  });

  it('mountSelected recognises the legacy reversed copy name instead of duplicating it', async () => {
    const { host, state } = createMockHost({
      binding: { primary: '主书', additional: [] },
      books: {
        '战斗书': [makeEntry({ uid: 1, comment: '正文', content: '源正文' })],
        '艾琳 - 战斗书': [makeEntry({ uid: 1, comment: '正文', content: '旧副本正文' })],
      },
    });
    const { createWorldbook, bindWorldbookToCharacter } = patchFavoriteHost(host, state);
    const settings = createMockSettings({ favoriteWorldbooks: ['战斗书'] });
    const worldbook = new WorldbookDomainService({ host, settings });
    bindBridge(host, settings, worldbook);
    dialogHarness.choose.mockResolvedValue('keep');

    const favorites = useFavoriteWorldbooks({ skillifyBooks: async () => true });
    await favorites.refresh();
    favorites.toggleSelected('战斗书', true);
    await favorites.mountSelected();

    expect(createWorldbook).not.toHaveBeenCalled();
    expect(bindWorldbookToCharacter).toHaveBeenCalledWith('艾琳 - 战斗书');

    worldbook.dispose();
  });

  it('mountSelected overwrite fully replaces the copy (stale entries removed) and checks write results', async () => {
    const { host, state } = createMockHost({
      binding: { primary: '主书', additional: [] },
      books: {
        '战斗书': [makeEntry({ uid: 1, comment: '正文', content: '源的新正文' })],
        '战斗书-艾琳': [
          makeEntry({ uid: 1, comment: '正文', content: '副本旧正文' }),
          makeEntry({ uid: 99, comment: '已删条目', content: '源书已不存在' }),
        ],
      },
    });
    patchFavoriteHost(host, state);
    const settings = createMockSettings({ favoriteWorldbooks: ['战斗书'] });
    const worldbook = new WorldbookDomainService({ host, settings });
    bindBridge(host, settings, worldbook);
    dialogHarness.choose.mockResolvedValue('overwrite');

    const favorites = useFavoriteWorldbooks({ skillifyBooks: async () => true });
    await favorites.refresh();
    favorites.toggleSelected('战斗书', true);
    await favorites.mountSelected();

    const target = state.books.get('战斗书-艾琳') ?? [];
    expect(target.map(e => e.uid)).toEqual([1]);
    expect(target[0]?.content).toBe('源的新正文');

    worldbook.dispose();
  });

  it('mountSelected fails loudly when the source book no longer exists (no empty copy)', async () => {
    const { host, state } = createMockHost({
      binding: { primary: '主书', additional: [] },
      books: { '主书': [makeEntry({ uid: 1, comment: '正文', content: '正文' })] },
    });
    const { createWorldbook } = patchFavoriteHost(host, state);
    const settings = createMockSettings({ favoriteWorldbooks: ['已被删除的书'] });
    const worldbook = new WorldbookDomainService({ host, settings });
    bindBridge(host, settings, worldbook);

    const toast = useToastStore();
    const warningSpy = vi.spyOn(toast, 'warning');

    const favorites = useFavoriteWorldbooks({ skillifyBooks: async () => true });
    await favorites.refresh();
    favorites.toggleSelected('已被删除的书', true);
    const ok = await favorites.mountSelected();

    expect(ok).toBe(false);
    expect(createWorldbook).not.toHaveBeenCalled();
    expect(warningSpy).toHaveBeenCalledWith(expect.stringContaining('找不到常用世界书'), expect.anything());

    worldbook.dispose();
  });

  it('stale snapshot without takeover meta no longer forces taken_over badge or snapshot originals', () => {
    const entry = makeEntry({ uid: 5, comment: SKILL_AI, content: '正文', enabled: true, keys: ['当前键'] });
    const snapshotEntry = { uid: 5, previousEnabled: false, previousType: 'constant', previousKeys: ['旧键'] };
    expect(resolveWorldbookEntryTakeoverState_ACU(entry, true, snapshotEntry)).toBe('skill_ready');
    const view = buildWorldbookEntryDisplayView_ACU(entry, snapshotEntry);
    expect(view.enabled).toBe(true);
    expect(view.keys).toEqual(['当前键']);
  });

  it('toNumericWorldbookUid keeps numeric uids and distinguishes non-numeric string uids', () => {
    expect(toNumericWorldbookUid(42)).toBe(42);
    expect(toNumericWorldbookUid('42')).toBe(42);
    const a = toNumericWorldbookUid('uid-abc');
    const b = toNumericWorldbookUid('uid-def');
    expect(a).not.toBe(0);
    expect(b).not.toBe(0);
    expect(a).not.toBe(b);
    expect(toNumericWorldbookUid('uid-abc')).toBe(a);
  });

  it('P1-11: overwrite sends existing UIDs via set and new UIDs via create (TavernHelper drops unknown UIDs in set)', async () => {
    const { host, state } = createMockHost({
      binding: { primary: '主书', additional: [] },
      books: {
        '战斗书': [
          makeEntry({ uid: 1, comment: '正文', content: '源的新正文' }),
          makeEntry({ uid: 2, comment: '新增条目', content: '源的新增正文' }),
        ],
        '战斗书-艾琳': [
          makeEntry({ uid: 1, comment: '正文', content: '副本旧正文' }),
          makeEntry({ uid: 99, comment: '已删条目', content: '源书已不存在' }),
        ],
      },
    });
    const { bindWorldbookToCharacter } = patchFavoriteHost(host, state);
    // TavernHelper semantics: setLorebookEntries only updates UIDs that
    // already exist in the target book; unknown UIDs are silently dropped.
    const originalCreateWorldbookEntries = host.createWorldbookEntries;
    const setWorldbookEntries = vi.fn(async (bookName: string, updates: readonly WorldbookEntryRecord[]): Promise<boolean> => {
      const list = state.books.get(bookName);
      if (!list) return false;
      const next = list.slice();
      for (const upd of updates) {
        const idx = next.findIndex(e => String(e.uid) === String(upd.uid));
        if (idx >= 0) {
          next[idx] = {
            ...upd,
            keys: upd.keys.slice(),
            secondaryKeys: upd.secondaryKeys.slice(),
            ...(upd.raw ? { raw: { ...upd.raw } } : {}),
          };
        }
      }
      state.books.set(bookName, next);
      return true;
    });
    const createWorldbookEntries = vi.fn(async (bookName: string, entries: readonly Partial<WorldbookEntryRecord>[]): Promise<boolean> =>
      originalCreateWorldbookEntries(bookName, entries));
    Object.assign(host, { setWorldbookEntries, createWorldbookEntries });

    const settings = createMockSettings({ favoriteWorldbooks: ['战斗书'] });
    const worldbook = new WorldbookDomainService({ host, settings });
    bindBridge(host, settings, worldbook);
    dialogHarness.choose.mockResolvedValue('overwrite');

    const favorites = useFavoriteWorldbooks({ skillifyBooks: async () => true });
    await favorites.refresh();
    favorites.toggleSelected('战斗书', true);
    const ok = await favorites.mountSelected();

    expect(ok).toBe(true);
    expect(setWorldbookEntries).toHaveBeenCalledTimes(1);
    expect((setWorldbookEntries.mock.calls[0]?.[1] ?? []).map(e => e.uid)).toEqual([1]);
    expect(createWorldbookEntries).toHaveBeenCalledTimes(1);
    expect((createWorldbookEntries.mock.calls[0]?.[1] ?? []).map(e => e.uid)).toEqual([2]);
    const target = state.books.get('战斗书-艾琳') ?? [];
    expect(target.map(e => e.uid)).toEqual([1, 2]);
    expect(target.find(e => e.uid === 1)?.content).toBe('源的新正文');
    expect(target.find(e => e.uid === 2)?.content).toBe('源的新增正文');
    expect(bindWorldbookToCharacter).toHaveBeenCalledWith('战斗书-艾琳');

    worldbook.dispose();
  });

  it('P1-11: overwrite fails loudly when creating newly added entries fails', async () => {
    const { host, state } = createMockHost({
      binding: { primary: '主书', additional: [] },
      books: {
        '战斗书': [
          makeEntry({ uid: 1, comment: '正文', content: '源的新正文' }),
          makeEntry({ uid: 2, comment: '新增条目', content: '源的新增正文' }),
        ],
        '战斗书-艾琳': [makeEntry({ uid: 1, comment: '正文', content: '副本旧正文' })],
      },
    });
    const { bindWorldbookToCharacter } = patchFavoriteHost(host, state);
    state.failCreateWorldbook = true;
    const settings = createMockSettings({ favoriteWorldbooks: ['战斗书'] });
    const worldbook = new WorldbookDomainService({ host, settings });
    bindBridge(host, settings, worldbook);
    dialogHarness.choose.mockResolvedValue('overwrite');

    const toast = useToastStore();
    const warningSpy = vi.spyOn(toast, 'warning');

    const favorites = useFavoriteWorldbooks({ skillifyBooks: async () => true });
    await favorites.refresh();
    favorites.toggleSelected('战斗书', true);
    const ok = await favorites.mountSelected();

    expect(ok).toBe(false);
    expect(bindWorldbookToCharacter).not.toHaveBeenCalled();
    expect(warningSpy).toHaveBeenCalledWith(expect.stringContaining('覆盖副本世界书失败'), expect.anything());
    expect(state.books.get('战斗书-艾琳')?.map(e => e.uid)).toEqual([1]);

    worldbook.dispose();
  });

  it('P1-12: Skill/Takeover metadata mentioning blocked words does not falsely block a clean entry', () => {
    const skilled = embedSkillMeta('普通条目', {
      version: 1,
      skillName: '普通条目',
      summary: '规则与状态说明（含 status/ruless 词）',
      triggers: ['状态', '规则'],
      updatedAt: 1000,
      updatedBy: 'ai',
    });
    expect(isWorldbookEntryBlockedByDefault_ACU(makeEntry({ uid: 1, comment: skilled }))).toBe(false);

    const takenOver = embedTakeoverMeta('普通条目', {
      version: 1,
      kind: 'agent_worldbook_takeover',
      originalEnabled: true,
      originalConstant: false,
      originalKeys: ['状态', '规则'],
      takenOverAt: 2000,
    });
    expect(isWorldbookEntryBlockedByDefault_ACU(makeEntry({ uid: 2, comment: takenOver }))).toBe(false);

    // Positive controls: blocked words in the visible entry name still block,
    // even when the entry also carries (clean) Skill metadata.
    expect(isWorldbookEntryBlockedByDefault_ACU(makeEntry({ uid: 3, comment: '规则条目' }))).toBe(true);
    const blockedSkilled = embedSkillMeta('状态条目', {
      version: 1,
      skillName: '状态条目',
      summary: '干净摘要',
      triggers: ['干净'],
      updatedAt: 1000,
      updatedBy: 'ai',
    });
    expect(isWorldbookEntryBlockedByDefault_ACU(makeEntry({ uid: 4, comment: blockedSkilled }))).toBe(true);
    expect(isWorldbookEntryBlockedByDefault_ACU(makeEntry({ uid: 5, comment: '普通条目' }))).toBe(false);
  });

  it('P2-17: multi-book Skillify breaks out of the book loop when a book truncates', async () => {
    const { host, state } = createMockHost({
      binding: { primary: 'BookA', additional: [] },
      books: {
        BookA: [
          makeEntry({ uid: 1, comment: 'A一', content: 'A正文一' }),
          makeEntry({ uid: 2, comment: 'A二', content: 'A正文二' }),
          makeEntry({ uid: 3, comment: 'A三', content: 'A正文三' }),
        ],
        BookB: [
          makeEntry({ uid: 1, comment: 'B一', content: 'B正文一' }),
          makeEntry({ uid: 2, comment: 'B二', content: 'B正文二' }),
        ],
      },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_CONTROL_SECTION_KEY]: {
        mode: 'disabled',
        enabled: false,
        worldbookScope: { source: 'manual', manualSelection: ['BookA', 'BookB'] },
        contextSettings: {
          skillifyMaxEntries: 2,
          skillifyContentPreviewLimit: 1200,
          agentAiMaxRetries: 1,
        },
      },
    });
    const { aiGateway, requests } = createMockAiGateway(async () =>
      JSON.stringify({ skillName: '自动技能', summary: '自动摘要', triggers: ['触发词'] }));
    const worldbook = new WorldbookDomainService({ host, settings, aiGateway, clock: { now: () => 9000 } });
    bindBridge(host, settings, worldbook);
    const skillifySpy = vi.spyOn(worldbook, 'skillifyEntries');

    const control = usePlotWorldbookAgentControl();
    await control.retryInitialization();
    await control.skillifyAll();

    // BookA hit the batch cap (2 of 3): BookB must not be scanned at all.
    expect(skillifySpy.mock.calls.map(call => call[0])).toEqual(['BookA']);
    expect(requests).toHaveLength(2);
    expect(control.skillifyBatchStats.value).toMatchObject({ remaining: 1, truncated: true });
    expect(control.skillifyCursor.value).toEqual({ bookName: 'BookA', uid: '2' });
    expect(state.books.get('BookA')?.find(e => e.uid === 1)?.comment).toBe('A一');
    expect(state.books.get('BookA')?.find(e => e.uid === 2)?.comment).toBe('A二');
    expect(worldbook.getStoredSkillMeta('BookA', 1)?.summary).toBe('自动摘要');
    expect(worldbook.getStoredSkillMeta('BookA', 2)?.summary).toBe('自动摘要');
    expect(state.books.get('BookA')?.find(e => e.uid === 3)?.comment).toBe('A三');
    expect(state.books.get('BookB')?.find(e => e.uid === 1)?.comment).toBe('B一');
    expect(state.books.get('BookB')?.find(e => e.uid === 2)?.comment).toBe('B二');

    worldbook.dispose();
  });
});
