import type {
  CharacterRecord,
  CharacterWorldbookBinding,
  ChatMessageRecord,
  IHostGateway,
  WorldbookEntryRecord,
} from '../../../src/core/contracts';
import type {
  AiCallLogEntry,
  AiCompletionRequest,
  AiCompletionResult,
  ApiPresetConfig,
  IAiGateway,
  ISettingsDomain,
  MutableSettingsDraft,
  OpencodeGoUsage,
  ProfileSettingsState,
  SettingsChangeListener,
  SettingsSnapshot,
  SettingsWriteResult,
  TemplatePresetRecord,
} from '../../../src/domain/contracts';

export interface MockHostState {
  worldbookAvailable: boolean;
  binding: CharacterWorldbookBinding;
  books: Map<string, WorldbookEntryRecord[]>;
  aliases: Map<string, string>;
  nextUid: number;
  failSetWorldbook?: boolean;
  failCreateWorldbook?: boolean;
  failDeleteWorldbook?: boolean;
}

export function makeEntry(overrides: Partial<WorldbookEntryRecord> = {}): WorldbookEntryRecord {
  return {
    uid: overrides.uid ?? 1,
    comment: overrides.comment ?? 'Test Entry',
    content: overrides.content ?? 'Sample worldbook content.',
    keys: overrides.keys ? overrides.keys.slice() : [],
    secondaryKeys: overrides.secondaryKeys ? overrides.secondaryKeys.slice() : [],
    constant: overrides.constant ?? false,
    enabled: overrides.enabled ?? true,
    selective: overrides.selective ?? false,
    order: overrides.order ?? 100,
    position: overrides.position ?? 'at_depth_as_system',
    ...(overrides.depth !== undefined ? { depth: overrides.depth } : { depth: 2 }),
    ...(overrides.role !== undefined ? { role: overrides.role } : {}),
    ...(overrides.preventRecursion !== undefined ? { preventRecursion: overrides.preventRecursion } : {}),
    ...(overrides.excludeRecursion !== undefined ? { excludeRecursion: overrides.excludeRecursion } : {}),
    ...(overrides.raw !== undefined ? { raw: { ...overrides.raw } } : {}),
  };
}

