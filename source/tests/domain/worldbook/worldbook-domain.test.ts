import { describe, expect, it } from 'vitest';
import { createEmptySheet, type TableCatalog, type TableSheet } from '../../../src/core/table-model';
import {
  AGENT_WORLDBOOK_CONTROL_SECTION_KEY,
  AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY,
  AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY,
  computeCommentHash,
  embedSkillMeta,
  parseTakeoverMeta,
  WorldbookDomainService,
} from '../../../src/domain/worldbook';
import { createMockHost, createMockSettings, makeEntry } from './test-helpers';

function makeCatalog(sheets: Record<string, TableSheet>): TableCatalog {
  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      },
    },
    ...sheets,
  };
}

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
          makeEntry({ uid: 1, comment: '常驻设定', content: 'Rule body', constant: true }),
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
            commentHash: computeCommentHash('城市设定'),
          },
        ],
      },
    });

    const taken = state.books.get('BoundBook')!.find(e => e.uid === 1)!;
    expect(taken.enabled).toBe(false);
    // Sidecar takeover: clean visible title, no embedded markers, Skill meta
    // migrated into `agentWorldbookSkillMetas`.
    expect(taken.comment).toBe('城市设定');
    expect(taken.comment).not.toContain('ACU_SKILL_META_START');
    expect(taken.comment).not.toContain('ACU_AGENT_WORLDBOOK_TAKEOVER_META_START');
    expect(parseTakeoverMeta(taken.comment).meta).toBeNull();
    expect(domain.getStoredSkillMeta('BoundBook', 1)?.summary).toBe('王都介绍');
    expect(domain.resolveEntrySkillMeta(' BoundBook ', taken)?.skillName).toBe('城市设定');
    expect(settings.getActiveProfile().sections[AGENT_WORLDBOOK_SKILL_METAS_SECTION_KEY]).toMatchObject({
      BoundBook: { '1': { skillName: '城市设定', summary: '王都介绍' } },
    });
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
    expect(restored.comment).toBe('城市设定');
    expect(domain.resolveEntrySkillMeta('BoundBook', restored)?.summary).toBe('王都介绍');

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

  it('resolveInjectionTarget reads configured injectionTarget/targetBook when no argument is given', async () => {
    const { host } = createMockHost({
      binding: { primary: 'CharBook', additional: [] },
      books: {
        CharBook: [makeEntry({ uid: 1, comment: 'Char', content: 'c', constant: true })],
        OtherBook: [makeEntry({ uid: 2, comment: 'Other', content: 'o', constant: true })],
      },
    });

    const configured = new WorldbookDomainService({
      host,
      settings: createMockSettings({ worldbookConfig: { injectionTarget: 'OtherBook' } }),
    });
    expect(await configured.resolveInjectionTarget()).toBe('OtherBook');
    // Explicit argument always wins over config.
    expect(await configured.resolveInjectionTarget('character')).toBe('CharBook');
    expect(await configured.resolveInjectionTarget('OtherBook')).toBe('OtherBook');
    configured.dispose();

    const legacyKey = new WorldbookDomainService({
      host,
      settings: createMockSettings({ worldbookConfig: { targetBook: 'OtherBook' } }),
    });
    expect(await legacyKey.resolveInjectionTarget()).toBe('OtherBook');
    legacyKey.dispose();

    const missing = new WorldbookDomainService({
      host,
      settings: createMockSettings({ worldbookConfig: { injectionTarget: 'NoSuchBook' } }),
    });
    expect(await missing.resolveInjectionTarget()).toBeNull();
    missing.dispose();
  });

  it('defaults outline entries to disabled (0 TK) and toggles outline + summary-index across isolation naming', async () => {
    const { host, state } = createMockHost({
      binding: { primary: 'MainBook', additional: [] },
      books: {
        MainBook: [
          makeEntry({ uid: 1, comment: 'ACU-[slotA]-TavernDB-ACU-OutlineTable', content: 'o1', constant: true }),
          makeEntry({ uid: 2, comment: 'TavernDB-ACU-slotB-OutlineTable', content: 'o2', constant: true }),
          makeEntry({ uid: 3, comment: 'TavernDB-ACU-CustomExport-纪要索引', content: 'idx', constant: true }),
          makeEntry({ uid: 4, comment: '用户条目', content: 'user', constant: true }),
        ],
      },
    });
    const settings = createMockSettings();
    const domain = new WorldbookDomainService({ host, settings });

    await domain.setOutlineEntryEnabled(true);
    const book = state.books.get('MainBook')!;
    expect(book.find(e => e.uid === 1)?.enabled).toBe(true);
    expect(book.find(e => e.uid === 2)?.enabled).toBe(true);
    expect(book.find(e => e.uid === 3)?.enabled).toBe(true);
    expect(book.find(e => e.uid === 4)?.enabled).toBe(true);

    await domain.setOutlineEntryEnabled(false);
    const bookAfterDisable = state.books.get('MainBook')!;
    expect(bookAfterDisable.find(e => e.uid === 1)?.enabled).toBe(false);
    expect(bookAfterDisable.find(e => e.uid === 2)?.enabled).toBe(false);
    expect(bookAfterDisable.find(e => e.uid === 3)?.enabled).toBe(false);

    // No worldbookConfig outline keys were persisted by the toggles above
    // other than via setOutlineEntryEnabled itself; a fresh domain on empty
    // settings must still default outline sync to disabled (0 TK).
    const freshSettings = createMockSettings();
    const fresh = new WorldbookDomainService({ host, settings: freshSettings });
    const outline = createEmptySheet({ uid: 's-out', name: '大纲表', headers: ['row_id', '章节'] });
    outline.content.push([1, '第一章']);
    outline.exportConfig.enabled = true;
    await fresh.syncCatalogToWorldbook(makeCatalog({ sheet_out: outline }), 'MainBook');
    const outlineEntry = state.books.get('MainBook')!.find(e => e.comment === 'TavernDB-ACU-OutlineTable');
    expect(outlineEntry?.enabled).toBe(false);
    fresh.dispose();

    domain.dispose();
  });

  it('restores stale-scope books on scope switch and restores all snapshot books on disable', async () => {
    const mkSkill = (name: string) =>
      embedSkillMeta(name, {
        version: 1,
        skillName: name,
        summary: `${name} summary`,
        triggers: [name],
        updatedAt: 1,
        updatedBy: 'ai',
      });
    const { host, state } = createMockHost({
      binding: { primary: 'BookA', additional: [] },
      books: {
        BookA: [makeEntry({ uid: 1, comment: mkSkill('甲'), content: '甲正文', enabled: true, constant: false, keys: ['甲'] })],
        BookB: [makeEntry({ uid: 2, comment: mkSkill('乙'), content: '乙正文', enabled: true, constant: false, keys: ['乙'] })],
      },
    });
    const settings = createMockSettings();
    const domain = new WorldbookDomainService({ host, settings, clock: { now: () => 42 } });

    await domain.setAgentControlMode('agent', { bookNames: ['BookA'] });
    expect(state.books.get('BookA')![0]?.enabled).toBe(false);

    // Scope switch: BookA is no longer in scope and must be restored.
    await domain.setAgentControlMode('agent', { bookNames: ['BookB'] });
    expect(state.books.get('BookA')![0]?.enabled).toBe(true);
    expect(state.books.get('BookB')![0]?.enabled).toBe(false);
    const snapshot = settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY] as {
      books: Record<string, unknown[]>;
    };
    expect(Object.keys(snapshot.books)).toEqual(['BookB']);

    // Disable with no explicit books: snapshot union restores BookB too.
    await domain.setAgentControlMode('disabled');
    expect(state.books.get('BookB')![0]?.enabled).toBe(true);
    expect(domain.getSnapshotBookNames()).toEqual([]);

    domain.dispose();
  });

  it('syncCatalogToWorldbook auto-excludes Flight Mode hidden rows via provider and via chat-meta', async () => {
    const buildChronicleCatalog = (): TableCatalog => {
      const chronicle = createEmptySheet({ uid: 's-chron', name: '纪要表', headers: ['row_id', '编码索引', '内容'] });
      chronicle.content.push(['h1', 'AM0001', '隐藏纪要正文']);
      chronicle.content.push(['h2', 'AM0002', '可见纪要正文']);
      chronicle.exportConfig.enabled = true;
      chronicle.exportConfig.entryName = '纪要表';
      return makeCatalog({ sheet_chronicle: chronicle });
    };

    const providerHost = createMockHost({ books: { MainBook: [] } });
    const providerDomain = new WorldbookDomainService({
      host: providerHost.host,
      flightModeProvider: {
        getFlightModeState: () => ({ enabled: true, hiddenRowIds: ['h1'] }),
      },
    });
    await providerDomain.syncCatalogToWorldbook(buildChronicleCatalog(), 'MainBook');
    const providerContent = providerHost.state.books.get('MainBook')!.map(e => e.content).join('\n');
    expect(providerContent).not.toContain('隐藏纪要正文');
    expect(providerContent).toContain('可见纪要正文');
    providerDomain.dispose();

    const chatMetaHost = createMockHost({ books: { MainBook: [] } });
    const mutable = chatMetaHost.host as unknown as { getChat: () => unknown[] };
    mutable.getChat = () => [{
      udb_v3_meta: {
        v: 3,
        scopedConfigs: {
          '': {
            flightModeByIsolationKey: {
              '': { enabled: true, hiddenRowIds: ['h1'] },
            },
          },
        },
      },
    }];
    const chatMetaDomain = new WorldbookDomainService({ host: chatMetaHost.host });
    await chatMetaDomain.syncCatalogToWorldbook(buildChronicleCatalog(), 'MainBook');
    const chatMetaContent = chatMetaHost.state.books.get('MainBook')!.map(e => e.content).join('\n');
    expect(chatMetaContent).not.toContain('隐藏纪要正文');
    expect(chatMetaContent).toContain('可见纪要正文');
    chatMetaDomain.dispose();
  });

  it('#43: disabling Agent skips snapshot entries with missing commentHash and records missingCommentHash', async () => {
    const { host, state } = createMockHost({
      binding: { primary: 'BoundBook', additional: [] },
      books: {
        BoundBook: [
          makeEntry({ uid: 1, comment: '用户标题', content: '正文', enabled: false, constant: false, keys: ['user-key'] }),
        ],
      },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_CONTROL_SECTION_KEY]: { mode: 'agent', enabled: true },
      [AGENT_WORLDBOOK_CONTROL_SNAPSHOT_SECTION_KEY]: {
        active: true,
        selectionSignature: 'BoundBook',
        updatedAt: 1,
        books: {
          BoundBook: [{
            uid: 1,
            takeoverStatus: 'applied',
            previousEnabled: true,
            previousKeys: ['original-key'],
            previousType: 'selective',
            // deliberately no commentHash
          }],
        },
      },
    });
    const domain = new WorldbookDomainService({ host, settings, clock: { now: () => 77 } });

    const res = await domain.setAgentControlMode('disabled');
    expect(res.updated).toBe(0);
    const withReasons = res as typeof res & {
      skippedReasons?: readonly { bookName: string; uid: number | string; reason: string }[];
    };
    expect(withReasons.skippedReasons).toEqual([
      { bookName: 'BoundBook', uid: 1, reason: 'missingCommentHash' },
    ]);
    const untouched = state.books.get('BoundBook')![0]!;
    expect(untouched.enabled).toBe(false);
    expect(untouched.keys).toEqual(['user-key']);
    expect(untouched.comment).toBe('用户标题');

    domain.dispose();
  });

  it('rollbackAgentWorldbookSnapshotRestore reverts a restore only when the live entry still matches the restored patch', async () => {
    const skillComment = embedSkillMeta('回滚条目', {
      version: 1,
      skillName: '回滚技能',
      summary: 'rollback summary',
      triggers: ['rollback'],
      updatedAt: 10,
      updatedBy: 'ai',
    });
    const { host, state } = createMockHost({
      binding: { primary: 'BoundBook', additional: [] },
      books: {
        BoundBook: [
          makeEntry({ uid: 1, comment: skillComment, content: '正文', enabled: true, constant: false, keys: ['orig-key'] }),
        ],
      },
    });
    const settings = createMockSettings({
      [AGENT_WORLDBOOK_CONTROL_SECTION_KEY]: { mode: 'disabled', enabled: false },
    });
    const domain = new WorldbookDomainService({ host, settings, clock: { now: () => 1234 } });

    await domain.setAgentControlMode('agent', { bookNames: ['BoundBook'] });
    const takenOver = state.books.get('BoundBook')![0]!;
    expect(takenOver.enabled).toBe(false);
    expect(takenOver.comment).toBe('回滚条目');

    // Pre-image (taken-over state) + restored patch (baseline state).
    const rollbackPatch = {
      uid: 1,
      comment: takenOver.comment,
      enabled: takenOver.enabled,
      keys: takenOver.keys.slice(),
      type: 'selective',
    };
    const disableRes = await domain.setAgentControlMode('disabled', { bookNames: ['BoundBook'] });
    expect(disableRes.updated).toBe(1);
    const restored = state.books.get('BoundBook')![0]!;
    expect(restored.enabled).toBe(true);
    expect(restored.comment).toBe('回滚条目');
    const restoredPatch = {
      uid: 1,
      comment: restored.comment,
      enabled: restored.enabled,
      keys: restored.keys.slice(),
      type: 'selective',
    };

    // Live entry still matches the restored patch -> rollback succeeds.
    const rolledBack = await domain.rollbackAgentWorldbookSnapshotRestore(
      { BoundBook: [rollbackPatch] },
      { BoundBook: [restoredPatch] },
    );
    expect(rolledBack).toBe(true);
    const afterRollback = state.books.get('BoundBook')![0]!;
    expect(afterRollback.enabled).toBe(false);
    expect(afterRollback.comment).toBe('回滚条目');

    // Concurrent edit after restore: rollback must refuse to overwrite it.
    await host.setWorldbookEntries('BoundBook', [{
      ...afterRollback,
      enabled: true,
      keys: ['user-new-key'],
    }]);
    const conflicted = await domain.rollbackAgentWorldbookSnapshotRestore(
      { BoundBook: [rollbackPatch] },
      { BoundBook: [restoredPatch] },
    );
    expect(conflicted).toBe(false);
    expect(state.books.get('BoundBook')![0]?.keys).toEqual(['user-new-key']);
    expect(state.books.get('BoundBook')![0]?.enabled).toBe(true);

    // Restored patches supplied but missing for the book -> failure, no write.
    const missingRestored = await domain.rollbackAgentWorldbookSnapshotRestore(
      { BoundBook: [rollbackPatch] },
      {},
    );
    expect(missingRestored).toBe(false);

    domain.dispose();
  });
});
