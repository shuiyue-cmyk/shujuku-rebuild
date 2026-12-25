import { describe, expect, it, vi } from 'vitest';
import {
  CHAT_SAVE_COALESCE_DEFER_MAX_MS,
  TauriTavernHostGateway,
  normalizeWorldbookName,
  resolveWorldbookNameFromList,
} from '../../../src/infra/host';
import type { Clock, Logger } from '../../../src/core/contracts';

function createFakeClock(start = 1_000): { clock: Clock; advance: (ms: number) => void } {
  let now = start;
  return {
    clock: { now: () => now },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function createSpyLogger(): Logger & { warns: string[] } {
  const warns: string[] = [];
  return {
    warns,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((msg: string) => {
      warns.push(msg);
    }),
    error: vi.fn(),
  };
}

function createEventSource() {
  const map = new Map<string, Set<(...args: unknown[]) => void>>();
  return {
    on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      let set = map.get(event);
      if (!set) {
        set = new Set();
        map.set(event, set);
      }
      set.add(fn);
    }),
    removeListener: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      map.get(event)?.delete(fn);
    }),
    emit: vi.fn((event: string, ...args: unknown[]) => {
      const listeners = map.get(event);
      if (!listeners) return;
      for (const fn of [...listeners]) {
        fn(...args);
      }
    }),
    listenerCount: (event: string) => map.get(event)?.size ?? 0,
  };
}

function createMockHost(contextOverrides: Record<string, unknown> = {}, winOverrides: Record<string, unknown> = {}) {
  const ctx: Record<string, unknown> = {
    chat: [],
    chatId: 'chat-1',
    characterId: 0,
    characters: [{ name: 'Alice', avatar: 'alice.png', description: 'Heroine' }],
    name1: 'Bob',
    extensionSettings: {},
    saveSettingsDebounced: vi.fn(),
    saveChat: vi.fn().mockResolvedValue(undefined),
    ...contextOverrides,
  };
  const win: Record<string, unknown> = {
    SillyTavern: {
      getContext: () => ctx,
    },
    ...winOverrides,
  };
  return { win, ctx };
}

