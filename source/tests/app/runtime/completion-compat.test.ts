import { afterEach, describe, expect, it, vi } from 'vitest';
import { NOOP_LOGGER, type HostEventListener, type IHostGateway } from '@core/contracts';
import { resolvePhysicalTableNames } from '@core/sheet-identity';
import type { TableCatalog } from '@core/table-model';
import type { ISettingsDomain, ITableDomain } from '@domain/contracts';
import { SqliteEngine } from '@infra/sqlite/sqlite-engine';
import {
  COMPLETION_COMPAT_EVENT_NAMES,
  COMPLETION_INTERCEPTOR_NAME,
  CompletionCompatController,
  createUdbAppRuntime,
} from '@app/runtime';

interface MockEventBus {
  listeners: Map<string, Set<HostEventListener>>;
  emit: (eventName: string, ...args: unknown[]) => void;
  host: IHostGateway;
}

function createMockEventBus(): MockEventBus {
  const listeners = new Map<string, Set<HostEventListener>>();

  const host = {
    isHostReady: () => true,
    getChat: () => [],
    getChatLength: () => 0,
    getChatId: () => 'chat-compat-test',
    getCharacterId: () => 'char-1',
    getUserName: () => 'User',
    getPersonaDescription: () => '',
    getCurrentCharacter: () => null,
    getExtensionSettings: () => null,
    saveSettingsDebounced: () => {},
    saveChat: async () => true,
    beginCoalescedSaveWindow: () => async () => {},
    onPostChatSave: () => () => {},
    setChatMessages: async () => true,
    deleteLastMessage: async () => true,
    stopGeneration: () => {},
    getRequestHeaders: () => ({}),
    onHostEvent(eventName: string, listener: HostEventListener) {
      let set = listeners.get(eventName);
      if (!set) {
        set = new Set();
        listeners.set(eventName, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
      };
    },
    emitHostEvent(eventName: string, ...args: unknown[]) {
      const set = listeners.get(eventName);
      if (!set) return;
      for (const listener of [...set]) {
        listener(...args);
      }
    },
    isWorldbookAvailable: () => false,
    listWorldbooks: async () => [],
    resolveRawWorldbookName: async () => null,
    getCharacterWorldbookBinding: async () => ({ primary: null, additional: [] }),
    getWorldbookEntries: async () => [],
    setWorldbookEntries: async () => false,
    createWorldbookEntries: async () => false,
    deleteWorldbookEntries: async () => false,
    dispose: () => {},
  } satisfies IHostGateway;

  return {
    listeners,
    emit: (eventName: string, ...args: unknown[]) => host.emitHostEvent(eventName, ...args),
    host,
  };
}

function createMockTableDomain(options: {
  sqlReady?: boolean;
  catalog?: TableCatalog | null;
} = {}): ITableDomain {
  const sqlReady = options.sqlReady ?? false;
  const catalog = options.catalog ?? null;

  return {
    getSessionState: () => ({
      chatId: 'chat-compat-test',
      isolationKey: '',
      epoch: 1,
      ready: sqlReady,
      origin: 'udb_v3',
      catalog,
      lastFrameMessageIndex: 0,
      warnings: [],
    }),
    isSqlReadReady: () => sqlReady,
    loadChatSession: async () => ({
      chatId: 'chat-compat-test',
      isolationKey: '',
      epoch: 1,
      ready: sqlReady,
      origin: 'udb_v3',
      catalog,
      lastFrameMessageIndex: 0,
      warnings: [],
    }),
    getCatalog: () => catalog,
    queryReadOnly: () => ({ columns: [], values: [] }),
    executeRawSql: async () => ({
      ok: true,
      statementsExecuted: 0,
      totalChanges: 0,
      changedSheetKeys: [],
      lockedViolationsBlocked: 0,
    }),
    insertRow: async () => ({ written: true, kind: 'delta', seq: 1, messageIndex: 0, serializedBytes: 0 }),
    updateRow: async () => ({ written: true, kind: 'delta', seq: 1, messageIndex: 0, serializedBytes: 0 }),
    deleteRow: async () => ({ written: true, kind: 'delta', seq: 1, messageIndex: 0, serializedBytes: 0 }),
    upsertSheet: async () => ({ written: true, kind: 'delta', seq: 1, messageIndex: 0, serializedBytes: 0 }),
    dropSheet: async () => ({ written: true, kind: 'delta', seq: 1, messageIndex: 0, serializedBytes: 0 }),
    applyAiFillResponse: async () => ({
      ok: true,
      statementsExecuted: 0,
      totalChanges: 0,
      changedSheetKeys: [],
      lockedViolationsBlocked: 0,
    }),
    onTableUpdated: () => () => {},
    onFillStart: () => () => {},
    dispose: () => {},
  };
}

function createMinimalSettingsDomain(): ISettingsDomain {
  return {
    load: async () => {
      throw new Error('unused');
    },
    getSnapshot: () => {
      throw new Error('unused');
    },
    getActiveProfile: () => ({
      version: 1,
      apiPresets: [],
      activeApiPresetId: '',
      featurePresetIds: {},
      autoFill: {
        enabled: false,
        updateFrequency: 1,
        floorThreshold: 0,
        tokenThreshold: 0,
        minResponseLength: 0,
        skipFloors: 0,
        batchSize: 1,
      },
      activeTemplatePresetName: '',
      tableUpdateLocks: {},
      specialIndexLocks: {},
      sections: {
        promptTemplateSettings: { enabled: true },
      },
    }),
    getActiveIsolationCode: () => '',
    withWrite: async () => {
      throw new Error('unused');
    },
    resolveApiPreset: () => null,
    listApiPresets: () => [],
    upsertApiPreset: async () => {
      throw new Error('unused');
    },
    deleteApiPreset: async () => {
      throw new Error('unused');
    },
    switchIsolationCode: async () => {
      throw new Error('unused');
    },
    listTemplatePresets: () => [],
    upsertTemplatePreset: async () => {
      throw new Error('unused');
    },
    deleteTemplatePreset: async () => {
      throw new Error('unused');
    },
    getActiveTemplateJson: () => '',
    subscribe: () => () => {},
    dispose: () => {},
  };
}

describe('CompletionCompatController', () => {
  const globalRecord = globalThis as Record<string, unknown>;

  afterEach(() => {
    delete globalRecord[COMPLETION_INTERCEPTOR_NAME];
  });

  it('passes exact smoke-hosted.mjs openai -> textgenerationwebui -> openai switch sequence', async () => {
    const bus = createMockEventBus();
    const ctx = {
      mainApi: 'openai',
      eventTypes: {
        MAIN_API_CHANGED: 'apiChanged',
        GENERATION_AFTER_COMMANDS: 'gac',
        CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
        GENERATE_AFTER_DATA: 'gad',
      },
    };
    const fakeWindow: Record<string, unknown> = {
      SillyTavern: {
        getContext: () => ctx,
      },
    };

    const controller = new CompletionCompatController({
      getWindow: () => fakeWindow,
      host: bus.host,
      table: createMockTableDomain(),
      settings: createMinimalSettingsDomain(),
      logger: NOOP_LOGGER,
    });

    controller.start();
    expect(typeof fakeWindow[COMPLETION_INTERCEPTOR_NAME]).toBe('function');
    expect(typeof globalRecord[COMPLETION_INTERCEPTOR_NAME]).toBe('function');

    const interceptor = globalRecord[COMPLETION_INTERCEPTOR_NAME] as (
      chat: unknown[],
      contextSize: number,
      abort: (immediately: boolean) => void,
      type?: string,
    ) => Promise<void>;

    const template = '<random min="7" max="7" />';
    const observed: string[] = [];

    for (const mode of ['openai', 'textgenerationwebui', 'openai'] as const) {
      ctx.mainApi = mode;
      bus.emit('apiChanged', { apiId: mode });
      bus.emit('gac', 'normal', {}, false);
      await interceptor([], 4000, () => {
        throw new Error('unexpected generation abort');
      }, 'normal');

      if (mode === 'openai') {
        bus.emit('gad', { prompt: [{ role: 'system', content: template }] }, false);
        const request = { messages: [{ role: 'system', content: template }] };
        bus.emit('ccsr', request);
        observed.push(request.messages[0]!.content);
      } else {
        const request = { type: 'normal', prompt: `### User\n${template}\n### Assistant\n` };
        bus.emit('gad', request, false);
        observed.push(request.prompt);
      }
    }

    expect(observed).toEqual(['7', '### User\n7\n### Assistant\n', '7']);

    controller.dispose();
    expect(fakeWindow[COMPLETION_INTERCEPTOR_NAME]).toBeUndefined();
    expect(globalRecord[COMPLETION_INTERCEPTOR_NAME]).toBeUndefined();
    expect(bus.listeners.get('apiChanged')?.size ?? 0).toBe(0);
    expect(bus.listeners.get('gac')?.size ?? 0).toBe(0);
    expect(bus.listeners.get('ccsr')?.size ?? 0).toBe(0);
    expect(bus.listeners.get('gad')?.size ?? 0).toBe(0);
  });

  it('does not double-evaluate <random> in OpenAI mode when gad runs before ccsr', () => {
    const bus = createMockEventBus();
    const rng = vi.fn<() => number>().mockReturnValueOnce(0.1).mockReturnValueOnce(0.9);
    const fakeWindow: Record<string, unknown> = {
      SillyTavern: {
        getContext: () => ({
          mainApi: 'openai',
          eventTypes: {
            MAIN_API_CHANGED: 'apiChanged',
            GENERATION_AFTER_COMMANDS: 'gac',
            CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
            GENERATE_AFTER_DATA: 'gad',
          },
        }),
      },
    };

    const controller = new CompletionCompatController({
      getWindow: () => fakeWindow,
      host: bus.host,
      table: createMockTableDomain(),
      settings: createMinimalSettingsDomain(),
      rng,
    });
    controller.start();

    bus.emit('gac');
    const gadReq = { prompt: [{ role: 'user', content: '<random min="1" max="10" />' }] };
    bus.emit('gad', gadReq);
    // gad must leave array prompts untouched in OpenAI mode
    expect(gadReq.prompt[0]!.content).toBe('<random min="1" max="10" />');
    expect(rng).toHaveBeenCalledTimes(0);

    const ccsrReq = { messages: [{ role: 'user', content: '<random min="1" max="10" />' }] };
    bus.emit('ccsr', ccsrReq);
    expect(ccsrReq.messages[0]!.content).toBe('2');
    expect(rng).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  it('evaluates SQL template variables and [if] blocks with a real SqliteEngine', async () => {
    const engine = new SqliteEngine({ logger: NOOP_LOGGER });
    await engine.init();
    await engine.open();

    const catalog: TableCatalog = {
      mate: {
        type: 'chatSheets',
        version: 1,
        updateConfigUiSentinel: -1,
        globalInjectionConfig: {
          readableEntryPlacement: { position: 'before_character_definition', depth: 2, order: 99981 },
          wrapperPlacement: { position: 'before_character_definition', depth: 2, order: 99980 },
        },
      },
      sheet_heroes: {
        uid: 'sheet_heroes',
        name: '角色表',
        content: [
          ['row_id', '姓名', '生命'],
          ['1', 'Alice', 95],
        ],
        sourceData: {
          note: '',
          initNode: '',
          deleteNode: '',
          updateNode: '',
          insertNode: '',
          ddl: 'CREATE TABLE heroes ( -- 角色表\n  row_id INTEGER PRIMARY KEY,\n  name TEXT, -- 姓名\n  hp INTEGER -- 生命\n)',
        },
        updateConfig: {
          uiSentinel: -1,
          contextDepth: -1,
          updateFrequency: -1,
          batchSize: -1,
          skipFloors: -1,
        },
        exportConfig: {
          enabled: false,
          splitByRow: false,
          entryName: '',
          entryType: '',
          keywords: '',
          preventRecursion: false,
          injectionTemplate: '',
          extraIndexEnabled: false,
          extraIndexEntryName: '',
          extraIndexColumns: [],
          extraIndexColumnModes: {},
          extraIndexInjectionTemplate: '',
          entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
          extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
          fixedEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
          fixedIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
        },
        orderNo: 0,
      },
    };

    const physicalTable = resolvePhysicalTableNames(catalog).get('sheet_heroes')!;
    engine.run(`CREATE TABLE "${physicalTable}" (row_id INTEGER PRIMARY KEY, name TEXT, hp INTEGER)`);
    engine.run(`INSERT INTO "${physicalTable}" (row_id, name, hp) VALUES (?, ?, ?)`, [1, 'Alice', 95]);

    const bus = createMockEventBus();
    const fakeWindow: Record<string, unknown> = {};
    const controller = new CompletionCompatController({
      getWindow: () => fakeWindow,
      host: bus.host,
      table: createMockTableDomain({ sqlReady: true, catalog }),
      settings: createMinimalSettingsDomain(),
      sqliteEngine: engine,
      logger: NOOP_LOGGER,
    });
    controller.start();

    bus.emit(COMPLETION_COMPAT_EVENT_NAMES.GENERATION_AFTER_COMMANDS);
    const req = {
      messages: [
        {
          role: 'system',
          content: 'Name={[sql SELECT 姓名 FROM 角色表 WHERE row_id = 1]}; HP={[sql SELECT 生命 FROM 角色表 WHERE row_id = 1 as hp]}; [if cond:$v:hp > 50]healthy[else]low[/if]',
        },
      ],
    };
    bus.emit(COMPLETION_COMPAT_EVENT_NAMES.CHAT_COMPLETION_SETTINGS_READY, req);

    expect(req.messages[0]!.content).toBe('Name=Alice; HP=; healthy');

    controller.dispose();
    engine.close();
  });

  it('restores pre-existing unbirthDBPrepareCompletion descriptor cleanly on dispose()', () => {
    const bus = createMockEventBus();
    const priorWindowFn = (): string => 'prior-window';
    const priorGlobalFn = (): string => 'prior-global';

    const fakeWindow: Record<string, unknown> = {};
    Object.defineProperty(fakeWindow, COMPLETION_INTERCEPTOR_NAME, {
      value: priorWindowFn,
      writable: false,
      enumerable: false,
      configurable: true,
    });
    Object.defineProperty(globalRecord, COMPLETION_INTERCEPTOR_NAME, {
      value: priorGlobalFn,
      writable: true,
      enumerable: false,
      configurable: true,
    });

    const controller = new CompletionCompatController({
      getWindow: () => fakeWindow,
      host: bus.host,
      table: createMockTableDomain(),
      settings: createMinimalSettingsDomain(),
    });
    controller.start();

    expect(fakeWindow[COMPLETION_INTERCEPTOR_NAME]).not.toBe(priorWindowFn);
    expect(globalRecord[COMPLETION_INTERCEPTOR_NAME]).not.toBe(priorGlobalFn);

    controller.dispose();

    const winDesc = Object.getOwnPropertyDescriptor(fakeWindow, COMPLETION_INTERCEPTOR_NAME);
    expect(winDesc?.value).toBe(priorWindowFn);
    expect(winDesc?.writable).toBe(false);
    expect(winDesc?.enumerable).toBe(false);

    const globalDesc = Object.getOwnPropertyDescriptor(globalRecord, COMPLETION_INTERCEPTOR_NAME);
    expect(globalDesc?.value).toBe(priorGlobalFn);
    expect(globalDesc?.writable).toBe(true);
    expect(globalDesc?.enumerable).toBe(false);
  });

  it('is started and disposed cleanly by createUdbAppRuntime', async () => {
    const fakeWindow: Record<string, unknown> = {
      SillyTavern: {
        getContext: () => ({
          chat: [],
          chatId: 'runtime-chat',
          extensionSettings: {},
          eventSource: { on: () => {}, removeListener: () => {}, emit: () => {} },
          eventTypes: {
            MAIN_API_CHANGED: 'apiChanged',
            GENERATION_AFTER_COMMANDS: 'gac',
            CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
            GENERATE_AFTER_DATA: 'gad',
          },
          saveSettingsDebounced: () => {},
        }),
      },
    };

    const runtime = createUdbAppRuntime({
      getWindow: () => fakeWindow,
      mountGlobalApi: false,
      logger: NOOP_LOGGER,
    });

    await runtime.start();
    expect(typeof fakeWindow[COMPLETION_INTERCEPTOR_NAME]).toBe('function');

    await runtime.dispose();
    expect(fakeWindow[COMPLETION_INTERCEPTOR_NAME]).toBeUndefined();
  });

  it('injects pending turn prompt injection in openai & textgen modes and filters blocked worldbook keys in openai mode', () => {
    const bus = createMockEventBus();
    const ctx = {
      mainApi: 'openai',
      eventTypes: {
        MAIN_API_CHANGED: 'apiChanged',
        GENERATION_AFTER_COMMANDS: 'gac',
        CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
        GENERATE_AFTER_DATA: 'gad',
        WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded',
      },
    };
    const fakeWindow: Record<string, unknown> = {
      SillyTavern: { getContext: () => ctx },
    };

    const controller = new CompletionCompatController({
      getWindow: () => fakeWindow,
      host: bus.host,
      table: createMockTableDomain(),
      settings: createMinimalSettingsDomain(),
      logger: NOOP_LOGGER,
    });
    controller.start();

    controller.setTurnPromptInjection('<recall>AM0001</recall>');
    controller.setTurnBlockedWorldbookKeys(new Set(['BookA\u00002']));

    // GENERATION_AFTER_COMMANDS must NOT wipe explicit per-turn injections set at priority 'first'
    bus.emit('gac');

    const worldPayload = {
      characterLore: [
        { world: 'BookA', uid: 1, content: 'keep' },
        { world: 'BookA', uid: 2, content: 'block' },
      ],
    };
    bus.emit('worldinfo_entries_loaded', worldPayload);
    expect(worldPayload.characterLore.map(e => e.uid)).toEqual([1]);

    const ccsrPayload = {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hello' },
      ],
    };
    bus.emit('ccsr', ccsrPayload);
    expect(ccsrPayload.messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'system', content: '<recall>AM0001</recall>' },
      { role: 'user', content: 'hello' },
    ]);
    expect(controller.getPendingTurnPromptInjection()).toBeNull();

    // Textgen prompt injection (new turn after API mode switch)
    ctx.mainApi = 'textgenerationwebui';
    bus.emit('apiChanged', 'textgenerationwebui');
    controller.setTurnPromptInjection('<plot>Next scene</plot>');
    bus.emit('gac');
    const gadPayload = { prompt: 'Base prompt' };
    bus.emit('gad', gadPayload);
    expect(gadPayload.prompt).toBe('Base prompt\n\n<plot>Next scene</plot>');

    controller.setTurnPromptInjection('stale');
    controller.clearTurnInjections();
    expect(controller.getPendingTurnPromptInjection()).toBeNull();
    expect(controller.getPendingBlockedWorldbookKeys()).toBeNull();

    controller.dispose();
  });

  it('skips template expansion when promptTemplateSettings.enabled is false and supports multimodal message arrays', () => {
    const bus = createMockEventBus();
    let templateEnabled = false;
    const settings = createMinimalSettingsDomain();
    const origGetActiveProfile = settings.getActiveProfile;
    settings.getActiveProfile = () => ({
      ...origGetActiveProfile(),
      sections: { promptTemplateSettings: { enabled: templateEnabled } },
    });

    const controller = new CompletionCompatController({
      getWindow: () => ({
        SillyTavern: {
          getContext: () => ({
            mainApi: 'openai',
            eventTypes: {
              MAIN_API_CHANGED: 'apiChanged',
              GENERATION_AFTER_COMMANDS: 'gac',
              CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
              GENERATE_AFTER_DATA: 'gad',
            },
          }),
        },
      }),
      host: bus.host,
      table: createMockTableDomain(),
      settings,
      logger: NOOP_LOGGER,
    });
    controller.start();

    bus.emit('gac');
    controller.setTurnPromptInjection('RecallText');
    const disabledReq = {
      messages: [
        { role: 'user', content: '<random min="5" max="5" />' },
      ],
    };
    bus.emit('ccsr', disabledReq);
    // P0-21 master parity: promptTemplateSettings.enabled is always normalized
    // to true on load/runtime so upgraded users with stale `false` still get
    // template expansion alongside turn injection.
    expect(disabledReq.messages[1]?.content).toBe('5');
    expect(disabledReq.messages[0]?.content).toBe('RecallText');

    // Enable template and verify multimodal text part expansion
    templateEnabled = true;
    bus.emit('gac');
    const multimodalReq = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Roll=<random min="9" max="9" />' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
          ],
        },
      ],
    };
    bus.emit('ccsr', multimodalReq);
    expect((multimodalReq.messages[0]?.content as Array<{ text?: string }>)[0]?.text).toBe('Roll=9');

    controller.dispose();
  });

  it('expands negative_prompt on supported backends, checks token budget overflow, and fails closed when agent worldbooks are unfiltered', async () => {
    const bus = createMockEventBus();
    const onStop = vi.fn();
    let tokenCountMode: 'ok' | 'overflow' = 'ok';
    const hostWithTokens = {
      ...bus.host,
      getTokenCountAsync: async (text: string) => {
        if (tokenCountMode === 'overflow') {
          return text.includes('<random') ? 10 : 5000;
        }
        return 10;
      },
    };
    const settings = createMinimalSettingsDomain();
    const controller = new CompletionCompatController({
      getWindow: () => ({
        SillyTavern: {
          getContext: () => ({
            mainApi: 'textgenerationwebui',
            eventTypes: {
              MAIN_API_CHANGED: 'apiChanged',
              GENERATION_AFTER_COMMANDS: 'gac',
              CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
              GENERATE_AFTER_DATA: 'gad',
              WORLDINFO_ENTRIES_LOADED: 'worldinfo',
            },
          }),
        },
      }),
      host: hostWithTokens,
      table: createMockTableDomain(),
      settings,
      onStop,
      logger: NOOP_LOGGER,
    });
    controller.start();

    const interceptor = (globalThis as Record<string, unknown>)[COMPLETION_INTERCEPTOR_NAME] as (
      chat: unknown[],
      budget: number,
      abort: (immediately: boolean) => void,
      type?: string,
    ) => Promise<void>;

    bus.emit('gac');
    await interceptor([], 1000, () => {}, 'normal');
    const reqSupported = {
      api_type: 'koboldcpp',
      prompt: 'P=<random min="3" max="3" />',
      negative_prompt: 'N=<random min="4" max="4" />',
    };
    bus.emit('gad', reqSupported);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(reqSupported.prompt).toBe('P=3');
    expect(reqSupported.negative_prompt).toBe('N=4');

    // ollama skips negative_prompt expansion
    bus.emit('gac');
    await interceptor([], 1000, () => {}, 'normal');
    const reqOllama = {
      api_type: 'ollama',
      prompt: 'P=<random min="3" max="3" />',
      negative_prompt: 'N=<random min="4" max="4" />',
    };
    bus.emit('gad', reqOllama);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(reqOllama.negative_prompt).toBe('N=<random min="4" max="4" />');

    // Budget overflow triggers stop
    tokenCountMode = 'overflow';
    bus.emit('gac');
    await interceptor([], 1000, () => {}, 'normal');
    bus.emit('gad', { api_type: 'koboldcpp', prompt: 'P=<random min="3" max="3" />' });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(onStop).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  it('passes real seed content into <if keyword> evaluation from host chat', () => {
    const bus = createMockEventBus();
    bus.host.getChat = () => [
      { name: 'User', is_user: true, mes: '我们进入战斗状态' },
      { name: 'AI', is_user: false, mes: '敌人出现了' },
      { name: 'Tool', is_user: false, role: 'tool', mes: 'should be ignored 战斗' },
    ];
    const fakeWindow: Record<string, unknown> = {
      SillyTavern: {
        getContext: () => ({
          mainApi: 'openai',
          eventTypes: {
            MAIN_API_CHANGED: 'apiChanged',
            GENERATION_AFTER_COMMANDS: 'gac',
            CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
            GENERATE_AFTER_DATA: 'gad',
          },
        }),
      },
    };
    const controller = new CompletionCompatController({
      getWindow: () => fakeWindow,
      host: bus.host,
      table: createMockTableDomain(),
      settings: createMinimalSettingsDomain(),
      logger: NOOP_LOGGER,
    });
    controller.start();

    bus.emit('gac', 'normal', {}, false);
    const req = {
      messages: [
        { role: 'system', content: '[if keyword:战斗]FIGHT[else]PEACE[/if]' },
        { role: 'system', content: '[if keyword:和平]WAR[else]CALM[/if]' },
      ],
    };
    bus.emit('ccsr', req);
    expect(req.messages[0]!.content).toBe('FIGHT');
    expect(req.messages[1]!.content).toBe('CALM');

    controller.dispose();
  });

  it('substitutes cross-message $v: references defined by an earlier SQL tag', async () => {
    const engine = new SqliteEngine({ logger: NOOP_LOGGER });
    await engine.init();
    await engine.open();
    const catalog: TableCatalog = {
      mate: {
        type: 'chatSheets',
        version: 1,
        updateConfigUiSentinel: -1,
        globalInjectionConfig: {
          readableEntryPlacement: { position: 'before_character_definition', depth: 2, order: 99981 },
          wrapperPlacement: { position: 'before_character_definition', depth: 2, order: 99980 },
        },
      },
      sheet_heroes: {
        uid: 'sheet_heroes',
        name: '角色表',
        content: [
          ['row_id', '姓名', '生命'],
          ['1', 'Alice', 95],
        ],
        sourceData: {
          note: '',
          initNode: '',
          deleteNode: '',
          updateNode: '',
          insertNode: '',
          ddl: 'CREATE TABLE heroes ( -- 角色表\n  row_id INTEGER PRIMARY KEY,\n  name TEXT, -- 姓名\n  hp INTEGER -- 生命\n)',
        },
        updateConfig: { uiSentinel: -1, contextDepth: -1, updateFrequency: -1, batchSize: -1, skipFloors: -1 },
        exportConfig: {
          enabled: false,
          splitByRow: false,
          entryName: '',
          entryType: '',
          keywords: '',
          preventRecursion: false,
          injectionTemplate: '',
          extraIndexEnabled: false,
          extraIndexEntryName: '',
          extraIndexColumns: [],
          extraIndexColumnModes: {},
          extraIndexInjectionTemplate: '',
          entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
          extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
          fixedEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
          fixedIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
        },
        orderNo: 0,
      },
    };
    const physicalTable = resolvePhysicalTableNames(catalog).get('sheet_heroes')!;
    engine.run(`CREATE TABLE "${physicalTable}" (row_id INTEGER PRIMARY KEY, name TEXT, hp INTEGER)`);
    engine.run(`INSERT INTO "${physicalTable}" (row_id, name, hp) VALUES (?, ?, ?)`, [1, 'Alice', 95]);

    const bus = createMockEventBus();
    const controller = new CompletionCompatController({
      getWindow: () => ({
        SillyTavern: {
          getContext: () => ({
            mainApi: 'openai',
            eventTypes: {
              MAIN_API_CHANGED: 'apiChanged',
              GENERATION_AFTER_COMMANDS: 'gac',
              CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
              GENERATE_AFTER_DATA: 'gad',
            },
          }),
        },
      }),
      host: bus.host,
      table: createMockTableDomain({ sqlReady: true, catalog }),
      settings: createMinimalSettingsDomain(),
      sqliteEngine: engine,
      logger: NOOP_LOGGER,
    });
    controller.start();

    bus.emit('gac');
    const req = {
      messages: [
        { role: 'system', content: '{[sql "SELECT 生命 FROM 角色表 WHERE row_id = 1" as hp]}' },
        { role: 'user', content: 'HP is $v:hp' },
      ],
    };
    bus.emit('ccsr', req);
    expect(req.messages[1]!.content).toBe('HP is 95');

    controller.dispose();
    engine.close();
  });

  it('calls host.getTokenCountAsync as a method so `this`-dependent hosts work', async () => {
    const bus = createMockEventBus();
    const onStop = vi.fn();
    interface TokenHostShape { factor: number }
    const tokenHost: TokenHostShape & typeof bus.host = Object.assign({}, bus.host, {
      factor: 5000,
      getTokenCountAsync(this: TokenHostShape, text: string): Promise<number> {
        return Promise.resolve(text.includes('<random') ? 10 : this.factor);
      },
    });
    const controller = new CompletionCompatController({
      getWindow: () => ({
        SillyTavern: {
          getContext: () => ({
            mainApi: 'textgenerationwebui',
            eventTypes: {
              MAIN_API_CHANGED: 'apiChanged',
              GENERATION_AFTER_COMMANDS: 'gac',
              CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
              GENERATE_AFTER_DATA: 'gad',
            },
          }),
        },
      }),
      host: tokenHost,
      table: createMockTableDomain(),
      settings: createMinimalSettingsDomain(),
      onStop,
      logger: NOOP_LOGGER,
    });
    controller.start();

    const interceptor = (globalThis as Record<string, unknown>)[COMPLETION_INTERCEPTOR_NAME] as (
      chat: unknown[],
      budget: number,
      abort: (immediately: boolean) => void,
      type?: string,
    ) => Promise<void>;
    bus.emit('gac', 'normal', {}, false);
    await interceptor([], 1000, () => {}, 'normal');
    bus.emit('gad', { api_type: 'koboldcpp', prompt: 'P=<random min="3" max="3" />' });
    await new Promise(resolve => setTimeout(resolve, 20));

    // With the old detached call, `this.factor` threw and the stop never fired.
    expect(onStop).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  it('filters blocked native greenlights from chat-completion messages and skips quiet GAD', () => {
    const bus = createMockEventBus();
    const fakeWindow: Record<string, unknown> = {
      SillyTavern: {
        getContext: () => ({
          mainApi: 'openai',
          eventTypes: {
            MAIN_API_CHANGED: 'apiChanged',
            GENERATION_AFTER_COMMANDS: 'gac',
            CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
            GENERATE_AFTER_DATA: 'gad',
            WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded',
          },
        }),
      },
    };
    const controller = new CompletionCompatController({
      getWindow: () => fakeWindow,
      host: bus.host,
      table: createMockTableDomain(),
      settings: createMinimalSettingsDomain(),
      logger: NOOP_LOGGER,
      isAgentControlEnabled: () => true,
      resolveBlockedWorldbookEntryTexts: () => [
        { bookName: 'BookA', uid: 2, content: 'SECRET_BLOCKED', comment: 'Skill B' },
      ],
    });
    controller.start();

    bus.emit('gac', 'normal', {}, false);
    const req = {
      messages: [
        { role: 'system', content: 'pre\n# Skill B\nSECRET_BLOCKED\npost' },
        { identifier: 'worldInfoBefore', role: 'system', content: 'SECRET_BLOCKED' },
        { role: 'user', content: 'hello SECRET_BLOCKED' },
      ],
    };
    bus.emit('ccsr', req);
    expect(req.messages[0]!.content).toBe('pre\n\npost');
    expect(req.messages[1]!.content).toBe('');
    // Non-system user content is never rewritten by greenlight filtering.
    expect(req.messages[2]!.content).toBe('hello SECRET_BLOCKED');

    // Quiet generate-after-data must not consume or expand anything.
    const quietReq = { type: 'quiet', prompt: 'Q=<random min="7" max="7" />' };
    bus.emit('gad', quietReq);
    expect(quietReq.prompt).toBe('Q=<random min="7" max="7" />');

    controller.dispose();
  });

  it('does not stop on idle API switches, but stops an active turn on mode change (once)', () => {
    const bus = createMockEventBus();
    const onStop = vi.fn();
    const stopGeneration = vi.fn();
    bus.host.stopGeneration = stopGeneration;
    const ctx = {
      mainApi: 'openai',
      eventTypes: {
        MAIN_API_CHANGED: 'apiChanged',
        GENERATION_AFTER_COMMANDS: 'gac',
        CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
        GENERATE_AFTER_DATA: 'gad',
      },
    };
    const controller = new CompletionCompatController({
      getWindow: () => ({ SillyTavern: { getContext: () => ctx } }),
      host: bus.host,
      table: createMockTableDomain(),
      settings: createMinimalSettingsDomain(),
      logger: NOOP_LOGGER,
      onStop,
    });
    controller.start();

    // Idle switch between sends: no stop, no notice.
    bus.emit('apiChanged', { apiId: 'textgenerationwebui' });
    expect(stopGeneration).not.toHaveBeenCalled();
    expect(onStop).not.toHaveBeenCalled();

    // Active preparing turn: switch stops exactly once.
    ctx.mainApi = 'openai';
    bus.emit('apiChanged', { apiId: 'openai' });
    bus.emit('gac', 'normal', {}, false);
    bus.emit('apiChanged', { apiId: 'textgenerationwebui' });
    bus.emit('apiChanged', { apiId: 'openai' });
    expect(stopGeneration).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  it('P1-2: awaits an async blocked-entry-text resolver at CCSR before filtering', async () => {
    const bus = createMockEventBus();
    const fakeWindow: Record<string, unknown> = {
      SillyTavern: {
        getContext: () => ({
          mainApi: 'openai',
          eventTypes: {
            GENERATION_AFTER_COMMANDS: 'gac',
            CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
          },
        }),
      },
    };
    const resolver = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
      return [{ bookName: 'BookA', uid: 2, content: 'SECRET_ASYNC', comment: 'Skill B' }];
    });
    const controller = new CompletionCompatController({
      getWindow: () => fakeWindow,
      host: bus.host,
      table: createMockTableDomain(),
      settings: createMinimalSettingsDomain(),
      logger: NOOP_LOGGER,
      isAgentControlEnabled: () => true,
      resolveBlockedWorldbookEntryTexts: resolver,
    });
    controller.start();
    controller.setTurnBlockedWorldbookKeys(new Set(['BookA\u00002']));

    const req = {
      messages: [
        { identifier: 'worldInfoBefore', role: 'system', content: 'SECRET_ASYNC' },
      ],
    };
    const listeners = bus.listeners.get('ccsr') ?? new Set();
    for (const listener of [...listeners]) {
      await listener(req);
    }
    expect(resolver).toHaveBeenCalled();
    expect(req.messages[0]!.content).toBe('');

    controller.dispose();
  });

  it('P1-2: GENERATION_AFTER_COMMANDS eagerly warms the resolver so a synchronous CCSR still filters', async () => {
    const bus = createMockEventBus();
    const fakeWindow: Record<string, unknown> = {
      SillyTavern: {
        getContext: () => ({
          mainApi: 'openai',
          eventTypes: {
            GENERATION_AFTER_COMMANDS: 'gac',
            CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
          },
        }),
      },
    };
    // First resolution is slow/async and fills the cache; later calls are
    // synchronous cache hits (the cold-cache race this guards against).
    let cache: Array<{ bookName: string; uid: number; content: string; comment: string }> = [];
    const resolver = vi.fn(() => {
      if (cache.length > 0) return cache;
      return (async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
        cache = [{ bookName: 'BookA', uid: 2, content: 'SECRET_WARM', comment: 'Skill B' }];
        return cache;
      })();
    });
    const controller = new CompletionCompatController({
      getWindow: () => fakeWindow,
      host: bus.host,
      table: createMockTableDomain(),
      settings: createMinimalSettingsDomain(),
      logger: NOOP_LOGGER,
      isAgentControlEnabled: () => true,
      resolveBlockedWorldbookEntryTexts: resolver as never,
    });
    controller.start();
    controller.setTurnBlockedWorldbookKeys(new Set(['BookA\u00002']));

    // GAC hook returns the warm-up promise (host awaits it) BEFORE CCSR.
    const gacListeners = bus.listeners.get('gac') ?? new Set();
    for (const listener of [...gacListeners]) {
      await listener('normal', {}, false);
    }
    expect(resolver).toHaveBeenCalledTimes(1);

    // Synchronous CCSR dispatch (listener invoked without awaiting a promise):
    // the cache is already warm, so filtering happens immediately.
    const req = {
      messages: [
        { identifier: 'worldInfoBefore', role: 'system', content: 'SECRET_WARM' },
      ],
    };
    const ccsrListeners = bus.listeners.get('ccsr') ?? new Set();
    for (const listener of [...ccsrListeners]) {
      void listener(req);
    }
    expect(req.messages[0]!.content).toBe('');

    controller.dispose();
  });

  it('P1-2: unbirthDBPrepareCompletion interceptor eagerly warms the resolver in openai mode', async () => {
    const bus = createMockEventBus();
    const fakeWindow: Record<string, unknown> = {
      SillyTavern: {
        getContext: () => ({
          mainApi: 'openai',
          eventTypes: {
            GENERATION_AFTER_COMMANDS: 'gac',
            CHAT_COMPLETION_SETTINGS_READY: 'ccsr',
          },
        }),
      },
    };
    let cache: Array<{ bookName: string; uid: number; content: string; comment: string }> = [];
    const resolver = vi.fn(() => {
      if (cache.length > 0) return cache;
      return (async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
        cache = [{ bookName: 'BookA', uid: 2, content: 'SECRET_INTERCEPTOR', comment: 'Skill B' }];
        return cache;
      })();
    });
    const controller = new CompletionCompatController({
      getWindow: () => fakeWindow,
      host: bus.host,
      table: createMockTableDomain(),
      settings: createMinimalSettingsDomain(),
      logger: NOOP_LOGGER,
      isAgentControlEnabled: () => true,
      resolveBlockedWorldbookEntryTexts: resolver as never,
    });
    controller.start();
    controller.setTurnBlockedWorldbookKeys(new Set(['BookA\u00002']));

    const interceptor = fakeWindow[COMPLETION_INTERCEPTOR_NAME] as
      | ((chat: unknown[], contextSize: number, abort: (immediately: boolean) => void, type?: string) => Promise<void>)
      | undefined;
    expect(typeof interceptor).toBe('function');
    await interceptor!([], 4096, () => undefined, 'normal');
    expect(resolver).toHaveBeenCalledTimes(1);

    const req = {
      messages: [
        { identifier: 'worldInfoBefore', role: 'system', content: 'SECRET_INTERCEPTOR' },
      ],
    };
    const ccsrListeners = bus.listeners.get('ccsr') ?? new Set();
    for (const listener of [...ccsrListeners]) {
      void listener(req);
    }
    expect(req.messages[0]!.content).toBe('');

    controller.dispose();
  });
});
