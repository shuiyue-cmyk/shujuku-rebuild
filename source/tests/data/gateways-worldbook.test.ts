import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostContext, NativeWorldbookEntry, WorldbookEntry } from '../../src/core/types/host';
import {
  LorebookReadError,
  LorebookWriteError,
  classifyLorebookReadError,
  collectActiveWorldbookNamesFromHostModule,
  deleteWorldbookEntries,
  getActiveWorldbookNames,
  getPrimaryWorldbookName,
  getWorldbookEntries,
  isLorebookNotFoundError,
  listWorldbookNames,
  nativeEntryToWorldbookEntry,
  normalizeWorldbookNameForMatch,
  resolveWorldbookNameFromList,
  saveWorldbookEntries,
  upsertWorldbookEntries,
  worldbookEntryToNativeEntry,
} from '../../src/data/gateways/worldbook-gateway';
import {
  deleteHostFile,
  fetchHostFile,
  normalizeHostFilePath,
  uploadHostFile,
} from '../../src/data/gateways/worldbook-file-gateway';

type AnyRecord = Record<string, unknown>;

function stubHost(context: AnyRecord | null, helper?: AnyRecord | null): void {
  const g = globalThis as AnyRecord;
  if (context) g.SillyTavern = { getContext: () => context };
  else delete g.SillyTavern;
  if (helper) g.TavernHelper = helper;
  else delete g.TavernHelper;
}

function makeFlatEntry(uid: number, partial: Partial<WorldbookEntry> = {}): WorldbookEntry {
  return {
    uid,
    comment: `entry-${uid}`,
    enabled: true,
    type: 'selective',
    position: 'before_character_definition',
    depth: null,
    order: 100,
    probability: 100,
    keys: [`key-${uid}`],
    logic: 'and_any',
    filters: [],
    scan_depth: 'same_as_global',
    case_sensitive: 'same_as_global',
    match_whole_words: 'same_as_global',
    use_group_scoring: 'same_as_global',
    automation_id: null,
    exclude_recursion: false,
    prevent_recursion: false,
    delay_until_recursion: false,
    content: `content-${uid}`,
    group: '',
    group_prioritized: false,
    group_weight: 100,
    sticky: null,
    cooldown: null,
    delay: null,
    ...partial,
  };
}

function makeNativeEntry(uid: number, partial: Partial<NativeWorldbookEntry> = {}): NativeWorldbookEntry {
  return {
    uid,
    key: [`key-${uid}`],
    keysecondary: [],
    comment: `entry-${uid}`,
    content: `content-${uid}`,
    constant: false,
    selective: true,
    selectiveLogic: 0,
    order: 100,
    position: 0,
    disable: false,
    delayUntilRecursion: 0,
    probability: 100,
    depth: 4,
    role: 0,
    group: '',
    groupOverride: false,
    groupWeight: 100,
    scanDepth: null,
    caseSensitive: null,
    matchWholeWords: null,
    useGroupScoring: null,
    automationId: '',
    displayIndex: uid,
    ...partial,
  };
}

function makeNativeBook(entries: Record<string, NativeWorldbookEntry>, extra: AnyRecord = {}) {
  return { entries, ...extra };
}

afterEach(() => {
  vi.unstubAllGlobals();
  const g = globalThis as AnyRecord;
  delete g.SillyTavern;
  delete g.TavernHelper;
  delete g.world_names;
  delete g.SillyTavern_API_ACU;
  delete g.selected_world_info;
});

// ─── Pure helpers ──────────────────────────────────────────────────────────

