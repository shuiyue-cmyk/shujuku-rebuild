import { describe, expect, expectTypeOf, it } from 'vitest';
import type {
  ChatMessage,
  HostBridgeAdapter,
  HostCapabilityBackend,
  HostContext,
  HostEnvironment,
  HostEventMap,
  HostEventHandler,
  HostEventSource,
  HostEventType,
  HostGroup,
  HostListenerPlacement,
  NativeWorldbookEntry,
  TavernHelperCompat,
  TavernHelperCompatResolution,
  WorldbookEntry,
  WorldbookMetadata,
} from '../../../src/core/types/host';

const legacyMessageFixture: ChatMessage = {
  name: '主角',
  is_user: false,
  is_system: false,
  mes: '正文',
  swipes: ['正文'],
  swipe_id: 0,
  role: 'assistant',
  extra: { type: 'narrator' },
  variables: { hp: 10 },
  message_id: 'msg-0',
  TavernDB_ACU_IsolatedData: {
    '': {
      independentData: {},
      modifiedKeys: ['sheet_alpha'],
      updateGroupKeys: [],
    },
  },
  TavernDB_ACU_IndependentData: {},
  TavernDB_ACU_Data: { mate: { type: 'chatSheets', version: 1 } },
  TavernDB_ACU_SummaryData: {},
  TavernDB_ACU_Identity: '',
  TavernDB_ACU_LocalMessageAnchor: { index: 0 },
  TavernDB_ACU_ModifiedKeys: ['sheet_alpha'],
  TavernDB_ACU_UpdateGroupKeys: [],
  _acu_local_template_base_state_seeded: 'seeded',
  TavernDB_ACU_ScopedConfig: { version: 1 },
  TavernDB_ACU_InternalSheetGuide: { version: 2, seedRows: [] },
  TavernDB_ACU_TableHeaderGuide: { version: 1 },
  _qrf_continuation_agent: { snapshot: true },
  _qrf_from_planning: false,
  _qrf_plot_round_id: 'round-1',
  _qrf_plot_tasks: { plotTask1: 'done' },
  hostExtensionField: 'preserved',
};

const worldbookEntryFixture: WorldbookEntry = {
  uid: 1,
  display_index: 0,
  comment: '主角信息',
  enabled: true,
  type: 'selective',
  position: 'at_depth_as_system',
  depth: 2,
  order: 100,
  probability: 100,
  keys: ['主角'],
  logic: 'and_any',
  filters: [],
  scan_depth: 'same_as_global',
  case_sensitive: 'same_as_global',
  match_whole_words: 'same_as_global',
  use_group_scoring: 'same_as_global',
  automation_id: null,
  exclude_recursion: false,
  prevent_recursion: true,
  delay_until_recursion: false,
  content: '主角设定正文',
  group: '',
  group_prioritized: false,
  group_weight: 100,
  sticky: null,
  cooldown: null,
  delay: null,
};

const nativeEntryFixture: NativeWorldbookEntry = {
  uid: 7,
  key: ['主角'],
  keysecondary: [],
  comment: '主角信息',
  content: '主角设定正文',
  constant: false,
  selective: true,
  selectiveLogic: 0,
  order: 100,
  position: 4,
  disable: false,
  excludeRecursion: false,
  preventRecursion: true,
  delayUntilRecursion: false,
  probability: 100,
  useProbability: true,
  depth: 2,
  role: 0,
  group: '',
  groupOverride: false,
  groupWeight: 100,
  scanDepth: null,
  caseSensitive: null,
  matchWholeWords: null,
  useGroupScoring: null,
  automationId: '',
  sticky: null,
  cooldown: null,
  delay: null,
  displayIndex: 0,
};

const worldbookMetadataFixture: WorldbookMetadata = {
  name: '世界书A',
  origin: 'character',
  primary: true,
  additional: false,
  entryCount: 1,
  updatedAt: 1_700_000_000_000,
};

const chatChangedEvents: string[] = [];
const fakeEventSource: HostEventSource = {
  on: (_event, _listener) => 'registered',
  emit: (event, ...args) => {
    chatChangedEvents.push(`${event}:${String(args[0] ?? '')}`);
    return true;
  },
};

