import { describe, expect, it } from 'vitest';
import type { WorldbookReadConfig } from '../../../src/domain/m4-contracts';
import { collectWorldbookEntries, resolveTargetWorldbooks } from '../../../src/domain/worldbook/read-scope';
import { createMockHost, makeEntry } from './test-helpers';

function baseConfig(overrides: Partial<WorldbookReadConfig> = {}): WorldbookReadConfig {
  return {
    sourceMode: 'character',
    manualBookNames: [],
    includeConstantEntries: true,
    includeKeywordEntries: true,
    excludeDatabaseGenerated: true,
    ...overrides,
  };
}

describe('worldbook/read-scope', () => {
  it('treats missing enabledEntriesByBook as select-all but an explicit empty list as exclude-all in character mode (P0-18)', async () => {
    const { host } = createMockHost({
      binding: { primary: 'MainBook', additional: [] },
      books: {
        MainBook: [
          makeEntry({ uid: 1, comment: '设定一', content: 'Body one', constant: true }),
          makeEntry({ uid: 2, comment: '设定二', content: 'Body two', constant: true }),
        ],
      },
    });

    const missing = await collectWorldbookEntries(host, baseConfig());
    expect(missing.entries.map(e => e.entry.uid)).toEqual([1, 2]);

    // Explicit `[]` = user unchecked every entry in this book = ZERO (P0-18).
    const emptyList = await collectWorldbookEntries(
      host,
      baseConfig({ enabledEntriesByBook: { MainBook: [] } }),
    );
    expect(emptyList.entries.map(e => e.entry.uid)).toEqual([]);

    // A runtime `null` list is "not configured", same as a missing key.
    const nullList = await collectWorldbookEntries(
      host,
      baseConfig({
        enabledEntriesByBook: {
          MainBook: null as unknown as readonly (number | string)[],
        },
      }),
    );
    expect(nullList.entries.map(e => e.entry.uid)).toEqual([1, 2]);

    const emptyMap = await collectWorldbookEntries(host, baseConfig({ enabledEntriesByBook: {} }));
    expect(emptyMap.entries.map(e => e.entry.uid)).toEqual([1, 2]);

    const allowlist = await collectWorldbookEntries(
      host,
      baseConfig({ enabledEntriesByBook: { MainBook: [2] } }),
    );
    expect(allowlist.entries.map(e => e.entry.uid)).toEqual([2]);
  });

  it('excludes blocked-word entries by default but includes them when explicitly selected', async () => {
    const { host } = createMockHost({
      binding: { primary: 'MainBook', additional: [] },
      books: {
        MainBook: [
          makeEntry({ uid: 1, comment: '输出规则', content: 'Rule body', constant: true }),
          makeEntry({ uid: 2, comment: '状态栏设定', content: 'Status body', constant: true }),
          makeEntry({ uid: 3, comment: '普通设定', content: 'Normal body', constant: true }),
          makeEntry({ uid: 4, comment: 'Scott 的档案', content: 'Scott body', constant: true }),
        ],
      },
    });

    const byDefault = await collectWorldbookEntries(host, baseConfig());
    expect(byDefault.entries.map(e => e.entry.uid)).toEqual([3, 4]);

    const explicit = await collectWorldbookEntries(
      host,
      baseConfig({ enabledEntriesByBook: { MainBook: [1, 3] } }),
    );
    expect(explicit.entries.map(e => e.entry.uid)).toEqual([1, 3]);
  });

  it('resolves active source via binding fallback, ignores allowlist filtering, and force-includes explicit selections', async () => {
    const { host } = createMockHost({
      binding: { primary: 'BoundBook', additional: [] },
      books: {
        BoundBook: [
          makeEntry({ uid: 1, comment: '关键词设定', content: 'Keyword body', keys: ['dragon'] }),
          makeEntry({ uid: 2, comment: '常驻设定', content: 'Constant body', constant: true }),
        ],
      },
    });

    const activeConfig = baseConfig({
      sourceMode: 'active' as WorldbookReadConfig['sourceMode'],
      enabledEntriesByBook: { BoundBook: [2] },
    });
    expect(await resolveTargetWorldbooks(host, activeConfig)).toEqual(['BoundBook']);

    // Keyword entry 1 is not keyword-matched (empty match text) and not
    // explicitly selected -> excluded in active mode too; constant 2 included
    // even though the allowlist would have filtered everything else.
    const collected = await collectWorldbookEntries(host, activeConfig, '');
    expect(collected.entries.map(e => e.entry.uid)).toEqual([2]);

    // Explicitly selecting the keyword entry force-includes it.
    const forced = await collectWorldbookEntries(
      host,
      baseConfig({
        sourceMode: 'active' as WorldbookReadConfig['sourceMode'],
        enabledEntriesByBook: { BoundBook: [1] },
      }),
      '',
    );
    expect(forced.entries.map(e => e.entry.uid)).toEqual([1, 2]);
  });

  it('matches enabledEntriesByBook keys after raw-name resolution (alias keys)', async () => {
    const { host } = createMockHost({
      binding: { primary: null, additional: [] },
      books: {
        RawBook: [
          makeEntry({ uid: 1, comment: '设定一', content: 'Body one', constant: true }),
          makeEntry({ uid: 2, comment: '设定二', content: 'Body two', constant: true }),
        ],
      },
      aliases: { aliasBook: 'RawBook' },
    });

    const collected = await collectWorldbookEntries(
      host,
      baseConfig({
        sourceMode: 'manual',
        manualBookNames: ['aliasBook'],
        enabledEntriesByBook: { aliasBook: [2] },
      }),
    );
    expect(collected.entries.map(e => e.entry.uid)).toEqual([2]);
    expect(collected.entries[0]?.bookName).toBe('RawBook');
  });

  it('P0-18: explicit empty list excludes only that book while unconfigured books send all', async () => {
    const { host } = createMockHost({
      binding: { primary: null, additional: [] },
      books: {
        BookA: [
          makeEntry({ uid: 1, comment: '甲设定', content: 'A body', constant: true }),
        ],
        BookB: [
          makeEntry({ uid: 2, comment: '乙设定', content: 'B body', constant: true }),
          makeEntry({ uid: 3, comment: '丙设定', content: 'C body', constant: true }),
        ],
      },
    });

    const collected = await collectWorldbookEntries(
      host,
      baseConfig({
        sourceMode: 'manual',
        manualBookNames: ['BookA', 'BookB'],
        enabledEntriesByBook: { BookA: [] },
      }),
    );
    expect(collected.entries.map(e => `${e.bookName}:${e.entry.uid}`)).toEqual(['BookB:2', 'BookB:3']);
  });

  it('P0-18: active source merges host global active books (getActiveWorldbooks/getGlobalWorldbooks) with the character binding', async () => {
    const { host } = createMockHost({
      binding: { primary: 'BoundBook', additional: ['BoundExtra'] },
      books: {
        GlobalBook: [
          makeEntry({ uid: 1, comment: '全局设定', content: 'Global body', constant: true }),
        ],
        ExtraGlobalBook: [
          makeEntry({ uid: 2, comment: '额外全局设定', content: 'Extra global body', constant: true }),
        ],
        BoundBook: [
          makeEntry({ uid: 3, comment: '绑定设定', content: 'Bound body', constant: true }),
        ],
        BoundExtra: [
          makeEntry({ uid: 4, comment: '附加绑定设定', content: 'Bound extra body', constant: true }),
        ],
      },
    });
    Object.assign(host as unknown as Record<string, unknown>, {
      getActiveWorldbooks: async () => ['GlobalBook'],
      getGlobalWorldbooks: async () => ['ExtraGlobalBook'],
    });

    const activeConfig = baseConfig({
      sourceMode: 'active' as WorldbookReadConfig['sourceMode'],
    });
    expect(await resolveTargetWorldbooks(host, activeConfig)).toEqual([
      'GlobalBook',
      'ExtraGlobalBook',
      'BoundBook',
      'BoundExtra',
    ]);

    const collected = await collectWorldbookEntries(host, activeConfig, '');
    expect(collected.entries.map(e => e.bookName)).toEqual([
      'GlobalBook',
      'ExtraGlobalBook',
      'BoundBook',
      'BoundExtra',
    ]);
  });

  it('P0-18: active source falls back to getActiveWorldbookNamesForFill when newer host methods are absent', async () => {
    const { host } = createMockHost({
      binding: { primary: 'BoundBook', additional: [] },
      books: {
        GlobalBook: [
          makeEntry({ uid: 1, comment: '全局设定', content: 'Global body', constant: true }),
        ],
        BoundBook: [
          makeEntry({ uid: 2, comment: '绑定设定', content: 'Bound body', constant: true }),
        ],
      },
    });
    Object.assign(host as unknown as Record<string, unknown>, {
      getActiveWorldbookNamesForFill: async () => ['GlobalBook'],
    });

    const activeConfig = baseConfig({
      sourceMode: 'active' as WorldbookReadConfig['sourceMode'],
    });
    expect(await resolveTargetWorldbooks(host, activeConfig)).toEqual(['GlobalBook', 'BoundBook']);
  });

  it('always excludes protected Agent-internal entries and other-isolation generated entries', async () => {
    const { host } = createMockHost({
      binding: { primary: 'MainBook', additional: [] },
      books: {
        MainBook: [
          makeEntry({ uid: 1, comment: 'TavernDB-ACU-AgentWorldbookConfig', content: '{"mode":"agent"}', constant: true, enabled: true }),
          makeEntry({ uid: 2, comment: 'TavernDB-ACU-AgentGreenlight-x', content: 'greenlight', constant: true, enabled: true }),
          makeEntry({ uid: 3, comment: 'ACU-[other]-TavernDB-ACU-表', content: 'other slot', constant: true, enabled: true }),
          makeEntry({ uid: 4, comment: '普通设定', content: 'Normal body', constant: true }),
        ],
      },
    });

    const included = await collectWorldbookEntries(
      host,
      baseConfig({ excludeDatabaseGenerated: false }),
    );
    // Agent-internal entries never leak; other-slot generated entry leaks only
    // when no runtime isolation key pins the slot.
    expect(included.entries.map(e => e.entry.uid)).toEqual([3, 4]);

    const pinned = await collectWorldbookEntries(host, {
      ...baseConfig({ excludeDatabaseGenerated: false }),
      isolationKey: 'current',
    } as WorldbookReadConfig);
    expect(pinned.entries.map(e => e.entry.uid)).toEqual([4]);
  });

  it('skips an oversize entry under maxTotalChars but keeps scanning later smaller entries', async () => {
    const { host } = createMockHost({
      binding: { primary: 'MainBook', additional: [] },
      books: {
        MainBook: [
          makeEntry({ uid: 1, comment: '大设定', content: 'x'.repeat(200), constant: true }),
          makeEntry({ uid: 2, comment: '小设定', content: 'tiny', constant: true }),
        ],
      },
    });

    const collected = await collectWorldbookEntries(host, baseConfig({ maxTotalChars: 40 }));
    expect(collected.entries.map(e => e.entry.uid)).toEqual([2]);
    expect(collected.formattedText.length).toBeLessThanOrEqual(40);
  });
});