describe('worldbook: name matching and error classification', () => {
  it('normalizes width, invisible characters, NBSP and combining marks for matching only', () => {
    expect(normalizeWorldbookNameForMatch('  ＡＢ\u200BＣ\u00A0e\u0301  ')).toBe('ABC é');
    expect(normalizeWorldbookNameForMatch('a\uFEFF\n  b')).toBe('a b');
    expect(normalizeWorldbookNameForMatch(null)).toBe('');
  });

  it('resolves exact host names first, then unique trimmed or normalized names, and rejects ambiguity', () => {
    expect(resolveWorldbookNameFromList('剧情书', [' 剧情书 '])).toBe(' 剧情书 ');
    expect(resolveWorldbookNameFromList(' 剧情书 ', [' 剧情书 '])).toBe(' 剧情书 ');
    expect(resolveWorldbookNameFromList('剧情书', [{ name: '剧情书\u3000' }])).toBe('剧情书\u3000');
    expect(resolveWorldbookNameFromList('剧情书', ['剧情书 ', ' 剧情书'])).toBeNull();
    expect(resolveWorldbookNameFromList('剧情书 ', ['剧情书 ', ' 剧情书'])).toBe('剧情书 ');
    expect(resolveWorldbookNameFromList('AB\u200BC', ['ABC', 'ＡＢＣ\u200B'])).toBeNull();
    expect(resolveWorldbookNameFromList('ＡＢ\u200BＣ', ['ABC'])).toBe('ABC');
    expect(resolveWorldbookNameFromList('', ['ABC'])).toBeNull();
    expect(resolveWorldbookNameFromList('ABC', [null, '  '] as unknown[])).toBeNull();
  });

  it('classifies read errors without treating aborts or transport failures as not-found', () => {
    expect(classifyLorebookReadError(new Error('Worldbook "ghost" not found'))).toBe('not_found');
    expect(classifyLorebookReadError(new Error('Could not find the lorebook'))).toBe('not_found');
    expect(classifyLorebookReadError(new Error('世界书“旧书”不存在'))).toBe('not_found');
    expect(classifyLorebookReadError(new Error('未能找到世界书'))).toBe('not_found');
    expect(classifyLorebookReadError(new Error('世界书条目不存在'))).toBe('read_failed');
    expect(classifyLorebookReadError(new Error('permission denied'))).toBe('read_failed');
    expect(classifyLorebookReadError(new Error('TaskAbortedByUser'))).toBe('aborted');
    expect(classifyLorebookReadError(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe('aborted');
    expect(classifyLorebookReadError({ name: 'WorldbookHostApiUnavailableError_ACU' })).toBe('api_unavailable');
    expect(classifyLorebookReadError(new LorebookReadError('invalid_response', 'book'))).toBe('invalid_response');
    expect(isLorebookNotFoundError(new Error('Lorebook "x" does not exist'))).toBe(true);
    expect(isLorebookNotFoundError(new Error('network unavailable'))).toBe(false);
  });
});

describe('worldbook: entry format conversion', () => {
  it('maps native entries to the flat format and preserves host field semantics', () => {
    const depth = nativeEntryToWorldbookEntry(makeNativeEntry(5, {
      position: 4,
      role: 1,
      depth: 2,
      disable: true,
      selectiveLogic: 3,
      key: ['k1', /rx/],
      keysecondary: ['sec'],
      delayUntilRecursion: true,
      comment: ' 保留空白 ',
      displayIndex: 9,
      groupOverride: true,
      scanDepth: 5,
      caseSensitive: true,
      matchWholeWords: false,
      useGroupScoring: true,
      automationId: 'auto-1',
    }));
    expect(depth).toMatchObject({
      uid: 5,
      display_index: 9,
      comment: ' 保留空白 ',
      enabled: false,
      position: 'at_depth_as_user',
      depth: 2,
      logic: 'and_all',
      keys: ['k1', '/rx/'],
      filters: ['sec'],
      delay_until_recursion: true,
      group_prioritized: true,
      scan_depth: 5,
      case_sensitive: true,
      match_whole_words: false,
      use_group_scoring: true,
      automation_id: 'auto-1',
    });

    expect(nativeEntryToWorldbookEntry(makeNativeEntry(1, { position: 0, depth: 3 }))).toMatchObject({
      position: 'before_character_definition',
      depth: null,
    });
    expect(nativeEntryToWorldbookEntry(makeNativeEntry(1, { position: 4, role: 2, depth: 1 })).position)
      .toBe('at_depth_as_assistant');
    expect(nativeEntryToWorldbookEntry(makeNativeEntry(1, { position: 4, role: 9, depth: 1 })).position)
      .toBe('at_depth_as_system');
    expect(nativeEntryToWorldbookEntry(makeNativeEntry(1, { position: 5 })).position).toBe('before_example_messages');
    expect(nativeEntryToWorldbookEntry(makeNativeEntry(1, { position: 6 })).position).toBe('after_example_messages');
    expect(nativeEntryToWorldbookEntry(makeNativeEntry(1, { constant: true, selective: false })).type).toBe('constant');
    expect(nativeEntryToWorldbookEntry(makeNativeEntry(1, { vectorized: true })).type).toBe('vectorized');
    expect(nativeEntryToWorldbookEntry(makeNativeEntry(1, { selectiveLogic: 2 })).logic).toBe('not_any');
    expect(nativeEntryToWorldbookEntry(makeNativeEntry(1, { selectiveLogic: 1 })).logic).toBe('not_all');
    expect(nativeEntryToWorldbookEntry(makeNativeEntry(1, { delayUntilRecursion: 4 })).delay_until_recursion).toBe(4);
    expect(nativeEntryToWorldbookEntry({ uid: 'x' as unknown as number, content: 'c' }, 7).uid).toBe(7);
  });

  it('maps flat entries to native entries, preserving unmodeled host fields on updates', () => {
    const flat = makeFlatEntry(3, {
      type: 'constant',
      position: 'at_depth_as_assistant',
      depth: 3,
      order: 7,
      probability: 80,
      keys: ['alpha'],
      filters: ['beta'],
      logic: 'not_all',
      delay_until_recursion: true,
      group: 'g',
      group_prioritized: true,
      group_weight: 50,
      scan_depth: 4,
      case_sensitive: false,
      match_whole_words: true,
      use_group_scoring: false,
      automation_id: 'aid',
      sticky: 2,
      cooldown: 3,
      delay: 4,
      display_index: 11,
      enabled: false,
      exclude_recursion: true,
      prevent_recursion: true,
    });
    const existing = {
      ...makeNativeEntry(3),
      addMemo: false,
      matchPersonaDescription: true,
      useProbability: false,
    };
    const native = worldbookEntryToNativeEntry(flat, undefined, existing) as unknown as Record<string, unknown>;
    expect(native).toMatchObject({
      uid: 3,
      key: ['alpha'],
      keysecondary: ['beta'],
      constant: true,
      vectorized: false,
      selective: false,
      selectiveLogic: 1,
      order: 7,
      position: 4,
      role: 2,
      depth: 3,
      disable: true,
      excludeRecursion: true,
      preventRecursion: true,
      delayUntilRecursion: 1,
      probability: 80,
      group: 'g',
      groupOverride: true,
      groupWeight: 50,
      scanDepth: 4,
      caseSensitive: false,
      matchWholeWords: true,
      useGroupScoring: false,
      automationId: 'aid',
      sticky: 2,
      cooldown: 3,
      delay: 4,
      displayIndex: 11,
      addMemo: false,
      matchPersonaDescription: true,
      useProbability: false,
    });

    const minimal = worldbookEntryToNativeEntry({ uid: 8, content: 'c' }) as unknown as Record<string, unknown>;
    expect(minimal).toMatchObject({
      uid: 8,
      position: 0,
      role: 0,
      depth: 4,
      order: 100,
      constant: false,
      selective: true,
      scanDepth: null,
      caseSensitive: null,
      matchWholeWords: null,
      useGroupScoring: null,
      automationId: '',
      displayIndex: 8,
    });
  });
});

// ─── Listing and active books ─────────────────────────────────────────────

describe('worldbook: listing names and active bindings', () => {
  it('lists host names with source fallbacks and preserves raw spacing', async () => {
    stubHost({ getWorldInfoNames: async () => [' 书A ', '书B', '书B'] });
    expect(await listWorldbookNames()).toEqual([' 书A ', '书B']);

    stubHost({ getWorldInfoNames: () => { throw new Error('not ready'); }, world_names: ['ctx-book'] });
    expect(await listWorldbookNames()).toEqual(['ctx-book']);

    stubHost(null);
    (globalThis as AnyRecord).world_names = ['global-book'];
    expect(await listWorldbookNames()).toEqual(['global-book']);
    delete (globalThis as AnyRecord).world_names;

    stubHost(null, { getLorebooks: async () => ['helper-book'] });
    expect(await listWorldbookNames()).toEqual(['helper-book']);

    stubHost(null, { getWorldbookNames: async () => [{ name: 'named-book' }] });
    expect(await listWorldbookNames()).toEqual(['named-book']);

    stubHost(null);
    expect(await listWorldbookNames()).toEqual([]);
  });

  it('reads the primary worldbook from character extensions before helper fallbacks', async () => {
    stubHost({
      characters: [{ name: 'A', avatar: 'a.png', data: { extensions: { world: 'native-primary' } } }],
      characterId: 0,
    });
    expect(await getPrimaryWorldbookName()).toBe('native-primary');

    stubHost({
      characters: [{ name: 'A', avatar: 'a.png', extensions: { world: 'top-level' } }],
      this_chid: 0,
    });
    expect(await getPrimaryWorldbookName()).toBe('top-level');

    stubHost({ characters: [] }, { getCurrentCharPrimaryLorebook: async () => 'helper-primary' });
    expect(await getPrimaryWorldbookName()).toBe('helper-primary');

    stubHost({}, {
      getCharLorebooks: async () => ({ primary: 'binding-primary', additional: ['extra'] }),
    });
    expect(await getPrimaryWorldbookName()).toBe('binding-primary');

    stubHost({}, { getCharWorldbookNames: async () => ({ primary: 'names-primary', additional: [] }) });
    expect(await getPrimaryWorldbookName()).toBe('names-primary');

    stubHost(null);
    expect(await getPrimaryWorldbookName()).toBeNull();
  });

  it('collects active global names from the host module shape', () => {
    const mod = {
      selected_world_info: ['激活书A', ' 激活书B '],
      getWorldInfoSettings: () => ({ world_info: { globalSelect: ['全局书C', '激活书A'] } }),
    };
    expect(collectActiveWorldbookNamesFromHostModule(mod)).toEqual(['激活书A', ' 激活书B ', '全局书C']);
    expect(collectActiveWorldbookNamesFromHostModule({ selected_world_info: 'bad' })).toEqual([]);
    expect(collectActiveWorldbookNamesFromHostModule({ getWorldInfoSettings: () => { throw new Error('x'); } })).toEqual([]);
    expect(collectActiveWorldbookNamesFromHostModule(null)).toEqual([]);
  });

  it('merges active globals, character bindings and extraBooks for generation', async () => {
    stubHost({
      selected_world_info: ['ctx-global'],
      world_info: { globalSelect: ['ctx-select'], charLore: [{ name: 'Erin', extraBooks: ['extra-book'] }] },
      characters: [{ name: 'Erin', avatar: 'Erin.png', data: { extensions: { world: 'char-primary' } } }],
      characterId: 0,
    }, {
      getCharLorebooks: async () => ({ primary: 'helper-primary', additional: ['helper-additional'] }),
      getGlobalWorldbookNames: async () => ['helper-global'],
    });
    const names = await getActiveWorldbookNames();
    expect(names).toEqual(expect.arrayContaining([
      'ctx-global',
      'ctx-select',
      'extra-book',
      'char-primary',
      'helper-primary',
      'helper-additional',
    ]));
    expect(new Set(names).size).toBe(names.length);
  });
});

// ─── Native reads ──────────────────────────────────────────────────────────

describe('worldbook: native reads', () => {
  it('reads native entries, normalizes mixed shapes and sorts by uid', async () => {
    const loadWorldInfo = vi.fn(async () => makeNativeBook({
      b: makeNativeEntry(2, { comment: 'second', position: 4, role: 2, depth: 1 }),
      a: makeNativeEntry(1, { comment: 'first', constant: true }),
      c: {
        uid: 5,
        keys: ['flat-key'],
        enabled: true,
        position: 'after_author_note',
        type: 'selective',
        content: 'flat',
      },
    }));
    stubHost({ loadWorldInfo });

    const entries = await getWorldbookEntries(' 书A ');
    expect(loadWorldInfo).toHaveBeenCalledWith(' 书A ');
    expect(entries.map((entry) => entry.uid)).toEqual([1, 2, 5]);
    expect(entries[1]).toMatchObject({ comment: 'second', position: 'at_depth_as_assistant', depth: 1 });
    expect(entries[2]).toMatchObject({ comment: '', position: 'after_author_note', keys: ['flat-key'] });
    expect(entries[0].type).toBe('constant');
  });

  it('throws typed read errors for missing APIs, missing books and malformed payloads', async () => {
    stubHost(null);
    await expect(getWorldbookEntries('book')).rejects.toMatchObject({
      name: 'LorebookReadError',
      code: 'api_unavailable',
      bookName: 'book',
    });

    stubHost({ loadWorldInfo: vi.fn(async () => null), getWorldInfoNames: async () => ['book'] });
    await expect(getWorldbookEntries('book')).rejects.toMatchObject({ code: 'not_found', bookName: 'book' });

    stubHost({ loadWorldInfo: vi.fn(async () => ({ notEntries: true })), getWorldInfoNames: async () => [] });
    await expect(getWorldbookEntries('book')).rejects.toMatchObject({ code: 'invalid_response' });

    stubHost({ loadWorldInfo: vi.fn(async () => ({ entries: { 1: 'bad' } })), getWorldInfoNames: async () => [] });
    await expect(getWorldbookEntries('book')).rejects.toMatchObject({ code: 'invalid_response' });

    stubHost({ loadWorldInfo: vi.fn(async () => { throw new Error('permission denied'); }) });
    await expect(getWorldbookEntries('book')).rejects.toMatchObject({ code: 'read_failed' });

    await expect(getWorldbookEntries('   ')).rejects.toMatchObject({ code: 'invalid_book_name' });
  });

  it('retries a not-found read once with the unique live-list name', async () => {
    const loadWorldInfo = vi.fn()
      .mockRejectedValueOnce(new Error('Worldbook "ABC" not found'))
      .mockResolvedValueOnce(makeNativeBook({ 1: makeNativeEntry(1, { content: 'found' }) }));
    stubHost({ loadWorldInfo, getWorldInfoNames: async () => ['ＡＢ\u200BＣ'] });

    const entries = await getWorldbookEntries('ABC');
    expect(entries).toHaveLength(1);
    expect(entries[0].content).toBe('found');
    expect(loadWorldInfo).toHaveBeenNthCalledWith(1, 'ABC');
    expect(loadWorldInfo).toHaveBeenNthCalledWith(2, 'ＡＢ\u200BＣ');
  });

  it('falls back to TavernHelper entries when the native reader is unavailable', async () => {
    const helper = {
      getLorebookEntries: vi.fn(async () => [
        { uid: 2, comment: 'b', keys: ['k2'], enabled: true, position: 'after_example_messages' },
        { uid: 1, comment: 'a', keys: ['k1'], enabled: false, position: 'at_depth_as_system', depth: 2, type: 'constant' },
      ]),
    };
    stubHost(null, helper);

    const entries = await getWorldbookEntries('helper-book');
    expect(helper.getLorebookEntries).toHaveBeenCalledWith('helper-book');
    expect(entries.map((entry) => entry.uid)).toEqual([1, 2]);
    expect(entries[0]).toMatchObject({ comment: 'a', enabled: false, position: 'at_depth_as_system', depth: 2, type: 'constant' });
    expect(entries[1].position).toBe('after_example_messages');

    helper.getLorebookEntries = vi.fn(async () => 'bad' as unknown as unknown[]);
    await expect(getWorldbookEntries('helper-book')).rejects.toMatchObject({ code: 'invalid_response' });

    helper.getLorebookEntries = vi.fn(async () => [null] as unknown as unknown[]);
    await expect(getWorldbookEntries('helper-book')).rejects.toMatchObject({ code: 'invalid_response' });
  });
});

// ─── Native mutations ──────────────────────────────────────────────────────

describe('worldbook: native mutations', () => {
  function installNativeBook(entries: Record<string, NativeWorldbookEntry>, extra: AnyRecord = {}) {
    let book: AnyRecord = makeNativeBook(entries, extra);
    const saveWorldInfo = vi.fn(async (_name: string, data: AnyRecord) => {
      book = data;
    });
    const updateWorldInfoList = vi.fn(async () => undefined);
    const loadWorldInfo = vi.fn(async () => book);
    stubHost({ loadWorldInfo, saveWorldInfo, updateWorldInfoList, getWorldInfoNames: async () => ['book'] });
    return { saveWorldInfo, updateWorldInfoList, loadWorldInfo, getBook: () => book };
  }

  it('replaces the entry set, preserves unmodeled fields and allocates fresh UIDs', async () => {
    const { saveWorldInfo, updateWorldInfoList, getBook } = installNativeBook({
      1: makeNativeEntry(1, { comment: 'keep', addMemo: false, matchScenario: true }),
      2: makeNativeEntry(2, { comment: 'drop' }),
    }, { unnamedExtra: true });

    const written = await saveWorldbookEntries('book', [
      makeFlatEntry(1, { comment: 'kept', content: 'new content' }),
      makeFlatEntry(99, { uid: undefined as unknown as number, comment: 'fresh-1' }),
      makeFlatEntry(100, { uid: 1 as number, comment: 'dup-uid' }),
    ]);

    expect(saveWorldInfo).toHaveBeenCalledTimes(1);
    const [name, saved, immediate] = saveWorldInfo.mock.calls[0] as [string, AnyRecord, boolean];
    expect(name).toBe('book');
    expect(immediate).toBe(true);
    expect(saved.unnamedExtra).toBe(true);
    expect(Object.keys(saved.entries as Record<string, unknown>).sort()).toEqual(['1', '3', '4']);
    const savedEntry1 = (saved.entries as Record<string, AnyRecord>)['1'];
    expect(savedEntry1).toMatchObject({ comment: 'kept', content: 'new content', addMemo: false, matchScenario: true });
    expect(written.map((entry) => entry.uid).sort((a, b) => a - b)).toEqual([1, 3, 4]);
    expect(written.find((entry) => entry.uid === 3)?.comment).toBe('fresh-1');
    expect(written.find((entry) => entry.uid === 4)?.comment).toBe('dup-uid');
    expect(getBook().entries).toBe(saved.entries);
    expect(updateWorldInfoList).toHaveBeenCalledTimes(1);
  });

  it('upserts by uid or exact comment, creates missing entries and resolves duplicates in one batch', async () => {
    const { saveWorldInfo } = installNativeBook({
      1: makeNativeEntry(1, { comment: 'alpha', content: 'old', addMemo: true }),
      2: makeNativeEntry(2, { comment: 'beta', content: 'beta-old' }),
    });

    const result = await upsertWorldbookEntries('book', [
      { uid: 1, content: 'patched' },
      { comment: 'beta', order: 5 } as WorldbookEntry,
      { comment: 'new-one', content: 'first' } as WorldbookEntry,
      { comment: 'new-one', content: 'second' } as WorldbookEntry,
    ]);

    expect(saveWorldInfo).toHaveBeenCalledTimes(1);
    expect(result.map((entry) => entry.uid)).toEqual([1, 2, 3]);
    expect(result.find((entry) => entry.uid === 1)).toMatchObject({ comment: 'alpha', content: 'patched', order: 100 });
    expect(result.find((entry) => entry.uid === 2)).toMatchObject({ comment: 'beta', content: 'beta-old', order: 5 });
    expect(result.find((entry) => entry.uid === 3)).toMatchObject({ comment: 'new-one', content: 'second' });
  });

  it('skips writes when an upsert or delete matches nothing', async () => {
    const { saveWorldInfo } = installNativeBook({ 1: makeNativeEntry(1, { comment: 'alpha' }) });
    const unchanged = await upsertWorldbookEntries('book', []);
    expect(unchanged).toHaveLength(1);
    expect(unchanged[0].uid).toBe(1);
    expect(saveWorldInfo).not.toHaveBeenCalled();

    const noMatch = await deleteWorldbookEntries('book', () => false);
    expect(noMatch.map((entry) => entry.uid)).toEqual([1]);
    expect(saveWorldInfo).not.toHaveBeenCalled();
  });

  it('deletes matching entries and keeps remaining ones in uid order', async () => {
    const { saveWorldInfo } = installNativeBook({
      1: makeNativeEntry(1, { comment: 'keep' }),
      2: makeNativeEntry(2, { comment: 'remove' }),
      3: makeNativeEntry(3, { comment: 'keep-2' }),
    });
    const remaining = await deleteWorldbookEntries('book', (entry) => entry.comment === 'remove');
    expect(remaining.map((entry) => entry.uid)).toEqual([1, 3]);
    const saved = saveWorldInfo.mock.calls[0][1] as AnyRecord;
    expect(Object.keys(saved.entries as Record<string, unknown>)).toEqual(['1', '3']);
  });

  it('validates inputs and never writes when the read fails', async () => {
    const saveWorldInfo = vi.fn(async () => undefined);
    stubHost({
      loadWorldInfo: vi.fn(async () => { throw new Error('permission denied'); }),
      saveWorldInfo,
    });
    await expect(saveWorldbookEntries('book', [makeFlatEntry(1)])).rejects.toMatchObject({
      code: 'read_failed',
    });
    expect(saveWorldInfo).not.toHaveBeenCalled();

    await expect(saveWorldbookEntries(' ', [])).rejects.toMatchObject({ code: 'invalid_book_name' });
    await expect(saveWorldbookEntries('book', 'bad' as unknown as WorldbookEntry[])).rejects.toMatchObject({
      name: 'LorebookWriteError',
      code: 'invalid_entry',
    });
    stubHost({ loadWorldInfo: vi.fn(async () => ({ entries: {} })), saveWorldInfo });
    await expect(saveWorldbookEntries('book', [null as unknown as WorldbookEntry])).rejects.toMatchObject({
      code: 'invalid_entry',
    });
    await expect(upsertWorldbookEntries('book', [{ content: 'no id' } as WorldbookEntry])).rejects.toMatchObject({
      code: 'invalid_entry',
    });
    await expect(deleteWorldbookEntries('book', null as unknown as () => boolean)).rejects.toMatchObject({
      code: 'invalid_entry',
    });
  });

  it('wraps save failures and reports unavailable write APIs', async () => {
    stubHost({
      loadWorldInfo: vi.fn(async () => makeNativeBook({})),
      saveWorldInfo: vi.fn(async () => { throw new Error('disk full'); }),
    });
    await expect(saveWorldbookEntries('book', [makeFlatEntry(1)])).rejects.toMatchObject({
      name: 'LorebookWriteError',
      code: 'write_failed',
    });

    stubHost({ loadWorldInfo: vi.fn(async () => makeNativeBook({})) });
    await expect(saveWorldbookEntries('book', [])).rejects.toMatchObject({
      name: 'LorebookWriteError',
      code: 'api_unavailable',
    });

    stubHost(null);
    await expect(saveWorldbookEntries('book', [])).rejects.toMatchObject({
      name: 'LorebookWriteError',
      code: 'api_unavailable',
    });
  });

  it('serializes concurrent read-modify-write mutations per book', async () => {
    let book: AnyRecord = makeNativeBook({});
    const loadWorldInfo = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return book;
    });
    const saveWorldInfo = vi.fn(async (_name: string, data: AnyRecord) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      book = data;
    });
    stubHost({ loadWorldInfo, saveWorldInfo, getWorldInfoNames: async () => ['book'] });

    await Promise.all([
      upsertWorldbookEntries('book', [{ comment: 'one', content: '1' } as WorldbookEntry]),
      upsertWorldbookEntries('book', [{ comment: 'two', content: '2' } as WorldbookEntry]),
    ]);

    expect(saveWorldInfo).toHaveBeenCalledTimes(2);
    const finalEntries = readEntriesFromBook(book);
    expect(finalEntries.map((entry) => entry.comment).sort()).toEqual(['one', 'two']);
  });
});