export function createMockHost(initial?: {
  worldbookAvailable?: boolean;
  binding?: CharacterWorldbookBinding;
  books?: Record<string, WorldbookEntryRecord[]>;
  aliases?: Record<string, string>;
}): { host: IHostGateway; state: MockHostState } {
  const books = new Map<string, WorldbookEntryRecord[]>();
  if (initial?.books) {
    for (const [name, entries] of Object.entries(initial.books)) {
      books.set(
        name,
        entries.map(e => ({
          ...e,
          keys: e.keys.slice(),
          secondaryKeys: e.secondaryKeys.slice(),
          ...(e.raw ? { raw: { ...e.raw } } : {}),
        })),
      );
    }
  }

  const aliases = new Map<string, string>(Object.entries(initial?.aliases ?? {}));
  let maxUid = 100;
  for (const entries of books.values()) {
    for (const e of entries) {
      const n = Number(e.uid);
      if (Number.isFinite(n) && n >= maxUid) maxUid = n + 1;
    }
  }

  const state: MockHostState = {
    worldbookAvailable: initial?.worldbookAvailable ?? true,
    binding: initial?.binding ?? { primary: null, additional: [] },
    books,
    aliases,
    nextUid: maxUid,
  };

  const host: IHostGateway = {
    isHostReady: () => true,
    getChat: () => [] as ChatMessageRecord[],
    getChatLength: () => 0,
    getChatId: () => 'chat-1',
    getCharacterId: () => 'char-1',
    getUserName: () => 'User',
    getPersonaDescription: () => '',
    getCurrentCharacter: () => null as CharacterRecord | null,
    getExtensionSettings: () => ({}),
    saveSettingsDebounced: () => {},
    saveChat: async () => true,
    beginCoalescedSaveWindow: () => async () => {},
    onPostChatSave: () => () => {},
    setChatMessages: async () => true,
    deleteLastMessage: async () => true,
    stopGeneration: () => {},
    getRequestHeaders: () => ({}),
    onHostEvent: () => () => {},
    emitHostEvent: () => {},
    isWorldbookAvailable: () => state.worldbookAvailable,
    listWorldbooks: async () => Array.from(state.books.keys()),
    resolveRawWorldbookName: async (targetName: string) => {
      const trimmed = targetName.trim();
      if (state.books.has(trimmed)) return trimmed;
      const aliased = state.aliases.get(trimmed);
      if (aliased && state.books.has(aliased)) return aliased;
      return null;
    },
    getCharacterWorldbookBinding: async () => ({
      primary: state.binding.primary,
      additional: state.binding.additional.slice(),
    }),
    getWorldbookEntries: async (bookName: string) => {
      const list = state.books.get(bookName) ?? [];
      return list.map(e => ({
        ...e,
        keys: e.keys.slice(),
        secondaryKeys: e.secondaryKeys.slice(),
        ...(e.raw ? { raw: { ...e.raw } } : {}),
      }));
    },
    setWorldbookEntries: async (bookName: string, updates: readonly WorldbookEntryRecord[]) => {
      if (state.failSetWorldbook) return false;
      const list = state.books.get(bookName);
      if (!list) return false;
      const next = list.slice();
      for (const upd of updates) {
        const idx = next.findIndex(e => String(e.uid) === String(upd.uid));
        const clone: WorldbookEntryRecord = {
          ...upd,
          keys: upd.keys.slice(),
          secondaryKeys: upd.secondaryKeys.slice(),
          ...(upd.raw ? { raw: { ...upd.raw } } : {}),
        };
        if (idx >= 0) {
          next[idx] = clone;
        } else {
          next.push(clone);
        }
      }
      state.books.set(bookName, next);
      return true;
    },
    createWorldbookEntries: async (bookName: string, entries: readonly Partial<WorldbookEntryRecord>[]) => {
      if (state.failCreateWorldbook) return false;
      let list = state.books.get(bookName);
      if (!list) {
        list = [];
        state.books.set(bookName, list);
      }
      const next = list.slice();
      for (const partial of entries) {
        const uid = partial.uid ?? state.nextUid++;
        next.push(makeEntry({ ...partial, uid }));
      }
      state.books.set(bookName, next);
      return true;
    },
    deleteWorldbookEntries: async (bookName: string, uids: readonly (number | string)[]) => {
      if (state.failDeleteWorldbook) return false;
      const list = state.books.get(bookName);
      if (!list) return false;
      const deleteSet = new Set(uids.map(String));
      state.books.set(
        bookName,
        list.filter(e => !deleteSet.has(String(e.uid))),
      );
      return true;
    },
    dispose: () => {},
  };

  return { host, state };
}

export function createMockAiGateway(
  handler: (request: AiCompletionRequest) => Promise<string> | string,
): { aiGateway: IAiGateway; requests: AiCompletionRequest[] } {
  const requests: AiCompletionRequest[] = [];
  const logs: AiCallLogEntry[] = [];

  const aiGateway: IAiGateway = {
    complete: async (request: AiCompletionRequest): Promise<AiCompletionResult> => {
      requests.push(request);
      const content = await handler(request);
      return {
        content,
        model: 'mock-model',
        protocol: 'openai',
        durationMs: 1,
        logId: `log-${requests.length}`,
      };
    },
    testConnection: async (_preset: ApiPresetConfig) => ({
      ok: true,
      latencyMs: 1,
      model: 'mock-model',
    }),
    fetchOpencodeGoUsage: async (): Promise<OpencodeGoUsage | null> => null,
    getCallLogs: () => logs,
    clearCallLogs: () => {
      logs.length = 0;
    },
    dispose: () => {},
  };

  return { aiGateway, requests };
}

