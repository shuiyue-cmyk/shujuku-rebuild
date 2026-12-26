/**
 * @vitest-environment jsdom
 *
 * W10-C regressions (PW-34..PW-39 presentation side): sidecar Skill-meta
 * visibility in favorites / plot entries / clear-skill flow, snapshot-aware
 * favorite copies, and both-order mount-copy recognition.
 */
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_WORLDBOOK_CONTROL_SECTION_KEY,
  AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY,
  AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY,
  WorldbookDomainService,
  computeCommentHash,
  embedSkillMeta,
} from '../../src/domain/worldbook';
import {
  buildFavoriteCopyEntries,
  findExistingFavoriteCopyName,
  useFavoriteWorldbooks,
} from '../../src/presentation-v2/composables/useFavoriteWorldbooks';
import { usePlotWorldbookAgentControl } from '../../src/presentation-v2/composables/usePlotWorldbookAgentControl';
import { usePlotWorldbookEntries } from '../../src/presentation-v2/composables/usePlotWorldbookEntries';
import type { UdbAppRuntime } from '../../src/app/contracts';
import { bindUiBridge, unbindUiBridge } from '../../src/ui-bridge/runtime-context';
import type { WorldbookEntryRecord } from '../../src/core/contracts';
import {
  createMockHost,
  createMockSettings,
  makeEntry,
} from '../domain/worldbook/test-helpers';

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

