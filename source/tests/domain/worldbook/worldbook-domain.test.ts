import { describe, expect, it } from 'vitest';
import {
  AGENT_WORLDBOOK_CONTROL_SECTION_KEY,
  AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY,
  embedSkillMeta,
  parseTakeoverMeta,
  WorldbookDomainService,
} from '../../../src/domain/worldbook';
import { createMockHost, createMockSettings, makeEntry } from './test-helpers';

describe('worldbook/worldbook-domain', () => {
  it('resolves character, manual, and chat source modes with deduplication', async () => {
    const { host } = createMockHost({
      binding: { primary: 'CharPrimary', additional: ['CharExtra', 'SharedBook'] },
      books: {
        CharPrimary: [makeEntry({ uid: 1, comment: 'Primary Constant', content: 'Primary info', constant: true })],
        CharExtra: [makeEntry({ uid: 2, comment: 'Extra Keyword', content: 'Dragon lore', keys: ['Dragon'] })],
        SharedBook: [makeEntry({ uid: 3, comment: 'Shared', content: 'Shared info', constant: true })],
        ManualRaw: [makeEntry({ uid: 4, comment: 'Manual Entry', content: 'Manual info', constant: true })],
      },
      aliases: {
        manualAlias: 'ManualRaw',
      },
    });

    const domain = new WorldbookDomainService({ host });

    expect(
      await domain.resolveTargetBooks({
        sourceMode: 'character',
        manualBookNames: ['manualAlias'],
        includeConstantEntries: true,
        includeKeywordEntries: true,
        excludeDatabaseGenerated: true,
      }),
    ).toEqual(['CharPrimary', 'CharExtra', 'SharedBook']);

    expect(
      await domain.resolveTargetBooks({
        sourceMode: 'manual',
        manualBookNames: ['manualAlias', 'ManualRaw', 'missing'],
        includeConstantEntries: true,
        includeKeywordEntries: true,
        excludeDatabaseGenerated: true,
      }),
    ).toEqual(['ManualRaw']);

    expect(
      await domain.resolveTargetBooks({
        sourceMode: 'chat',
        manualBookNames: ['SharedBook', 'manualAlias'],
        includeConstantEntries: true,
        includeKeywordEntries: true,
        excludeDatabaseGenerated: true,
      }),
    ).toEqual(['CharPrimary', 'CharExtra', 'SharedBook', 'ManualRaw']);

    domain.dispose();
  });

  it('collects filtered entries matching constant, keyword/secondaryKey, excludeDatabaseGenerated, and maxTotalChars', async () => {
    const { host } = createMockHost({
      binding: { primary: 'MainBook', additional: [] },
      books: {
        MainBook: [
          makeEntry({ uid: 1, comment: '常驻规则', content: 'Rule body', constant: true }),
          makeEntry({ uid: 2, comment: '龙族', content: 'Fire dragons', keys: ['dragon'], secondaryKeys: ['fire'], selective: true }),
          makeEntry({ uid: 3, comment: 'TavernDB-ACU-生成表', content: 'DB table', constant: true }),
          makeEntry({ uid: 4, comment: '禁用', content: 'Disabled', constant: true, enabled: false }),
          makeEntry({ uid: 5, comment: '冰霜', content: 'Ice magic', keys: [], secondaryKeys: ['frost'], selective: false }),
        ],
      },
    });

    const domain = new WorldbookDomainService({ host });

    // Selective dragon entry should NOT match without secondary key 'fire'
    const noFire = await domain.collectWorldbookContext(
      {
        sourceMode: 'character',
        manualBookNames: [],
        includeConstantEntries: true,
        includeKeywordEntries: true,
        excludeDatabaseGenerated: true,
      },
      'a dragon approaches with FROST',
    );
    expect(noFire.entries.map(e => e.entry.uid)).toEqual([1, 5]);
    expect(noFire.formattedText).toContain('Rule body');
    expect(noFire.formattedText).toContain('Ice magic');
    expect(noFire.formattedText).not.toContain('DB table');

    // With both 'dragon' and 'fire', entry 2 matches
    const withFire = await domain.collectWorldbookContext(
      {
        sourceMode: 'character',
        manualBookNames: [],
        includeConstantEntries: true,
        includeKeywordEntries: true,
        excludeDatabaseGenerated: true,
      },
      'A DRAGON breathes FIRE',
    );
    expect(withFire.entries.map(e => e.entry.uid)).toEqual([1, 2]);
    expect(withFire.entries[1]?.matchedBy).toBe('keyword');

    // maxTotalChars budget trims entries cleanly
    const capped = await domain.collectWorldbookContext(
      {
        sourceMode: 'character',
        manualBookNames: [],
        includeConstantEntries: true,
        includeKeywordEntries: true,
        excludeDatabaseGenerated: true,
        maxTotalChars: 35,
      },
      'A DRAGON breathes FIRE',
    );
    expect(capped.entries).toHaveLength(1);
    expect(capped.formattedText.length).toBeLessThanOrEqual(35);

    domain.dispose();
  });

  it('toggles control mode, preserves existing control settings, persists snapshot, and runs takeover/restore', async () => {
    const skillifiedComment = embedSkillMeta('城市设定', {
      version: 1,
      skillName: '城市设定',
      summary: '王都介绍',
      triggers: ['王都'],
      updatedAt: 1000,
      updatedBy: 'ai',
    });
    const { host, state } = createMockHost({
      binding: { primary: 'BoundBook', additional: [] },
      books: {
        BoundBook: [
          makeEntry({ uid: 1, comment: skillifiedComment, content: '王都介绍', enabled: true, constant: false, keys: ['王都'] }),
          makeEntry({ uid: 2, comment: '原生未Skill化条目', content: '保持启用', enabled: true, constant: false, keys: ['原生'] }),
        ],
      },
    });
    const initialControl = {
      mode: 'disabled',
      enabled: false,
      worldbookScope: { source: 'manual', manualSelection: ['BoundBook'] },
      agentApiPreset: 'PresetA',
      agentSkillApiPreset: 'PresetB',
      agentDecisionConcurrency: 3,
      maxSkillifyConcurrency: 2,
      contextSettings: { decisionWorldbookCandidateLimit: 50 },
    };
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_CONTROL_SECTION_KEY]: initialControl,
    });
    const domain = new WorldbookDomainService({
      host,
      settings,
      clock: { now: () => 9999 },
    });

    expect(domain.getAgentControlMode()).toBe('disabled');

    const enableRes = await domain.setAgentControlMode('agent');
    expect(enableRes.ok).toBe(true);
    expect(enableRes.updated).toBe(1);
    expect(domain.getAgentControlMode()).toBe('agent');
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SECTION_KEY]).toEqual({
      ...initialControl,
      mode: 'agent',
      enabled: true,
    });
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY]).toEqual({
      active: true,
      selectionSignature: 'BoundBook',
      updatedAt: 9999,
      books: {
        BoundBook: [
          {
            uid: 1,
            takeoverStatus: 'applied',
            previousEnabled: true,
            previousKeys: ['王都'],
            previousType: 'selective',
          },
        ],
      },
    });

    const taken = state.books.get('BoundBook')!.find(e => e.uid === 1)!;
    expect(taken.enabled).toBe(false);
    expect(parseTakeoverMeta(taken.comment).meta?.originalEnabled).toBe(true);
    // Unskillified native entry untouched
    expect(state.books.get('BoundBook')!.find(e => e.uid === 2)!.enabled).toBe(true);

    const disableRes = await domain.setAgentControlMode('disabled');
    expect(disableRes.ok).toBe(true);
    expect(disableRes.updated).toBe(1);
    expect(disableRes.skipped).toBe(1);
    expect(domain.getAgentControlMode()).toBe('disabled');
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SECTION_KEY]).toEqual({
      ...initialControl,
      mode: 'disabled',
      enabled: false,
    });
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY]).toEqual({
      active: false,
      selectionSignature: '',
      updatedAt: 9999,
      books: {},
    });

    const restored = state.books.get('BoundBook')!.find(e => e.uid === 1)!;
    expect(restored.enabled).toBe(true);
    expect(restored.comment).toBe(skillifiedComment);

    domain.dispose();
  });

  it('preserves passive control mode without coercing to disabled or triggering takeover/restore', async () => {
    const { host, state } = createMockHost({
      binding: { primary: 'BoundBook', additional: [] },
      books: {
        BoundBook: [
          makeEntry({ uid: 1, comment: 'Entry', content: 'Body', enabled: true, constant: true }),
        ],
      },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_CONTROL_SECTION_KEY]: { mode: 'passive' },
    });
    const domain = new WorldbookDomainService({ host, settings });

    expect(domain.getAgentControlMode()).toBe('passive');
    expect(domain.getEffectiveAgentControlMode()).toBe('passive');

    const res = await domain.setAgentControlMode('passive');
    expect(res.ok).toBe(true);
    expect(res.updated).toBe(0);
    expect(domain.getEffectiveAgentControlMode()).toBe('passive');
    expect(state.books.get('BoundBook')![0]!.enabled).toBe(true);

    domain.dispose();
  });

  it('supports enabledEntriesByBook allowlist, excludeOutlineAndSummaryIndex, setOutlineEntryEnabled, and safe resolveInjectionTarget', async () => {
    const { host, state } = createMockHost({
      binding: { primary: null, additional: [] },
      books: {
        OtherBook: [makeEntry({ uid: 99, comment: 'Other', content: 'Should never be fallback', constant: true })],
        MainBook: [
          makeEntry({ uid: 1, comment: 'Allowed', content: 'Keep me', constant: true }),
          makeEntry({ uid: 2, comment: 'Blocked', content: 'Drop me', constant: true }),
          makeEntry({ uid: 3, comment: 'TavernDB-ACU-OutlineTable', content: 'Outline', constant: true }),
          makeEntry({ uid: 4, comment: 'TavernDB-ACU-CustomExport-纪要索引', content: 'Idx', constant: true }),
        ],
      },
    });
    const settings = createMockSettings();
    const domain = new WorldbookDomainService({ host, settings });

    // No character binding -> MUST return null, never fall back to listWorldbooks()[0]
    expect(await domain.resolveInjectionTarget('character')).toBeNull();
    expect(await domain.resolveInjectionTarget()).toBeNull();
    expect(await domain.resolveInjectionTarget('MainBook')).toBe('MainBook');

    const filtered = await domain.collectWorldbookContext({
      sourceMode: 'manual',
      manualBookNames: ['MainBook'],
      includeConstantEntries: true,
      includeKeywordEntries: true,
      excludeDatabaseGenerated: false,
      enabledEntriesByBook: { MainBook: [1, 3, 4] },
      excludeOutlineAndSummaryIndex: true,
    });
    expect(filtered.entries.map(e => e.entry.uid)).toEqual([1]);

    const bound = createMockHost({
      binding: { primary: 'MainBook', additional: [] },
      books: { MainBook: state.books.get('MainBook')! },
    });
    const boundDomain = new WorldbookDomainService({ host: bound.host, settings });
    await boundDomain.setOutlineEntryEnabled(false);
    expect(bound.state.books.get('MainBook')?.find(e => e.uid === 3)?.enabled).toBe(false);
    await boundDomain.setOutlineEntryEnabled(true);
    expect(bound.state.books.get('MainBook')?.find(e => e.uid === 3)?.enabled).toBe(true);

    domain.dispose();
    boundDomain.dispose();
  });
});