export function createMockSettings(initialSections: Record<string, unknown> = {}): ISettingsDomain {
  const listeners = new Set<SettingsChangeListener>();
  const isolationCode = 'default';

  const profile: ProfileSettingsState = {
    version: 1,
    apiPresets: [],
    activeApiPresetId: '',
    featurePresetIds: {},
    autoFill: {
      enabled: false,
      updateFrequency: 1,
      floorThreshold: 1,
      tokenThreshold: 0,
      minResponseLength: 0,
      skipFloors: 0,
      batchSize: 1,
    },
    activeTemplatePresetName: '',
    tableUpdateLocks: {},
    specialIndexLocks: {},
    sections: { ...initialSections },
  };

  let snapshot: SettingsSnapshot = {
    version: 1,
    globalMeta: {
      version: 1,
      activeIsolationCode: isolationCode,
      isolationCodeList: [isolationCode],
      summaryVectorIndexModeGlobal: false,
      plotEnabledGlobal: false,
      vectorMemoryConfigGlobal: null,
    },
    activeIsolationCode: isolationCode,
    profile,
    profiles: { [isolationCode]: profile },
    customTemplates: {},
    templatePresets: {},
    apiPresetRevision: 0,
    migratedFromLegacy: false,
  };

  const makeDraft = (): MutableSettingsDraft => ({
    globalMeta: {
      ...snapshot.globalMeta,
      isolationCodeList: snapshot.globalMeta.isolationCodeList.slice(),
    },
    profiles: Object.fromEntries(
      Object.entries(snapshot.profiles).map(([code, p]) => [
        code,
        {
          version: p.version,
          apiPresets: p.apiPresets.slice(),
          activeApiPresetId: p.activeApiPresetId,
          featurePresetIds: { ...p.featurePresetIds },
          autoFill: { ...p.autoFill },
          activeTemplatePresetName: p.activeTemplatePresetName,
          tableUpdateLocks: { ...p.tableUpdateLocks },
          specialIndexLocks: { ...p.specialIndexLocks },
          sections: { ...p.sections },
        },
      ]),
    ),
    customTemplates: { ...snapshot.customTemplates },
    templatePresets: { ...snapshot.templatePresets },
  });

  return {
    load: async () => snapshot,
    getSnapshot: () => snapshot,
    getActiveProfile: () => snapshot.profile,
    getActiveIsolationCode: () => snapshot.activeIsolationCode,
    withWrite: async (mutator: (draft: MutableSettingsDraft) => void): Promise<SettingsWriteResult> => {
      const draft = makeDraft();
      mutator(draft);
      const nextProfile = draft.profiles[snapshot.activeIsolationCode] ?? snapshot.profile;
      snapshot = {
        ...snapshot,
        globalMeta: draft.globalMeta,
        profiles: draft.profiles,
        profile: nextProfile,
        customTemplates: draft.customTemplates,
        templatePresets: draft.templatePresets,
      };
      for (const listener of listeners) {
        listener(snapshot);
      }
      return { ok: true, persisted: true, snapshot };
    },
    resolveApiPreset: () => null,
    listApiPresets: () => [],
    upsertApiPreset: async () => ({ ok: true, persisted: true, snapshot }),
    deleteApiPreset: async () => ({ ok: true, persisted: true, snapshot }),
    switchIsolationCode: async () => ({ ok: true, persisted: true, snapshot }),
    listTemplatePresets: () => [] as TemplatePresetRecord[],
    upsertTemplatePreset: async () => ({ ok: true, persisted: true, snapshot }),
    deleteTemplatePreset: async () => ({ ok: true, persisted: true, snapshot }),
    getActiveTemplateJson: () => '{}',
    subscribe: (listener: SettingsChangeListener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose: () => {
      listeners.clear();
    },
  };
}