const fakeContext: HostContext = {
  chat: [legacyMessageFixture],
  characters: [{ name: '主角', avatar: 'main.png', description: '设定' }],
  groups: [{ id: 'group-1', chats: ['chat-a'] }] satisfies HostGroup[],
  characterId: 0,
  groupId: null,
  chatId: 'chat-a',
  getCurrentChatId: () => 'chat-a',
  chatMetadata: {},
  updateChatMetadata: () => {},
  extensionSettings: {},
  saveSettingsDebounced: () => true,
  saveChat: async () => {},
  setChatMessages: async () => {},
  eventSource: fakeEventSource,
  eventTypes: {
    CHAT_CHANGED: 'chat_changed',
    GENERATION_ENDED: 'generation_ended',
  },
  name1: '用户',
  name2: '主角',
  powerUserSettings: { persona_description: '人设' },
  getRequestHeaders: () => ({ 'X-CSRF-TOKEN': 'token' }),
  getWorldInfoNames: () => ['世界书A'],
  mainApi: 'openai',
};

const helperCompatFixture: TavernHelperCompat = {
  getLorebookEntries: async () => [worldbookEntryFixture],
  setLorebookEntries: async () => {},
  createLorebookEntries: async () => ({ entries: [worldbookEntryFixture], new_uids: [1] }),
  deleteLorebookEntries: async () => ({ entries: [], delete_occurred: true }),
  getLorebooks: async () => ['世界书A'],
  getCharWorldbookNames: async () => ({ primary: '世界书A', additional: ['世界书B'] }),
  getCurrentCharPrimaryLorebook: async () => '世界书A',
  getCharLorebooks: async () => ({ primary: '世界书A', additional: [] }),
  replaceWorldbookContentsIfUnchanged: async () => {},
  getChatMessages: async () => [legacyMessageFixture],
  setChatMessages: async () => {},
  getLastMessageId: () => 0,
  triggerSlash: async () => '',
  getCharData: () => ({ name: '主角', avatar: 'main.png' }),
  generateRaw: async () => 'raw',
};

const compatResolution: TavernHelperCompatResolution = {
  api: helperCompatFixture,
  capabilities: {
    getLorebookEntries: 'native',
    setLorebookEntries: 'native',
    generateRaw: 'missing',
  } satisfies Record<string, HostCapabilityBackend>,
};

const adapterFixture: HostBridgeAdapter = {
  environment: 'tauri-tavern',
  isContextReady: () => fakeContext.eventTypes?.CHAT_CHANGED === 'chat_changed',
  waitForReady: async () => true,
  getContext: () => fakeContext,
  getHostWindow: () => undefined,
  getTavernHelper: () => undefined,
  on: <K extends HostEventType>(
    event: K,
    listener: HostEventHandler<K>,
    _placement?: HostListenerPlacement,
  ) => {
    fakeEventSource.on(event, listener as unknown as (...args: never[]) => unknown);
    return () => {};
  },
  emit: (event, ...args) => {
    fakeEventSource.emit?.(event, ...args);
  },
  getCurrentChatId: () => fakeContext.getCurrentChatId?.() ?? '',
  resolveTavernHelperCompat: () => compatResolution,
};