const sidecarMeta = (skillName: string) => ({
  version: 1,
  skillName,
  summary: `${skillName} summary`,
  triggers: [skillName],
  updatedAt: 100,
  updatedBy: 'manual',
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

describe('w10c presentation agent/favorite regressions', () => {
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

  it('PW-34: favorite skilledCount counts sidecar Skill metas, not just comment blocks', async () => {
    const legacyComment = embedSkillMeta('遗留条目', {
      version: 1,
      skillName: '遗留技能',
      summary: 'legacy summary',
      triggers: ['遗留'],
      updatedAt: 1,
      updatedBy: 'ai',
    });
    const { host } = createMockHost({
      books: {
        FavBook: [
          makeEntry({ uid: 1, comment: '侧车条目', content: '正文一' }),
          makeEntry({ uid: 2, comment: legacyComment, content: '正文二' }),
          makeEntry({ uid: 3, comment: '普通条目', content: '正文三' }),
        ],
      },
    });
    const settings = createMockSettings({
      favoriteWorldbooks: ['FavBook'],
      [AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY]: {
        FavBook: { '1': sidecarMeta('侧车技能') },
      },
    });
    const worldbook = new WorldbookDomainService({ host, settings });
    bindBridge(host, settings, worldbook);

    const favorites = useFavoriteWorldbooks({ skillifyBooks: async () => true });
    await favorites.refresh();

    expect(favorites.statuses.value['FavBook']).toMatchObject({
      exists: true,
      candidateCount: 3,
      skilledCount: 2,
    });

    worldbook.dispose();
  });

  it('PW-34: plot entries panel shows sidecar Skill badge and takeover state', async () => {
    const { host } = createMockHost({
      books: {
        PlotBook: [
          makeEntry({ uid: 1, comment: '被接管条目', content: '正文一', enabled: false, keys: ['changed'] }),
          makeEntry({ uid: 2, comment: '普通条目', content: '正文二', enabled: true }),
        ],
      },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY]: {
        PlotBook: { '1': sidecarMeta('接管技能') },
      },
      [AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY]: {
        active: true,
        selectionSignature: 'PlotBook',
        books: {
          PlotBook: [{
            uid: 1, takeoverStatus: 'applied', previousEnabled: true,
            previousType: 'selective', previousKeys: ['orig'],
            commentHash: computeCommentHash('被接管条目'),
          }],
        },
      },
    });
    const worldbook = new WorldbookDomainService({ host, settings });
    bindBridge(host, settings, worldbook);

    const entriesApi = usePlotWorldbookEntries();
    await entriesApi.loadEntries(['PlotBook']);

    const items = entriesApi.groups.value[0]?.entries ?? [];
    const taken = items.find(item => item.uid === 1);
    expect(taken?.hasSkill).toBe(true);
    expect(taken?.skillMeta?.summary).toBe('接管技能 summary');
    expect(taken?.agentTakeoverState).toBe('taken_over');
    expect(items.find(item => item.uid === 2)?.hasSkill).toBe(false);

    worldbook.dispose();
  });

  it('PW-34: clearSkillMeta clears sidecar-only entries, restores taken-over ones, and mops up orphans', async () => {
    const { host, state } = createMockHost({
      binding: { primary: 'BookA', additional: [] },
      books: {
        BookA: [
          makeEntry({ uid: 1, comment: '被接管条目', content: '正文一', enabled: false, keys: ['changed'] }),
          makeEntry({ uid: 2, comment: '侧车条目', content: '正文二', enabled: true }),
        ],
      },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_CONTROL_SECTION_KEY]: {
        mode: 'agent',
        enabled: true,
        worldbookScope: { source: 'manual', manualSelection: ['BookA'] },
      },
      [AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY]: {
        BookA: {
          '1': sidecarMeta('接管技能'),
          '2': sidecarMeta('侧车技能'),
          '99': sidecarMeta('孤儿技能'),
        },
      },
      [AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY]: {
        active: true,
        selectionSignature: 'BookA',
        updatedAt: 3,
        books: {
          BookA: [{
            uid: 1, takeoverStatus: 'applied', previousEnabled: true,
            previousType: 'selective', previousKeys: ['orig'],
            commentHash: computeCommentHash('被接管条目'),
          }],
        },
      },
    });
    const worldbook = new WorldbookDomainService({ host, settings });
    bindBridge(host, settings, worldbook);

    const control = usePlotWorldbookAgentControl();
    await control.retryInitialization();
    const ok = await control.clearSkillMeta();

    expect(ok).toBe(true);
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY]).toEqual({});
    const restored = state.books.get('BookA')!.find(e => e.uid === 1)!;
    expect(restored.enabled).toBe(true);
    expect(restored.keys).toEqual(['orig']);
    expect(worldbook.getSnapshotBookNames()).toEqual([]);

    worldbook.dispose();
  });

  it('PW-37: buildFavoriteCopyEntries restores sidecar snapshot state and ignores pending records', () => {
    const cleaned = buildFavoriteCopyEntries(
      [
        makeEntry({ uid: 1, comment: '被接管条目', content: '正文一', enabled: false, constant: true, keys: ['残留'] }),
        makeEntry({ uid: 2, comment: '待定条目', content: '正文二', enabled: false, keys: ['残留2'] }),
      ],
      [
        { uid: 1, previousEnabled: true, previousType: 'selective', previousKeys: ['orig1'] },
        { uid: 2, takeoverStatus: 'pending', previousEnabled: true, previousType: 'selective', previousKeys: ['orig2'] },
      ],
    );

    const first = cleaned.find(entry => entry.uid === 1)!;
    expect(first.enabled).toBe(true);
    expect(first.constant).toBe(false);
    expect(first.keys).toEqual(['orig1']);
    // Pending = never applied to the host, so the copy keeps live state.
    expect(cleaned.find(entry => entry.uid === 2)?.enabled).toBe(false);
  });

  it('PW-37: copy-name detection matches both ${char}-${book} and ${book}-${char} namings', () => {
    const available = ['战斗书-艾琳', '艾琳-旧书', '别的书'];
    expect(findExistingFavoriteCopyName(available, '战斗书', '艾琳')).toBe('战斗书-艾琳');
    expect(findExistingFavoriteCopyName(available, '旧书', '艾琳')).toBe('艾琳-旧书');
    expect(findExistingFavoriteCopyName(available, '不存在', '艾琳')).toBeUndefined();
    // Spaced legacy variant still recognised.
    expect(findExistingFavoriteCopyName(['艾琳 - 战斗书'], '战斗书', '艾琳')).toBe('艾琳 - 战斗书');
  });

  it('PW-37: mountSelected recognises a character-first copy instead of duplicating, and copies restore snapshot state', async () => {
    const { host, state } = createMockHost({
      binding: { primary: '主书', additional: [] },
      books: {
        '战斗书': [
          makeEntry({ uid: 1, comment: '被接管条目', content: '源正文', enabled: false, keys: ['changed'] }),
        ],
        '艾琳-战斗书': [
          makeEntry({ uid: 1, comment: '被接管条目', content: '旧副本正文' }),
        ],
      },
    });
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
    const settings = createMockSettings({
      favoriteWorldbooks: ['战斗书'],
      [AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY]: {
        active: true,
        selectionSignature: '战斗书',
        books: {
          '战斗书': [{
            uid: 1, takeoverStatus: 'applied', previousEnabled: true,
            previousType: 'selective', previousKeys: ['orig'],
            commentHash: computeCommentHash('被接管条目'),
          }],
        },
      },
    });
    const worldbook = new WorldbookDomainService({ host, settings });
    bindBridge(host, settings, worldbook);
    dialogHarness.choose.mockResolvedValue('keep');

    const favorites = useFavoriteWorldbooks({ skillifyBooks: async () => true });
    await favorites.refresh();
    favorites.toggleSelected('战斗书', true);
    const ok = await favorites.mountSelected();

    expect(ok).toBe(true);
    expect(createWorldbook).not.toHaveBeenCalled();
    expect(bindWorldbookToCharacter).toHaveBeenCalledWith('艾琳-战斗书');

    // Overwrite path: the fresh copy must carry the pre-takeover state.
    dialogHarness.choose.mockResolvedValue('overwrite');
    favorites.toggleSelected('战斗书', true);
    await favorites.mountSelected();
    const overwritten = state.books.get('艾琳-战斗书')!.find(e => e.uid === 1)!;
    expect(overwritten.enabled).toBe(true);
    expect(overwritten.keys).toEqual(['orig']);
    expect(overwritten.content).toBe('源正文');

    worldbook.dispose();
  });
});