function readEntriesFromBook(book: AnyRecord): WorldbookEntry[] {
  return Object.values(book.entries as Record<string, NativeWorldbookEntry>)
    .map((entry) => nativeEntryToWorldbookEntry(entry));
}

// ─── Helper fallback mutations ────────────────────────────────────────────

describe('worldbook: TavernHelper fallback mutations', () => {
  it('saves via create/update/delete helper calls and maps returned uids', async () => {
    const helper = {
      getLorebookEntries: vi.fn(async () => [makeFlatEntry(1, { comment: 'old' }), makeFlatEntry(2, { comment: 'stale' })]),
      createLorebookEntries: vi.fn(async (_book: string, creates: AnyRecord[]) => ({
        new_uids: creates.map((_entry, index) => 10 + index),
      })),
      setLorebookEntries: vi.fn(async () => undefined),
      deleteLorebookEntries: vi.fn(async () => undefined),
    };
    stubHost(null, helper);

    const written = await saveWorldbookEntries('book', [
      makeFlatEntry(1, { comment: 'updated' }),
      { ...makeFlatEntry(0), uid: undefined as unknown as number, comment: 'created' },
    ]);

    const creates = helper.createLorebookEntries.mock.calls[0][1] as AnyRecord[];
    expect(creates).toHaveLength(1);
    expect(creates[0]).not.toHaveProperty('uid');
    expect(creates[0]).not.toHaveProperty('display_index');
    expect(helper.setLorebookEntries).toHaveBeenCalledWith('book', [expect.objectContaining({ uid: 1, comment: 'updated' })]);
    expect(helper.deleteLorebookEntries).toHaveBeenCalledWith('book', [2]);
    expect(written.map((entry) => entry.uid)).toEqual([1, 10]);
    expect(written.find((entry) => entry.uid === 10)?.comment).toBe('created');
  });

  it('upserts via helper by uid/comment and only updates changed entries', async () => {
    const helper = {
      getLorebookEntries: vi.fn(async () => [makeFlatEntry(1, { comment: 'alpha', content: 'a' }), makeFlatEntry(2, { comment: 'beta' })]),
      createLorebookEntries: vi.fn(async (_book: string, creates: AnyRecord[]) => ({
        new_uids: creates.map((_entry, index) => 20 + index),
      })),
      setLorebookEntries: vi.fn(async () => undefined),
      deleteLorebookEntries: vi.fn(async () => undefined),
    };
    stubHost(null, helper);

    const result = await upsertWorldbookEntries('book', [
      { uid: 1, content: 'patched' } as WorldbookEntry,
      { comment: 'beta', content: 'beta-new' } as WorldbookEntry,
      { comment: 'created', content: 'c' } as WorldbookEntry,
    ]);

    expect(helper.createLorebookEntries).toHaveBeenCalledTimes(1);
    expect(helper.setLorebookEntries).toHaveBeenCalledWith('book', expect.arrayContaining([
      expect.objectContaining({ uid: 1, content: 'patched' }),
      expect.objectContaining({ uid: 2, content: 'beta-new' }),
    ]));
    expect(result.map((entry) => entry.uid).sort((a, b) => a - b)).toEqual([1, 2, 20]);
  });

  it('deletes via helper and fails closed on missing or partial helper APIs', async () => {
    const helper = {
      getLorebookEntries: vi.fn(async () => [makeFlatEntry(1, { comment: 'a' }), makeFlatEntry(2, { comment: 'b' })]),
      deleteLorebookEntries: vi.fn(async () => undefined),
    };
    stubHost(null, helper);
    const remaining = await deleteWorldbookEntries('book', (entry) => entry.uid === 1);
    expect(remaining.map((entry) => entry.uid)).toEqual([2]);
    expect(helper.deleteLorebookEntries).toHaveBeenCalledWith('book', [1]);

    await expect(upsertWorldbookEntries('book', [{ comment: 'new', content: 'x' } as WorldbookEntry])).rejects.toMatchObject({
      name: 'LorebookWriteError',
      code: 'api_unavailable',
    });

    const partialHelper = {
      getLorebookEntries: vi.fn(async () => []),
      createLorebookEntries: vi.fn(async () => ({ new_uids: [] })),
      setLorebookEntries: vi.fn(async () => undefined),
      deleteLorebookEntries: vi.fn(async () => undefined),
    };
    stubHost(null, partialHelper);
    await expect(saveWorldbookEntries('book', [makeFlatEntry(5)])).rejects.toMatchObject({
      name: 'LorebookWriteError',
      code: 'write_failed',
    });
  });
});