describe('core/types/host — environment and message contracts', () => {
  it('types host environments exactly', () => {
    const environments: HostEnvironment[] = ['tauri-tavern', 'silly-tavern', 'unknown'];
    expect(environments).toHaveLength(3);
    expectTypeOf<HostEnvironment>().toEqualTypeOf<'tauri-tavern' | 'silly-tavern' | 'unknown'>();
  });

  it('keeps all legacy TavernDB_ACU message fields and host extras', () => {
    const messageKeys = Object.keys(legacyMessageFixture);
    expect(messageKeys).toEqual(expect.arrayContaining([
      'TavernDB_ACU_IsolatedData',
      'TavernDB_ACU_IndependentData',
      'TavernDB_ACU_Data',
      'TavernDB_ACU_SummaryData',
      'TavernDB_ACU_Identity',
      'TavernDB_ACU_LocalMessageAnchor',
      'TavernDB_ACU_ModifiedKeys',
      'TavernDB_ACU_UpdateGroupKeys',
      '_acu_local_template_base_state_seeded',
      'TavernDB_ACU_ScopedConfig',
      'TavernDB_ACU_InternalSheetGuide',
      'TavernDB_ACU_TableHeaderGuide',
      '_qrf_continuation_agent',
    ]));
    expect(legacyMessageFixture.hostExtensionField).toBe('preserved');
    expect(legacyMessageFixture.role).toBe('assistant');
    expectTypeOf<ChatMessage['TavernDB_ACU_IsolatedData']>().toEqualTypeOf<
      import('../../../src/core/types/storage').IsolationContainer | string | undefined
    >();
  });

  it('tools worldbook entries in canonical flat form and metadata', () => {
    expect(worldbookEntryFixture.position).toBe('at_depth_as_system');
    expectTypeOf<WorldbookEntry['keys']>().toEqualTypeOf<string[]>();
    expectTypeOf<WorldbookEntry['logic']>().toEqualTypeOf<'and_any' | 'and_all' | 'not_all' | 'not_any' | undefined>();
    expect(worldbookMetadataFixture.origin).toBe('character');
    expect(nativeEntryFixture.selectiveLogic).toBe(0);
  });
});

describe('core/types/host — events and bridge adapter', () => {
  it('maps host event names to listener argument tuples', () => {
    expectTypeOf<HostEventMap['CHAT_CHANGED']>().toEqualTypeOf<[string]>();
    expectTypeOf<HostEventMap['GENERATION_STARTED']>().toEqualTypeOf<[string, Record<string, unknown>, boolean | undefined]>();
    expectTypeOf<HostEventMap['MAIN_API_CHANGED']>().toEqualTypeOf<[{ apiId: string }]>();
    expectTypeOf<HostEventMap['APP_READY']>().toEqualTypeOf<[]>();
    expectTypeOf<'CHAT_CHANGED'>().toExtend<HostEventType>();
    expectTypeOf<'GENERATE_AFTER_DATA'>().toExtend<HostEventType>();
    expectTypeOf<'CHAT_DELETED'>().toExtend<HostEventType>();
    expectTypeOf<'WORLDINFO_ENTRIES_LOADED'>().toExtend<HostEventType>();

    const record: string[] = [];
    const handler: HostEventHandler<'CHAT_CHANGED'> = (chatFileName) => {
      record.push(chatFileName);
    };
    expect(handler.length).toBe(1);
  });

  it('drives a bridge adapter mock through readiness, events, context, and compat', async () => {
    expect(adapterFixture.environment).toBe('tauri-tavern');
    expect(adapterFixture.isContextReady()).toBe(true);
    expect(await adapterFixture.waitForReady(15000)).toBe(true);
    expect(adapterFixture.getHostWindow()).toBeUndefined();
    expect(adapterFixture.getTavernHelper()).toBeUndefined();
    expect(adapterFixture.getCurrentChatId()).toBe('chat-a');

    const context = adapterFixture.getContext();
    expect(context?.chat).toHaveLength(1);
    expect(context?.eventTypes?.CHAT_CHANGED).toBe('chat_changed');
    expect(context?.getRequestHeaders?.()['X-CSRF-TOKEN']).toBe('token');

    let unsubscribed = false;
    const unsubscribe = adapterFixture.on('CHAT_CHANGED', fileName => {
      chatChangedEvents.push(`listener:${fileName}`);
    }, 'last');
    expect(typeof unsubscribe).toBe('function');
    adapterFixture.emit('chat_changed', 'chat-b');
    unsubscribe?.();
    unsubscribed = true;
    expect(unsubscribed).toBe(true);
    expect(chatChangedEvents).toEqual(['chat_changed:chat-b']);

    const resolved = adapterFixture.resolveTavernHelperCompat();
    expect(resolved.capabilities.getLorebookEntries).toBe('native');
    expect(resolved.capabilities.generateRaw).toBe('missing');
    expect(await resolved.api.getLorebooks?.()).toEqual(['世界书A']);
    expect(await resolved.api.getCharWorldbookNames?.('current')).toEqual({ primary: '世界书A', additional: ['世界书B'] });
    expect((await resolved.api.getChatMessages?.(-1))?.[0].message_id).toBe('msg-0');
    expect(await resolved.api.triggerSlash?.('/echo hi')).toBe('');
  });
});