describe('TauriTavernHostGateway', () => {
  describe('host resolution and state accessors', () => {
    it('degrades gracefully when window or SillyTavern context is missing', () => {
      const gw = new TauriTavernHostGateway({ getWindow: () => null });
      expect(gw.isHostReady()).toBe(false);
      expect(gw.getChat()).toEqual([]);
      expect(gw.getChatLength()).toBe(0);
      expect(gw.getChatId()).toBeNull();
      expect(gw.getCharacterId()).toBeNull();
      expect(gw.getUserName()).toBe('用户');
      expect(gw.getPersonaDescription()).toBe('');
      expect(gw.getCurrentCharacter()).toBeNull();
      expect(gw.getExtensionSettings()).toBeNull();
      expect(gw.getRequestHeaders()).toEqual({});
      expect(gw.isWorldbookAvailable()).toBe(false);
      gw.dispose();
    });

    it('handles throwing getContext() gracefully', () => {
      const logger = createSpyLogger();
      const gw = new TauriTavernHostGateway({
        logger,
        getWindow: () => ({
          SillyTavern: {
            getContext: () => {
              throw new Error('boom');
            },
          },
        }),
      });
      expect(gw.isHostReady()).toBe(false);
      expect(logger.warns.some(w => w.includes('getContext'))).toBe(true);
    });

    it('normalizes invalid character IDs and falls back to window.this_chid', () => {
      const cases: Array<[unknown, string | null]> = [
        [null, null],
        [undefined, null],
        ['', null],
        ['   ', null],
        ['null', null],
        ['NULL', null],
        ['undefined', null],
        ['Undefined', null],
        [0, '0'],
        [3, '3'],
        [' 7 ', '7'],
      ];
      for (const [rawId, expected] of cases) {
        const { win } = createMockHost({ characterId: rawId, this_chid: undefined });
        const gw = new TauriTavernHostGateway({ getWindow: () => win });
        expect(gw.getCharacterId()).toBe(expected);
      }

      const { win } = createMockHost({ characterId: 'null', this_chid: undefined }, { this_chid: '4' });
      const gw = new TauriTavernHostGateway({ getWindow: () => win });
      expect(gw.getCharacterId()).toBe('4');
    });

    it('resolves chat, chatId (getter over property), userName, persona, and character', () => {
      const chat = [{ name: 'Bob', is_user: true, mes: 'hi' }];
      const { win } = createMockHost(
        {
          chat,
          chatId: 'fallback-chat',
          getCurrentChatId: () => '  getter-chat  ',
          name1: '   ',
          powerUserSettings: { persona_description: 'Brave explorer' },
        },
        {
          power_user: { persona_description: 'Fallback persona' },
        },
      );
      const gw = new TauriTavernHostGateway({ getWindow: () => win });
      expect(gw.isHostReady()).toBe(true);
      expect(gw.getChat()).toBe(chat);
      expect(gw.getChatLength()).toBe(1);
      expect(gw.getChatId()).toBe('getter-chat');
      expect(gw.getUserName()).toBe('用户');
      expect(gw.getPersonaDescription()).toBe('Brave explorer');
      expect(gw.getCurrentCharacter()).toMatchObject({
        id: '0',
        name: 'Alice',
        description: 'Heroine',
      });
    });

    it('falls back to TavernHelper.getCharData and window.characters / power_user', () => {
      const { win } = createMockHost(
        {
          characterId: undefined,
          characters: undefined,
          powerUserSettings: {},
        },
        {
          power_user: { persona_description: 'Win persona' },
          TavernHelper: {
            getCharData: () => ({
              avatar: 'eva.png',
              data: {
                name: 'Eva',
                description: 'Nested desc',
                personality: 'Calm',
                scenario: 'Station',
                first_mes: 'Welcome aboard.',
              },
            }),
          },
        },
      );
      const gw = new TauriTavernHostGateway({ getWindow: () => win });
      expect(gw.getPersonaDescription()).toBe('Win persona');
      expect(gw.getCurrentCharacter()).toMatchObject({
        id: 'eva.png',
        name: 'Eva',
        description: 'Nested desc',
        personality: 'Calm',
        scenario: 'Station',
        firstMessage: 'Welcome aboard.',
      });
    });

    it('reads extensionSettings and falls back through saveSettingsDebounced candidates', () => {
      const winSave = vi.fn();
      const { win, ctx } = createMockHost(
        { extensionSettings: { foo: 'bar' }, saveSettingsDebounced: undefined, saveSettings: undefined },
        { saveSettings: winSave },
      );
      const gw = new TauriTavernHostGateway({ getWindow: () => win });
      expect(gw.getExtensionSettings()).toBe(ctx['extensionSettings']);
      gw.saveSettingsDebounced();
      expect(winSave).toHaveBeenCalledTimes(1);
    });
  });

  describe('coalesced chat save windows & post-save listeners', () => {
    it('coalesces multiple saveChat calls across nested windows into ONE final host save', async () => {
      const { clock } = createFakeClock();
      const { win, ctx } = createMockHost();
      const saveChat = ctx['saveChat'] as ReturnType<typeof vi.fn>;
      const gw = new TauriTavernHostGateway({ getWindow: () => win, clock });

      const events: boolean[] = [];
      const logger = createSpyLogger();
      const gwWithLog = new TauriTavernHostGateway({ getWindow: () => win, clock, logger });
      gwWithLog.onPostChatSave(persisted => events.push(persisted));
      gwWithLog.onPostChatSave(() => {
        throw new Error('listener failure');
      });

      const endOuter = gwWithLog.beginCoalescedSaveWindow();
      const endInner = gwWithLog.beginCoalescedSaveWindow();

      expect(await gwWithLog.saveChat()).toBe(true);
      expect(await gwWithLog.saveChat()).toBe(true);
      expect(saveChat).not.toHaveBeenCalled();
      expect(events).toEqual([false, false]);

      // Closing inner window (even twice) must NOT flush outer window.
      await endInner();
      await endInner();
      expect(saveChat).not.toHaveBeenCalled();

      expect(await gwWithLog.saveChat()).toBe(true);
      expect(saveChat).not.toHaveBeenCalled();
      expect(events).toEqual([false, false, false]);

      // Closing outermost window performs exactly ONE host saveChat call.
      await endOuter();
      expect(saveChat).toHaveBeenCalledTimes(1);
      expect(events).toEqual([false, false, false, true]);
      expect(logger.warns.some(w => w.includes('listener threw'))).toBe(true);

      gw.dispose();
      gwWithLog.dispose();
    });

    it('bypasses coalescing window when options.immediate is true', async () => {
      const { clock } = createFakeClock();
      const { win, ctx } = createMockHost();
      const saveChat = ctx['saveChat'] as ReturnType<typeof vi.fn>;
      const gw = new TauriTavernHostGateway({ getWindow: () => win, clock });

      const events: boolean[] = [];
      gw.onPostChatSave(p => events.push(p));

      const end = gw.beginCoalescedSaveWindow();
      expect(await gw.saveChat()).toBe(true);
      expect(saveChat).not.toHaveBeenCalled();

      expect(await gw.saveChat({ immediate: true })).toBe(true);
      expect(saveChat).toHaveBeenCalledTimes(1);
      expect(events).toEqual([false, true]);

      // No further changes after immediate save -> closing window must not save redundantly.
      await end();
      expect(saveChat).toHaveBeenCalledTimes(1);
    });

    it('forces a real host save if defer max duration is exceeded inside a window', async () => {
      const { clock, advance } = createFakeClock(10_000);
      const { win, ctx } = createMockHost();
      const saveChat = ctx['saveChat'] as ReturnType<typeof vi.fn>;
      const gw = new TauriTavernHostGateway({ getWindow: () => win, clock });

      const end = gw.beginCoalescedSaveWindow();
      expect(await gw.saveChat()).toBe(true);
      expect(saveChat).not.toHaveBeenCalled();

      advance(CHAT_SAVE_COALESCE_DEFER_MAX_MS);
      expect(await gw.saveChat()).toBe(true);
      expect(saveChat).toHaveBeenCalledTimes(1);

      await end();
      expect(saveChat).toHaveBeenCalledTimes(1);
    });

    it('discards stale pending dirty save if chat switches before window close', async () => {
      const { clock } = createFakeClock();
      const logger = createSpyLogger();
      const { win, ctx } = createMockHost({ chatId: 'chat-A' });
      const saveChat = ctx['saveChat'] as ReturnType<typeof vi.fn>;
      const gw = new TauriTavernHostGateway({ getWindow: () => win, clock, logger });

      const end = gw.beginCoalescedSaveWindow();
      expect(await gw.saveChat()).toBe(true);
      expect(saveChat).not.toHaveBeenCalled();

      ctx['chatId'] = 'chat-B';
      await end();
      expect(saveChat).not.toHaveBeenCalled();
      expect(logger.warns.some(w => w.includes('Chat switched'))).toBe(true);
    });

    it('returns false when host saveChat is unavailable or throws', async () => {
      const { win: noSaveWin } = createMockHost({ saveChat: undefined });
      const gwNoSave = new TauriTavernHostGateway({ getWindow: () => noSaveWin });
      expect(await gwNoSave.saveChat()).toBe(false);

      const { win: throwWin } = createMockHost({
        saveChat: vi.fn().mockRejectedValue(new Error('disk full')),
      });
      const gwThrow = new TauriTavernHostGateway({ getWindow: () => throwWin });
      expect(await gwThrow.saveChat()).toBe(false);
    });

    it('serializes concurrent saveChat calls without overlapping host invocations', async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      const saveChat = vi.fn(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 10));
        inFlight -= 1;
      });
      const { win } = createMockHost({ saveChat });
      const gw = new TauriTavernHostGateway({ getWindow: () => win });

      const [r1, r2] = await Promise.all([gw.saveChat(), gw.saveChat()]);
      expect(r1).toBe(true);
      expect(r2).toBe(true);
      expect(maxInFlight).toBe(1);
    });
  });

  describe('chat actions, headers, events, and dispose cleanup', () => {
    it('supports setChatMessages (ctx & TavernHelper fallback), deleteLastMessage, stopGeneration, getRequestHeaders', async () => {
      const helperSetChatMessages = vi.fn().mockResolvedValue(undefined);
      const deleteLastMessage = vi.fn().mockResolvedValue(undefined);
      const stopGeneration = vi.fn();
      const { win } = createMockHost(
        {
          setChatMessages: undefined,
          deleteLastMessage,
          stopGeneration,
          getRequestHeaders: () => ({ 'X-CSRF-Token': 'abc', 'X-Ignored': 123 }),
        },
        {
          TavernHelper: { setChatMessages: helperSetChatMessages },
        },
      );
      const gw = new TauriTavernHostGateway({ getWindow: () => win });

      expect(await gw.setChatMessages([{ mes: 'updated' }], { refresh: 'affected' })).toBe(true);
      expect(helperSetChatMessages).toHaveBeenCalledWith([{ mes: 'updated' }], { refresh: 'affected' });

      expect(await gw.deleteLastMessage()).toBe(true);
      expect(deleteLastMessage).toHaveBeenCalledTimes(1);

      gw.stopGeneration();
      expect(stopGeneration).toHaveBeenCalledTimes(1);

      expect(gw.getRequestHeaders()).toEqual({ 'X-CSRF-Token': 'abc' });
    });

    it('registers, emits, unsubscribes host events and cleans up everything on dispose()', () => {
      const eventSource = createEventSource();
      const { win } = createMockHost({
        eventSource,
        eventTypes: { MESSAGE_UPDATED: 'message_updated' },
      });
      const gw = new TauriTavernHostGateway({ getWindow: () => win });

      const hostHandler = vi.fn();
      const postSaveHandler = vi.fn();
      const unsubHost = gw.onHostEvent('MESSAGE_UPDATED', hostHandler);
      gw.onPostChatSave(postSaveHandler);

      expect(eventSource.listenerCount('message_updated')).toBe(1);
      gw.emitHostEvent('MESSAGE_UPDATED', 42);
      expect(hostHandler).toHaveBeenCalledWith(42);

      // Register a second listener that will only be cleaned up by dispose()
      const secondHandler = vi.fn();
      gw.onHostEvent('chat_changed', secondHandler);
      expect(eventSource.listenerCount('chat_changed')).toBe(1);

      unsubHost();
      unsubHost(); // idempotent
      expect(eventSource.listenerCount('message_updated')).toBe(0);

      gw.dispose();
      expect(eventSource.listenerCount('chat_changed')).toBe(0);

      // Post-dispose subscriptions are no-ops
      const postDisposeUnsub = gw.onHostEvent('chat_changed', vi.fn());
      postDisposeUnsub();
      expect(eventSource.listenerCount('chat_changed')).toBe(0);
    });
  });

  describe('worldbook bridge', () => {
    it('normalizes names stripping NFKC fullwidth, zero-width, bidi, BOM, and variation selectors', () => {
      const tricky = ' \uFEFFＡ\u200BＢ\u202AC\uFE0F\uDB40\uDD00\t\tＤ ';
      expect(normalizeWorldbookName(tricky)).toBe('ABC D');
      expect(normalizeWorldbookName(null)).toBe('');
      expect(normalizeWorldbookName(undefined)).toBe('');
    });

    it('resolves raw host worldbook name without trimming or corrupting variation selectors', () => {
      const rawName = '  MyBook\uFE0F  ';
      expect(resolveWorldbookNameFromList('MyBook', [rawName, 'Other'])).toBe(rawName);
      // Ambiguous matches must return null
      expect(resolveWorldbookNameFromList('Dup', [' Dup', 'Dup '])).toBeNull();
      expect(resolveWorldbookNameFromList('Full', ['Ｆｕｌｌ', 'Full\u200B'])).toBeNull();
      // Exact byte match still wins
      expect(resolveWorldbookNameFromList(' Dup', [' Dup', 'Dup '])).toBe(' Dup');
    });

    it('works with TavernHelper flat lorebook API including variation-selector retry & non-string comment coercion', async () => {
      const realName = ' Lore\uFE0F ';
      const getLorebookEntries = vi.fn(async (name: string) => {
        if (name !== realName) throw new Error('Worldbook not found');
        return [
          {
            uid: 1,
            comment: 999,
            content: 'hello',
            keys: ['alpha'],
            filters: ['beta'],
            type: 'constant',
            enabled: true,
            order: 50,
            position: 'at_depth_as_system',
            depth: 2,
          },
        ];
      });
      const setLorebookEntries = vi.fn().mockResolvedValue(undefined);
      const createLorebookEntries = vi.fn().mockResolvedValue({ new_uids: [2] });
      const deleteLorebookEntries = vi.fn().mockResolvedValue(undefined);

      const { win } = createMockHost(
        {},
        {
          TavernHelper: {
            getLorebooks: async () => [realName],
            getCharWorldbookNames: async () => ({ primary: realName, additional: [' Extra ', 'Extra', ''] }),
            getLorebookEntries,
            setLorebookEntries,
            createLorebookEntries,
            deleteLorebookEntries,
          },
        },
      );
      const gw = new TauriTavernHostGateway({ getWindow: () => win });

      expect(gw.isWorldbookAvailable()).toBe(true);
      expect(await gw.listWorldbooks()).toEqual([realName]);
      expect(await gw.resolveRawWorldbookName('Lore')).toBe(realName);
      // Binding names keep their raw form (never trimmed); only empty/dupes drop.
      expect(await gw.getCharacterWorldbookBinding()).toEqual({
        primary: realName,
        additional: [' Extra ', 'Extra'],
      });

      const entries = await gw.getWorldbookEntries('Lore');
      expect(getLorebookEntries).toHaveBeenCalledWith('Lore');
      expect(getLorebookEntries).toHaveBeenCalledWith(realName);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        uid: 1,
        comment: '',
        content: 'hello',
        keys: ['alpha'],
        secondaryKeys: ['beta'],
        constant: true,
        enabled: true,
        order: 50,
        position: 'at_depth_as_system',
        depth: 2,
      });

      expect(await gw.setWorldbookEntries('Lore', entries)).toBe(true);
      expect(setLorebookEntries).toHaveBeenCalledWith(realName, expect.any(Array));

      expect(await gw.createWorldbookEntries('Lore', [{ comment: 'new', content: 'body' }])).toBe(true);
      expect(createLorebookEntries).toHaveBeenCalledWith(realName, expect.any(Array));

      // Mismatched new_uids returns false
      createLorebookEntries.mockResolvedValueOnce({ new_uids: [] });
      expect(await gw.createWorldbookEntries('Lore', [{ comment: 'fail' }])).toBe(false);

      expect(await gw.deleteWorldbookEntries('Lore', [1])).toBe(true);
      expect(deleteLorebookEntries).toHaveBeenCalledWith(realName, [1]);
    });

    it('supports newer TavernHelper nested Worldbook format', async () => {
      const { win } = createMockHost(
        {},
        {
          TavernHelper: {
            getWorldbookNames: async () => ['Nested'],
            getWorldbook: async () => [
              {
                uid: 7,
                name: 'Nested Entry',
                enabled: false,
                content: 'text',
                strategy: {
                  type: 'selective',
                  keys: [/foo/i],
                  keys_secondary: { keys: ['bar'] },
                },
                position: {
                  type: 'at_depth',
                  role: 'assistant',
                  depth: 3,
                  order: 20,
                },
                recursion: {
                  prevent_outgoing: true,
                  prevent_incoming: true,
                },
              },
            ],
          },
        },
      );
      const gw = new TauriTavernHostGateway({ getWindow: () => win });
      expect(gw.isWorldbookAvailable()).toBe(true);
      const entries = await gw.getWorldbookEntries('Nested');
      expect(entries[0]).toMatchObject({
        uid: 7,
        comment: 'Nested Entry',
        enabled: false,
        content: 'text',
        keys: ['/foo/i'],
        secondaryKeys: ['bar'],
        constant: false,
        selective: true,
        position: 'at_depth_as_assistant',
        role: 'assistant',
        depth: 3,
        order: 20,
        preventRecursion: true,
        excludeRecursion: true,
      });
    });

    it('falls back to native SillyTavern worldbook APIs when TavernHelper is absent', async () => {
      const store: Record<string, Record<string, unknown>> = {
        NativeBook: {
          entries: {
            '0': {
              uid: 0,
              comment: 'Seed',
              content: 'Origin',
              key: ['k1'],
              keysecondary: ['s1'],
              constant: false,
              selective: true,
              disable: false,
              order: 10,
              position: 4,
              role: 1,
              depth: 2,
            },
          },
        },
      };

      const { win } = createMockHost({
        characters: [
          {
            name: 'Alice',
            avatar: 'alice.png',
            data: { extensions: { world: 'NativeBook' } },
          },
        ],
        getWorldInfoNames: () => ['NativeBook'],
        loadWorldInfo: async (name: string) => store[name] ?? null,
        saveWorldInfo: async (name: string, data: Record<string, unknown>) => {
          store[name] = data;
        },
      });
      const gw = new TauriTavernHostGateway({ getWindow: () => win });

      expect(gw.isWorldbookAvailable()).toBe(true);
      expect(await gw.listWorldbooks()).toEqual(['NativeBook']);
      expect(await gw.getCharacterWorldbookBinding()).toEqual({
        primary: 'NativeBook',
        additional: [],
      });

      const entries = await gw.getWorldbookEntries('NativeBook');
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        uid: 0,
        comment: 'Seed',
        keys: ['k1'],
        secondaryKeys: ['s1'],
        enabled: true,
        position: 'at_depth_as_user',
        role: 'user',
        depth: 2,
      });

      expect(await gw.createWorldbookEntries('NativeBook', [{ comment: 'Added', content: 'New' }])).toBe(true);
      expect((await gw.getWorldbookEntries('NativeBook')).length).toBe(2);

      entries[0]!.content = 'Updated';
      expect(await gw.setWorldbookEntries('NativeBook', [entries[0]!])).toBe(true);
      expect((await gw.getWorldbookEntries('NativeBook')).find(e => e.uid === 0)?.content).toBe('Updated');

      expect(await gw.deleteWorldbookEntries('NativeBook', [1])).toBe(true);
      expect((await gw.getWorldbookEntries('NativeBook')).length).toBe(1);
    });

    it('degrades gracefully when neither TavernHelper nor native worldbook APIs exist', async () => {
      const { win } = createMockHost();
      const gw = new TauriTavernHostGateway({ getWindow: () => win });

      expect(gw.isWorldbookAvailable()).toBe(false);
      expect(await gw.listWorldbooks()).toEqual([]);
      expect(await gw.resolveRawWorldbookName('Any')).toBeNull();
      expect(await gw.getCharacterWorldbookBinding()).toEqual({ primary: null, additional: [] });
      expect(await gw.getWorldbookEntries('Any')).toEqual([]);
      expect(await gw.setWorldbookEntries('Any', [])).toBe(false);
      expect(await gw.createWorldbookEntries('Any', [])).toBe(false);
      expect(await gw.deleteWorldbookEntries('Any', [1])).toBe(false);
      expect(await gw.createWorldbook('NewBook')).toBe(false);
      expect(await gw.bindWorldbookToCharacter('NewBook')).toBe(false);
    });

    it('supports setExtensionPrompt, bare-TT world_names, legacy extra_books read, createWorldbook, and bindWorldbookToCharacter failure without a verified host module', async () => {
      const setExtensionPrompt = vi.fn();
      const saveWorldInfo = vi.fn(async () => {});
      const updateWorldInfoList = vi.fn(async () => {});
      const saveCharacter = vi.fn(async () => {});
      const character: Record<string, unknown> = {
        name: 'Alice',
        avatar: 'alice.png',
        data: {
          extensions: {
            world: 'PrimaryBook',
            extra_books: ['ExtraOne'],
          },
        },
      };
      const { win } = createMockHost({
        characters: [character],
        world_names: ['PrimaryBook', 'ExtraOne', 'ExtraTwo'],
        setExtensionPrompt,
        saveWorldInfo,
        updateWorldInfoList,
        saveCharacter,
      });
      const gw = new TauriTavernHostGateway({ getWindow: () => win });

      gw.setExtensionPrompt('udb_recall', '<recall>AM0001</recall>', 1, 4);
      expect(setExtensionPrompt).toHaveBeenCalledWith('udb_recall', '<recall>AM0001</recall>', 1, 4);

      expect(await gw.listWorldbooks()).toEqual(['PrimaryBook', 'ExtraOne', 'ExtraTwo']);
      expect(await gw.getCharacterWorldbookBinding()).toEqual({
        primary: 'PrimaryBook',
        additional: ['ExtraOne'],
      });

      expect(await gw.createWorldbook('CreatedBook', [{ comment: 'Seed', content: 'Body' }])).toBe(true);
      expect(saveWorldInfo).toHaveBeenCalledWith(
        'CreatedBook',
        expect.objectContaining({
          entries: expect.objectContaining({
            '0': expect.objectContaining({ comment: 'Seed', content: 'Body', uid: 0 }),
          }),
        }),
        true,
      );
      expect(updateWorldInfoList).toHaveBeenCalledTimes(1);

      // No TavernHelper and no verified host world-info module in this mock:
      // binding must fail honestly instead of faking success via extra_books.
      expect(await gw.bindWorldbookToCharacter('CreatedBook')).toBe(false);
      expect(saveCharacter).not.toHaveBeenCalled();
      expect(character['data']).toMatchObject({
        extensions: { extra_books: ['ExtraOne'] },
      });
    });
  });

  describe('extended optional host capabilities and async event passthrough', () => {
    it('supports getChatMetadata, getCharacterAvatar, getTokenCountAsync (with fallback), and emitMessageUpdated', async () => {
      const eventSource = createEventSource();
      const metadata = { TavernDB_ACU_ScopedConfig: { version: 1 } };
      const getTokenCountAsync = vi.fn().mockResolvedValue(42.2);
      const { win } = createMockHost({
        chatMetadata: metadata,
        getTokenCountAsync,
        eventSource,
        eventTypes: { MESSAGE_UPDATED: 'message_updated' },
      });
      const gw = new TauriTavernHostGateway({ getWindow: () => win });

      expect(gw.getChatMetadata()).toBe(metadata);
      expect(gw.getCharacterAvatar()).toBe('alice.png');
      expect(await gw.getTokenCountAsync('hello world')).toBe(43);
      expect(getTokenCountAsync).toHaveBeenCalledWith('hello world');

      gw.emitMessageUpdated(3);
      expect(eventSource.emit).toHaveBeenCalledWith('message_updated', 3);

      // Fallback estimate when host tokenizer is unavailable
      const fallbackGw = new TauriTavernHostGateway({
        getWindow: () => ({ SillyTavern: { getContext: () => ({}) } }),
      });
      expect(await fallbackGw.getTokenCountAsync('abcdef')).toBe(4);
      expect(await fallbackGw.getTokenCountAsync('')).toBe(0);
    });

    it('supports textarea read/write, triggerSend, and triggerRegenerate with fallback', () => {
      const dispatched: unknown[] = [];
      let textValue = 'initial';
      const sendClick = vi.fn();
      const regenTrigger = vi.fn();
      const textareaEl = {
        dispatchEvent: vi.fn((ev: unknown) => {
          dispatched.push(ev);
          return true;
        }),
      };
      const fakeJq = vi.fn((selector: string) => {
        if (selector === '#send_textarea') {
          return {
            length: 1,
            0: textareaEl,
            val: (next?: string) => {
              if (next !== undefined) textValue = next;
              return textValue;
            },
            trigger: vi.fn(),
          };
        }
        if (selector === '#send_but') {
          return { length: 1, click: sendClick };
        }
        if (selector === '#option_regenerate') {
          return { length: 1, trigger: regenTrigger };
        }
        return { length: 0 };
      });
      const { win } = createMockHost({}, { jQuery: fakeJq });
      const gw = new TauriTavernHostGateway({ getWindow: () => win });

      expect(gw.getSendTextareaValue()).toBe('initial');
      expect(gw.setSendTextareaValue('updated')).toBe(true);
      expect(textValue).toBe('updated');
      expect(dispatched).toHaveLength(1);
      expect(gw.triggerSend()).toBe(true);
      expect(sendClick).toHaveBeenCalledTimes(1);
      expect(gw.triggerRegenerate()).toBe(true);
      expect(regenTrigger).toHaveBeenCalledWith('click');

      // Fallback to context.generate('regenerate') when #option_regenerate missing
      const generate = vi.fn();
      const { win: fallbackWin } = createMockHost({ generate });
      const fallbackGw = new TauriTavernHostGateway({ getWindow: () => fallbackWin });
      expect(fallbackGw.triggerRegenerate()).toBe(true);
      expect(generate).toHaveBeenCalledWith('regenerate');
    });

    it('passes async listener function directly so eventSource receives its returned Promise', async () => {
      let registeredFn: ((...args: unknown[]) => unknown) | null = null;
      const eventSource = {
        on: vi.fn((_event: string, fn: (...args: unknown[]) => unknown) => {
          registeredFn = fn;
        }),
        removeListener: vi.fn(),
        emit: vi.fn(),
      };
      const { win } = createMockHost({ eventSource });
      const gw = new TauriTavernHostGateway({ getWindow: () => win });
      const asyncListener = vi.fn(async (payload: unknown) => `ok:${String(payload)}`);

      gw.onHostEvent('TEST_EVENT', asyncListener);
      expect(registeredFn).toBe(asyncListener);
      const result = registeredFn!('42');
      expect(result).toBeInstanceOf(Promise);
      expect(await result).toBe('ok:42');
      gw.dispose();
    });
  });
});