// ─── worldbook-file-gateway ────────────────────────────────────────────────

function jsonResponse(body: unknown, init: { status?: number; statusText?: string; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    statusText: init.statusText ?? 'OK',
    headers: { 'Content-Type': 'application/json', ...init.headers },
  });
}

describe('worldbook-file-gateway: path normalization', () => {
  it('validates relative paths and strips redundant slashes', () => {
    expect(normalizeHostFilePath(' /user//files/a b.json ')).toBe('user/files/a b.json');
    expect(() => normalizeHostFilePath(123)).toThrow('文件路径必须是字符串');
    expect(() => normalizeHostFilePath('   ')).toThrow('文件路径不能为空');
    expect(() => normalizeHostFilePath('/')).toThrow('文件路径不能为空');
    expect(() => normalizeHostFilePath('a\\b')).toThrow('反斜杠');
    expect(() => normalizeHostFilePath('a\0b')).toThrow('空字符');
    expect(() => normalizeHostFilePath('a/../b')).toThrow('.. 路径段');
    expect(() => normalizeHostFilePath('./a')).toThrow('. 路径段');
  });
});

describe('worldbook-file-gateway: fallback storage without fetch', () => {
  it('uploads, reads and deletes files through the session fallback store', async () => {
    vi.stubGlobal('fetch', undefined);
    const path = 'fallback-scenario/a.json';
    expect(await fetchHostFile(path)).toEqual({ ok: true, found: false, path, backend: 'fallback' });

    expect(await uploadHostFile(path, { hello: '世界' })).toEqual({ ok: true, path, backend: 'fallback' });
    const read = await fetchHostFile('/' + path);
    expect(read).toEqual({ ok: true, found: true, path, text: '{"hello":"世界"}', backend: 'fallback' });

    expect(await uploadHostFile('fallback-scenario/raw.txt', 'text-data')).toMatchObject({ ok: true, backend: 'fallback' });
    expect((await fetchHostFile('fallback-scenario/raw.txt')).text).toBe('text-data');

    const bytes = new TextEncoder().encode('bytes-data');
    expect(await uploadHostFile('fallback-scenario/bytes.txt', bytes)).toMatchObject({ ok: true, backend: 'fallback' });
    expect((await fetchHostFile('fallback-scenario/bytes.txt')).text).toBe('bytes-data');

    expect(await fetchHostFile('fallback-scenario/missing.json')).toEqual({
      ok: true,
      found: false,
      path: 'fallback-scenario/missing.json',
      backend: 'fallback',
    });

    expect(await deleteHostFile(path)).toEqual({ ok: true, path, backend: 'fallback', missing: false });
    expect((await fetchHostFile(path)).found).toBe(false);
    expect(await deleteHostFile(path)).toEqual({ ok: true, path, backend: 'fallback', missing: true });
  });

  it('rejects invalid paths and unserializable payloads without throwing', async () => {
    vi.stubGlobal('fetch', undefined);
    expect(await uploadHostFile('../escape.json', 'x')).toMatchObject({ ok: false, path: '../escape.json' });
    expect(await fetchHostFile(42 as unknown as string)).toMatchObject({ ok: false, found: false });
    expect(await deleteHostFile('')).toMatchObject({ ok: false, error: expect.stringContaining('路径') });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(await uploadHostFile('bad/circular.json', circular)).toMatchObject({ ok: false, error: '文件内容无法序列化。' });
  });
});

describe('worldbook-file-gateway: host endpoints', () => {
  it('uploads over the host file endpoint with merged headers and base64 payload', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: string, init: RequestInit = {}) => {
      calls.push({ url: String(input), init });
      return jsonResponse({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);
    stubHost({ getRequestHeaders: () => ({ 'X-CSRF': 'token', 'content-type': 'text/plain' }) });

    const result = await uploadHostFile('/folder/my file.json', { hello: '世界' }, {
      headers: { 'Content-Type': 'application/json', 'X-Extra': '1' },
    });

    expect(result).toEqual({ ok: true, path: 'folder/my file.json', backend: 'host', status: 200 });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/files/upload');
    expect(calls[0].init.method).toBe('POST');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['X-CSRF']).toBe('token');
    expect(headers['X-Extra']).toBe('1');
    expect(headers['Content-Type']).toBe('application/json');
    expect(Object.keys(headers).filter((key) => key.toLowerCase() === 'content-type')).toHaveLength(1);
    const body = JSON.parse(String(calls[0].init.body)) as { name: string; data: string };
    expect(body.name).toBe('folder/my file.json');
    expect(Buffer.from(body.data, 'base64').toString('utf8')).toBe('{"hello":"世界"}');
  });

  it('degrades to fallback storage for absent endpoints and network failures, but reports real HTTP errors', async () => {
    const fallbackPath = 'host-scenario/degraded.json';
    vi.stubGlobal('fetch', vi.fn(async () => new Response('no', { status: 405, statusText: 'Method Not Allowed' })));
    expect(await uploadHostFile(fallbackPath, 'v1')).toMatchObject({ ok: true, backend: 'fallback', status: 405 });
    expect((await fetchHostFile(fallbackPath)).text).toBe('v1');

    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    expect(await uploadHostFile(fallbackPath, 'v2')).toEqual({ ok: true, path: fallbackPath, backend: 'fallback' });
    expect((await fetchHostFile(fallbackPath)).text).toBe('v2');

    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 500, statusText: 'Server Error' })));
    expect(await uploadHostFile('host-scenario/error.json', 'x')).toEqual({
      ok: false,
      path: 'host-scenario/error.json',
      backend: 'host',
      status: 500,
      error: '上传文件失败（HTTP 500）。',
    });
    expect(await fetchHostFile('host-scenario/error.json')).toEqual({
      ok: false,
      found: false,
      path: 'host-scenario/error.json',
      backend: 'host',
      status: 500,
      error: '读取文件失败（HTTP 500）。',
    });
  });

  it('reads host files with encoded paths and honors 404/fallback semantics', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
      calls.push({ url: String(input), init });
      if (String(input).includes('missing')) return new Response('nf', { status: 404, statusText: 'Not Found' });
      if (String(input).includes('absent')) return new Response('na', { status: 501, statusText: 'Not Implemented' });
      if (String(input).includes('forbidden')) return new Response('no', { status: 403, statusText: 'Forbidden' });
      return new Response('file-body', { status: 200, headers: { 'Content-Type': 'text/plain' } });
    }));
    stubHost({ getRequestHeaders: () => ({ 'X-A': '1' }) });
    vi.spyOn(Date, 'now').mockReturnValue(12345);

    const ok = await fetchHostFile('folder/my file.txt');
    expect(ok).toEqual({
      ok: true,
      found: true,
      path: 'folder/my file.txt',
      text: 'file-body',
      backend: 'host',
      status: 200,
    });
    expect(calls[0].url).toBe('/user/files/folder/my%20file.txt?t=12345');
    expect(calls[0].init.method).toBe('GET');
    expect((calls[0].init.headers as Record<string, string>)['X-A']).toBe('1');

    expect(await fetchHostFile('missing.txt')).toEqual({
      ok: true,
      found: false,
      path: 'missing.txt',
      backend: 'host',
      status: 404,
    });
    expect(await fetchHostFile('absent.txt')).toEqual({
      ok: true,
      found: false,
      path: 'absent.txt',
      backend: 'fallback',
      status: 501,
    });
    expect(await fetchHostFile('forbidden.txt')).toMatchObject({ ok: false, found: false, status: 403 });
  });

  it('honors cancellation signals for upload, read and delete', async () => {
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('should not be called');
    }));
    expect(await uploadHostFile('a.json', 'x', { signal: controller.signal })).toMatchObject({ ok: false, aborted: true });
    expect(await fetchHostFile('a.json', { signal: controller.signal })).toMatchObject({ ok: false, aborted: true });
    expect(await deleteHostFile('a.json', { signal: controller.signal })).toMatchObject({ ok: false, aborted: true });

    const live = new AbortController();
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit = {}) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
      setTimeout(() => live.abort(), 0);
    })));
    expect(await uploadHostFile('a.json', 'x', { signal: live.signal })).toMatchObject({ ok: false, aborted: true });
  });

  it('propagates abort signals that fire during the delete existence probe', async () => {
    const controller = new AbortController();
    vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
      if (String(input).endsWith('/api/files/delete')) {
        return new Response('nf', { status: 404, statusText: 'Not Found' });
      }
      if ((init.method ?? 'GET') === 'HEAD') {
        controller.abort();
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      }
      return new Response('', { status: 404 });
    }));
    await expect(deleteHostFile('abort-probe.json', { signal: controller.signal }))
      .resolves.toMatchObject({ ok: false, aborted: true });
  });

  it('deletes host files, tries path conventions and requires a probe to trust 404', async () => {
    const calls: string[] = [];
    const makeStorage = (deleteStatus: number, probeStatus: number, probeMethod = 'HEAD') => {
      calls.length = 0;
      vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET';
        calls.push(`${method} ${String(input)}`);
        if (String(input).endsWith('/api/files/delete')) {
          return new Response('nf', { status: deleteStatus, statusText: 'status' });
        }
        if (method === 'HEAD') {
          return new Response(null, { status: probeMethod === 'GET' ? 405 : probeStatus });
        }
        return new Response('', { status: probeStatus, statusText: 'probe' });
      }));
    };

    // Successful delete stops at the first accepted candidate.
    const okFetch = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', okFetch);
    expect(await deleteHostFile('a.json')).toEqual({
      ok: true,
      path: 'a.json',
      backend: 'host',
      status: 200,
    });
    expect(okFetch).toHaveBeenCalledTimes(1);
    const okBody = JSON.parse(String((okFetch.mock.calls[0] as unknown[])[1] && ((okFetch.mock.calls[0] as [string, RequestInit])[1].body)));
    expect(okBody).toEqual({ path: 'user/files/a.json' });

    // 404 + probe 404 proves the file is gone.
    makeStorage(404, 404);
    expect(await deleteHostFile('a.json')).toEqual({ ok: true, path: 'a.json', backend: 'host', missing: true, status: 404 });
    expect(calls.filter((call) => call.startsWith('POST /api/files/delete'))).toHaveLength(4);
    expect(calls.filter((call) => call.startsWith('HEAD '))).toHaveLength(1);

    // 404 + probe present means deletion did not take effect.
    makeStorage(404, 200);
    expect(await deleteHostFile('a.json')).toMatchObject({
      ok: false,
      error: '删除未生效：探测到文件仍然存在。',
    });

    // 404 + unknown probe result cannot prove absence.
    makeStorage(404, 503);
    expect(await deleteHostFile('a.json')).toMatchObject({
      ok: false,
      error: '删除结果无法确认：文件存在性探测失败。',
    });

    // HEAD unsupported falls back to GET during the probe.
    makeStorage(404, 404, 'GET');
    expect(await deleteHostFile('a.json')).toMatchObject({ ok: true, missing: true });

    // Endpoint absent (405) is treated as fallback deletion.
    makeStorage(405, 404);
    expect(await deleteHostFile('a.json')).toMatchObject({ ok: true, backend: 'fallback' });

    // Real HTTP failure reports the status.
    makeStorage(500, 404);
    expect(await deleteHostFile('a.json')).toMatchObject({
      ok: false,
      backend: 'host',
      status: 500,
    });

    // A network-level rejection falls back to the session store.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    expect(await deleteHostFile('network-only.json')).toEqual({
      ok: true,
      path: 'network-only.json',
      backend: 'fallback',
      missing: true,
    });
  });

  it('clears a stale fallback entry when host deletion succeeds or fallback network path runs', async () => {
    vi.stubGlobal('fetch', undefined);
    await uploadHostFile('stale-entry.json', 'old');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 200 })));
    expect(await deleteHostFile('stale-entry.json')).toMatchObject({ ok: true, backend: 'host' });
    vi.stubGlobal('fetch', undefined);
    expect((await fetchHostFile('stale-entry.json')).found).toBe(false);
  });
});
