import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ALL_SETTINGS_KEY,
  CUSTOM_TEMPLATE_KEY,
  GLOBAL_META_KEY,
  PROFILE_KEY_PREFIX,
  RESERVED_ISOLATION_CODE_MESSAGE,
  TAVERN_SETTINGS_NAMESPACE,
  TAVERN_SETTINGS_ROOT_KEY,
  getConfigBackupKey,
  getProfileSettingsBackupKey,
  getProfileSettingsKey,
  getProfileTemplateBackupKey,
  getProfileTemplateKey,
} from '../../src/core/constants';
import type { UnbirthSettings } from '../../src/core/types/settings';
import type { GlobalMetaRecord } from '../../src/core/types/storage';
import {
  backupProfileSettingsRawBeforeDegradation,
  backupProfileTemplateRawBeforeDegradation,
  buildDefaultGlobalMeta,
  getCharacterSettingsOverride,
  loadActiveProfileSettings,
  loadGlobalMeta,
  loadProfileSettings,
  migrateLegacyCharacterSettings,
  migrateLegacySingleStore,
  persistSettingsToStorage,
  readProfileSettings,
  readProfileTemplate,
  saveGlobalMeta,
  sanitizeSettingsForProfileSave,
  setCharacterSettingsOverride,
  writeProfileSettings,
  writeProfileTemplate,
} from '../../src/data/storage/config-storage';
import {
  clearTempImport,
  isIndexedDbAvailable,
  loadTempImport,
  resetImportTempForTests,
  saveTempImport,
} from '../../src/data/storage/idb-temp';
import {
  CHARACTER_SCOPE_DEFAULT_KEY,
  addIsolationHistoryCode,
  getCurrentCharacterScopeKey,
  getCurrentIsolationKey,
  isLegacyMessageForIsolation,
  normalizeIsolationHistory,
  normalizeIsolationKey,
  resolveCharacterScope,
  resolveIsolationConfig,
  resolveIsolationConfigForCode,
  validateIsolationCode,
  writeMessageIsolationIdentity,
} from '../../src/data/storage/isolation-repo';
import {
  deleteProfile,
  getActiveProfile,
  getActiveProfileCode,
  getActiveProfileSettingsKey,
  getProfile,
  listProfiles,
  renameProfile,
  saveProfile,
  setActiveProfileCode,
  switchProfile,
} from '../../src/data/storage/profile-repo';
import {
  flushConfigIdbMirror,
  getCachedConfigValue,
  getConfigStorage,
  getTavernSettingsNamespace,
  initTavernSettingsBridge,
  isConfigIdbCacheLoaded,
  isPendingSettingsReloadFromIdb,
  loadConfigIdbCache,
  migrateKeyToTavernStorageIfNeeded,
  resetTavernStorageForTests,
  setCachedConfigValue,
  setPendingSettingsReloadFromIdb,
} from '../../src/data/storage/tavern-storage';

// ── Test environment helpers ────────────────────────────────────────────────

const originalDescriptors = new Map<string, PropertyDescriptor | undefined>();

function setGlobal(name: string, value: unknown): void {
  if (!originalDescriptors.has(name)) {
    originalDescriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  }
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

function restoreGlobals(): void {
  for (const [name, descriptor] of originalDescriptors) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete (globalThis as Record<string, unknown>)[name];
  }
  originalDescriptors.clear();
}

interface FakeStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly data: Map<string, string>;
}

function createFakeLocalStorage(): FakeStorageLike {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key)! : null),
    setItem: (key, value) => {
      data.set(key, String(value));
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function installHost(options?: { extensionSettings?: Record<string, unknown>; save?: () => unknown }) {
  const extensionSettings = options?.extensionSettings ?? {};
  const save = options?.save ?? vi.fn();
  const context: Record<string, unknown> = {
    extensionSettings,
    saveSettingsDebounced: save,
  };
  setGlobal('SillyTavern', { getContext: () => context });
  return { extensionSettings, save, context };
}

function installHostWithoutSave(options?: { extensionSettings?: Record<string, unknown> }) {
  const extensionSettings = options?.extensionSettings ?? {};
  const context: Record<string, unknown> = { extensionSettings };
  setGlobal('SillyTavern', { getContext: () => context });
  return { extensionSettings, context };
}

// ── Minimal fake IndexedDB ──────────────────────────────────────────────────

class FakeIdbRequest<T = unknown> {
  result?: T;
  error: unknown = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onupgradeneeded: (() => void) | null = null;
}

interface FakeIdbCursor {
  key: string;
  value: string | undefined;
  continue: () => void;
}

class FakeIdbTransaction {
  error: unknown = null;
  oncomplete: (() => void) | null = null;
  onabort: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private pending = 0;
  private completed = false;

  constructor(private readonly db: FakeIdbDatabase) {}

  addPending(): void {
    this.pending += 1;
  }

  settle(): void {
    this.pending -= 1;
    if (this.pending <= 0) {
      this.pending = 0;
      if (!this.completed) {
        this.completed = true;
        queueMicrotask(() => this.oncomplete?.());
      }
    }
  }

  objectStore(name: string): FakeIdbObjectStore {
    const data = this.db.stores.get(name);
    if (!data) throw new Error(`missing object store: ${name}`);
    return new FakeIdbObjectStore(data, this);
  }
}

class FakeIdbObjectStore {
  constructor(
    private readonly data: Map<string, string>,
    private readonly tx: FakeIdbTransaction,
  ) {}

  get(key: string): FakeIdbRequest {
    const request = new FakeIdbRequest();
    this.tx.addPending();
    queueMicrotask(() => {
      request.result = this.data.get(key);
      request.onsuccess?.();
      this.tx.settle();
    });
    return request;
  }

  put(value: unknown, key: string): FakeIdbRequest {
    const request = new FakeIdbRequest();
    this.tx.addPending();
    queueMicrotask(() => {
      this.data.set(String(key), value as string);
      request.result = key;
      request.onsuccess?.();
      this.tx.settle();
    });
    return request;
  }

  delete(key: string): FakeIdbRequest {
    const request = new FakeIdbRequest();
    this.tx.addPending();
    queueMicrotask(() => {
      this.data.delete(key);
      request.result = undefined;
      request.onsuccess?.();
      this.tx.settle();
    });
    return request;
  }

  openCursor(): FakeIdbRequest<FakeIdbCursor | null> {
    const request = new FakeIdbRequest<FakeIdbCursor | null>();
    this.tx.addPending();
    const keys = [...this.data.keys()];
    let index = 0;
    const step = (): void => {
      queueMicrotask(() => {
        if (index < keys.length) {
          const key = keys[index++];
          request.result = { key, value: this.data.get(key), continue: step };
          request.onsuccess?.();
        } else {
          request.result = null;
          request.onsuccess?.();
          this.tx.settle();
        }
      });
    };
    step();
    return request;
  }
}

class FakeIdbDatabase {
  readonly stores = new Map<string, Map<string, string>>();
  onversionchange: (() => void) | null = null;
  readonly objectStoreNames = {
    contains: (name: string) => this.stores.has(name),
  };

  createObjectStore(name: string): unknown {
    if (!this.stores.has(name)) this.stores.set(name, new Map());
    return {};
  }

  transaction(name: string): FakeIdbTransaction {
    if (!this.stores.has(name)) throw new Error(`missing object store: ${name}`);
    return new FakeIdbTransaction(this);
  }

  close(): void {}
}

class FakeIndexedDbFactory {
  readonly databases = new Map<string, FakeIdbDatabase>();
  failOpen = false;

  open(name: string): FakeIdbRequest<FakeIdbDatabase> {
    const request = new FakeIdbRequest<FakeIdbDatabase>();
    queueMicrotask(() => {
      if (this.failOpen) {
        request.error = new Error('open failed');
        request.onerror?.();
        return;
      }
      let db = this.databases.get(name);
      const isNew = !db;
      if (!db) {
        db = new FakeIdbDatabase();
        this.databases.set(name, db);
      }
      request.result = db;
      if (isNew) request.onupgradeneeded?.();
      request.onsuccess?.();
    });
    return request;
  }
}

function installFakeIndexedDb(): FakeIndexedDbFactory {
  const factory = new FakeIndexedDbFactory();
  setGlobal('indexedDB', factory);
  return factory;
}

function makeSettings(overrides: Record<string, unknown> = {}): UnbirthSettings {
  return {
    storageMode: 'sqlite',
    apiMode: 'custom',
    apiConfig: {
      url: 'https://default.local/v1',
      apiKey: 'default-key',
      model: 'default-model',
      max_tokens: 1000,
      temperature: 0.7,
      customApiFormat: 'openai_compat',
      promptPostProcessing: 'strict',
    },
    autoUpdateThreshold: 3,
    dataIsolationCode: '',
    dataIsolationHistory: ['legacy-history'],
    dataIsolationEnabled: true,
    vectorMemoryConfig: { enabled: true, topK: 5 },
    characterSettings: {},
    plotWorldbookConfigByCharacter: {},
    ...overrides,
  } as unknown as UnbirthSettings;
}

function makeMeta(overrides: Partial<GlobalMetaRecord> = {}): GlobalMetaRecord {
  return { ...buildDefaultGlobalMeta(), ...overrides };
}

beforeEach(() => {
  resetTavernStorageForTests();
  resetImportTempForTests();
});

afterEach(() => {
  resetTavernStorageForTests();
  resetImportTempForTests();
  restoreGlobals();
});

// ── Legacy storage key contracts ────────────────────────────────────────────

describe('storage key contracts', () => {
  it('preserves legacy profile key prefixes and slot encoding', () => {
    expect(PROFILE_KEY_PREFIX).toBe('shujuku_v120_profile_v1');
    expect(getProfileSettingsKey('')).toBe(`${PROFILE_KEY_PREFIX}____default____settings`);
    expect(getProfileTemplateKey('')).toBe(`${PROFILE_KEY_PREFIX}____default____template`);
    expect(getProfileSettingsKey('隔离 A')).toBe(
      `${PROFILE_KEY_PREFIX}__%E9%9A%94%E7%A6%BB%20A__settings`,
    );
    expect(getProfileTemplateKey('隔离 A')).toBe(
      `${PROFILE_KEY_PREFIX}__%E9%9A%94%E7%A6%BB%20A__template`,
    );
    expect(getProfileSettingsBackupKey('隔离 A')).toBe(
      `${getProfileSettingsKey('隔离 A')}.bak`,
    );
    expect(getProfileTemplateBackupKey('隔离 A')).toBe(
      `${getProfileTemplateKey('隔离 A')}.bak`,
    );
    expect(GLOBAL_META_KEY).toBe('shujuku_v120_globalMeta_v1');
    expect(TAVERN_SETTINGS_NAMESPACE).toBe('shujuku_v120__userscript_settings_v1');
    expect(TAVERN_SETTINGS_ROOT_KEY).toBe('__userscripts');
    expect(getConfigBackupKey(GLOBAL_META_KEY)).toBe('shujuku_v120_globalMeta_v1.bak');
  });

  it('stores host settings under extensionSettings.__userscripts[legacy namespace]', async () => {
    const { extensionSettings } = installHost();
    await initTavernSettingsBridge();
    const store = getConfigStorage();
    expect(store.setItem('shujuku_v120_globalMeta_v1', '{"version":1}')).toBe(true);
    const root = extensionSettings[TAVERN_SETTINGS_ROOT_KEY] as Record<string, unknown>;
    expect(root).toBeTruthy();
    const namespace = root[TAVERN_SETTINGS_NAMESPACE] as Record<string, unknown>;
    expect(namespace['shujuku_v120_globalMeta_v1']).toBe('{"version":1}');
  });
});

// ── Tavern storage ──────────────────────────────────────────────────────────

describe('tavern-storage', () => {
  it('initializes the host bridge and persists values through saveSettingsDebounced', async () => {
    const { save } = installHost();
    expect(await initTavernSettingsBridge()).toBe(true);
    const store = getConfigStorage();
    expect(store.isTavern).toBe(true);
    expect(store.persistent).toBe(true);
    expect(getTavernSettingsNamespace()).toBeTruthy();
    expect(store.getItem('missing')).toBeNull();

    expect(store.setItem('k', 'v1')).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(store.lastPersistenceStatus).toBe('saved');
    expect(store.getItem('k')).toBe('v1');

    expect(store.removeItem('k')).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    expect(store.getItem('k')).toBeNull();
  });

  it('rolls back host namespace writes when saveSettingsDebounced returns false or throws', async () => {
    const save = vi.fn();
    installHost({ save });
    await initTavernSettingsBridge();
    const store = getConfigStorage();
    const ns = getTavernSettingsNamespace()!;

    expect(store.setItem('existing', 'previous')).toBe(true);
    await flushConfigIdbMirror();
    expect(getCachedConfigValue('existing')).toBe('previous');

    save.mockReturnValueOnce(false);
    expect(store.setItem('existing', 'next')).toBe(false);
    expect(ns.existing).toBe('previous');
    expect(store.lastPersistenceStatus).toBe('failed');
    await flushConfigIdbMirror();
    expect(getCachedConfigValue('existing')).toBe('previous');

    save.mockReturnValueOnce(false);
    expect(store.setItem('fresh', 'value')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(ns, 'fresh')).toBe(false);

    save.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    expect(store.setItem('existing', 'next')).toBe(false);
    expect(ns.existing).toBe('previous');

    save.mockReturnValueOnce(false);
    expect(store.removeItem('existing')).toBe(false);
    expect(ns.existing).toBe('previous');
    expect(store.lastPersistenceStatus).toBe('failed');
  });

  it('reports memory persistence when the host has no save hook', async () => {
    installHostWithoutSave();
    expect(await initTavernSettingsBridge()).toBe(true);
    const store = getConfigStorage();
    expect(store.setItem('k', 'v')).toBe(true);
    expect(store.lastPersistenceStatus).toBe('memory');
    expect(getTavernSettingsNamespace()!.k).toBe('v');
    expect(store.getItem('k')).toBe('v');
  });

  it('uses the in-memory cache when neither host settings nor IndexedDB are available', () => {
    const store = getConfigStorage();
    expect(store.isTavern).toBe(false);
    expect(store.persistent).toBe(false);
    expect(store.setItem('k', 'v')).toBe(true);
    expect(store.lastPersistenceStatus).toBe('other');
    expect(store.getItem('k')).toBe('v');
    expect(store.removeItem('k')).toBe(true);
    expect(store.getItem('k')).toBeNull();
  });

  it('honors browser localStorage fallback only when permitted', () => {
    const localStorage = createFakeLocalStorage();
    localStorage.data.set('seeded', 'from-local');
    setGlobal('localStorage', localStorage);

    const forbidden = getConfigStorage();
    expect(forbidden.getItem('seeded')).toBeNull();
    forbidden.setItem('k', 'memory-only');
    expect(localStorage.data.has('k')).toBe(false);
    expect(forbidden.getItem('k')).toBe('memory-only');

    const allowed = getConfigStorage({ allowBrowserLocalStorage: true });
    expect(allowed.getItem('seeded')).toBe('from-local');
    expect(allowed.setItem('written', 'to-local')).toBe(true);
    expect(localStorage.data.get('written')).toBe('to-local');
    expect(allowed.getItem('written')).toBe('to-local');
    expect(allowed.removeItem('written')).toBe(true);
    expect(localStorage.data.has('written')).toBe(false);
  });

  it('mirrors writes to IndexedDB and resurrects host-missing keys from the cache', async () => {
    const factory = installFakeIndexedDb();
    const store = getConfigStorage();
    expect(isIndexedDbAvailable()).toBe(true);
    expect(store.getItem('missing')).toBeNull();

    expect(store.setItem('cached-key', '{"value":1}')).toBe(true);
    await flushConfigIdbMirror();
    expect(factory.databases.get('shujuku_v120_config_v1')?.stores.get('kv')?.get('cached-key')).toBe(
      '{"value":1}',
    );

    resetTavernStorageForTests();
    expect(getCachedConfigValue('cached-key')).toBeNull();
    expect(isConfigIdbCacheLoaded()).toBe(false);
    const reloaded = getConfigStorage();
    expect(reloaded.getItem('cached-key')).toBeNull();
    await loadConfigIdbCache();
    expect(isConfigIdbCacheLoaded()).toBe(true);
    expect(reloaded.getItem('cached-key')).toBe('{"value":1}');

    expect(reloaded.removeItem('cached-key')).toBe(true);
    await flushConfigIdbMirror();
    resetTavernStorageForTests();
    await loadConfigIdbCache();
    expect(getConfigStorage().getItem('cached-key')).toBeNull();
  });

  it('keeps newer in-memory cache entries when the IDB cursor load finishes', async () => {
    const factory = installFakeIndexedDb();
    const store = getConfigStorage();
    store.setItem('k', 'stored');
    await flushConfigIdbMirror();
    expect(factory.databases.size).toBe(1);

    resetTavernStorageForTests();
    await setCachedConfigValue('k', 'newer-local');
    await loadConfigIdbCache();
    expect(getCachedConfigValue('k')).toBe('newer-local');
  });

  it('falls back cleanly when IndexedDB open fails', async () => {
    const factory = installFakeIndexedDb();
    factory.failOpen = true;
    const store = getConfigStorage();
    expect(store.setItem('k', 'v')).toBe(true);
    await flushConfigIdbMirror();
    expect(getCachedConfigValue('k')).toBe('v');
    await loadConfigIdbCache();
    expect(isConfigIdbCacheLoaded()).toBe(true);
  });

  it('migrates legacy localStorage keys only when explicitly allowed', async () => {
    const { extensionSettings } = installHost();
    const localStorage = createFakeLocalStorage();
    localStorage.data.set('legacy-key', 'legacy-value');
    setGlobal('localStorage', localStorage);
    await initTavernSettingsBridge();
    const store = getConfigStorage();

    expect(migrateKeyToTavernStorageIfNeeded('legacy-key')).toBe(false);
    expect(localStorage.data.get('legacy-key')).toBe('legacy-value');

    expect(migrateKeyToTavernStorageIfNeeded('legacy-key', { allowLegacyMigration: true })).toBe(true);
    expect(store.getItem('legacy-key')).toBe('legacy-value');
    expect(localStorage.data.has('legacy-key')).toBe(false);
    const ns = (extensionSettings[TAVERN_SETTINGS_ROOT_KEY] as Record<string, Record<string, unknown>>)[
      TAVERN_SETTINGS_NAMESPACE
    ];
    expect(ns['legacy-key']).toBe('legacy-value');

    localStorage.data.set('legacy-key', 'other');
    expect(migrateKeyToTavernStorageIfNeeded('legacy-key', { allowLegacyMigration: true })).toBe(false);
    expect(store.getItem('legacy-key')).toBe('legacy-value');
  });

  it('tracks the pending settings reload flag', () => {
    expect(isPendingSettingsReloadFromIdb()).toBe(false);
    setPendingSettingsReloadFromIdb(true);
    expect(isPendingSettingsReloadFromIdb()).toBe(true);
    resetTavernStorageForTests();
    expect(isPendingSettingsReloadFromIdb()).toBe(false);
  });
});

// ── IDB temporary import storage ────────────────────────────────────────────

describe('idb-temp', () => {
  it('round-trips temporary import payloads through IndexedDB', async () => {
    const factory = installFakeIndexedDb();
    const payload = { chunk: [1, 2, 3], cursor: 4 };
    await saveTempImport('import-1', payload);
    const stored = factory.databases.get('shujuku_v120_importTemp_v1')?.stores.get('kv');
    expect(stored?.get('import-1')).toEqual(payload);

    resetImportTempForTests();
    expect(await loadTempImport('import-1')).toEqual(payload);

    await clearTempImport('import-1');
    resetImportTempForTests();
    expect(await loadTempImport('import-1')).toBeNull();
    expect(await loadTempImport('never-saved')).toBeNull();
  });

  it('falls back to an in-memory map when IndexedDB is unavailable', async () => {
    expect(isIndexedDbAvailable()).toBe(false);
    await saveTempImport('mem-key', { ok: true });
    expect(await loadTempImport('mem-key')).toEqual({ ok: true });
    await clearTempImport('mem-key');
    expect(await loadTempImport('mem-key')).toBeNull();
  });

  it('falls back to memory on IndexedDB failure and retries opening later', async () => {
    const factory = installFakeIndexedDb();
    factory.failOpen = true;
    await saveTempImport('fallback', 'value');
    expect(await loadTempImport('fallback')).toBe('value');

    factory.failOpen = false;
    await saveTempImport('persisted', 'idb-value');
    resetImportTempForTests();
    expect(await loadTempImport('persisted')).toBe('idb-value');
    expect(await loadTempImport('fallback')).toBeNull();
  });
});

// ── Isolation repository ────────────────────────────────────────────────────

describe('isolation-repo', () => {
  it('normalizes codes and rejects reserved profiles', () => {
    expect(normalizeIsolationKey('  隔离A  ')).toBe('隔离A');
    expect(normalizeIsolationKey(123)).toBe('');

    expect(validateIsolationCode('')).toEqual({ ok: true, code: '' });
    expect(validateIsolationCode('  隔离A ')).toEqual({ ok: true, code: '隔离A' });
    const lowerDefault = validateIsolationCode(' default ');
    expect(lowerDefault.ok).toBe(false);
    expect(lowerDefault.reason).toBe('reserved');
    expect(lowerDefault.message).toBe(RESERVED_ISOLATION_CODE_MESSAGE);
    expect(validateIsolationCode('DEFAULT').ok).toBe(false);
    expect(validateIsolationCode('__default__').ok).toBe(false);
  });

  it('resolves the current isolation key from runtime settings and profile codes', () => {
    expect(getCurrentIsolationKey({ dataIsolationEnabled: true, dataIsolationCode: ' 隔离A ' })).toBe('隔离A');
    expect(getCurrentIsolationKey({ dataIsolationEnabled: false, dataIsolationCode: '隔离A' })).toBe('');
    expect(getCurrentIsolationKey(null)).toBe('');
    expect(resolveIsolationConfig({ dataIsolationEnabled: true, dataIsolationCode: 'A' })).toEqual({
      enabled: true,
      code: 'A',
      key: 'A',
    });
    expect(resolveIsolationConfigForCode(' B ')).toEqual({ enabled: true, code: 'B', key: 'B' });
    expect(resolveIsolationConfigForCode('')).toEqual({ enabled: false, code: '', key: '' });
  });

  it('normalizes and updates isolation history deterministically', () => {
    expect(normalizeIsolationHistory([' b ', 'a', 'b', '', 3, null, 'c'])).toEqual(['b', 'a', 'c']);
    const many = Array.from({ length: 25 }, (_, index) => `code-${index}`);
    const capped = normalizeIsolationHistory(many);
    expect(capped).toHaveLength(20);
    expect(capped[0]).toBe('code-0');
    expect(capped[19]).toBe('code-19');
    expect(normalizeIsolationHistory(many, 3)).toEqual(['code-0', 'code-1', 'code-2']);
    expect(normalizeIsolationHistory(many, 0)).toEqual([]);
    expect(normalizeIsolationHistory(many, Number.NaN)).toHaveLength(20);

    expect(addIsolationHistoryCode(['a', 'b', 'c'], ' b ')).toEqual(['b', 'a', 'c']);
    expect(addIsolationHistoryCode(['a', 'b'], '')).toEqual(['a', 'b']);
    const full = Array.from({ length: 20 }, (_, index) => `old-${index}`);
    const next = addIsolationHistoryCode(full, 'newest');
    expect(next).toHaveLength(20);
    expect(next[0]).toBe('newest');
    expect(next).not.toContain('old-19');
  });

  it('matches and writes legacy message isolation identity', () => {
    const disabled = { enabled: false, code: '', key: '' };
    const enabled = { enabled: true, code: '隔离A', key: '隔离A' };

    expect(isLegacyMessageForIsolation({}, disabled)).toBe(true);
    expect(isLegacyMessageForIsolation({ TavernDB_ACU_Identity: 'x' }, disabled)).toBe(false);
    expect(isLegacyMessageForIsolation({ TavernDB_ACU_Identity: '隔离A' }, enabled)).toBe(true);
    expect(isLegacyMessageForIsolation({}, enabled)).toBe(false);
    expect(isLegacyMessageForIsolation({ TavernDB_ACU_Identity: '隔离A' }, {
      dataIsolationEnabled: true,
      dataIsolationCode: ' 隔离A ',
    })).toBe(true);

    const message: Record<string, unknown> = { mes: 'hi' };
    writeMessageIsolationIdentity(message, enabled);
    expect(message.TavernDB_ACU_Identity).toBe('隔离A');
    writeMessageIsolationIdentity(message, disabled);
    expect('TavernDB_ACU_Identity' in message).toBe(false);
    expect(message.mes).toBe('hi');
  });

  it('resolves character scope keys from host context', () => {
    expect(resolveCharacterScope({ groupId: 'group-1' })).toEqual({
      key: 'group:group-1',
      reliable: true,
    });
    expect(resolveCharacterScope({
      groupId: null,
      characters: [{ avatar: 'alice.png', name: 'Alice' }],
      characterId: 0,
    })).toEqual({ key: 'char:alice.png', reliable: true });
    expect(resolveCharacterScope({
      characters: [{ name: 'Bob' }],
      this_chid: 0,
    })).toEqual({ key: 'charname:Bob', reliable: true });
    expect(resolveCharacterScope({ chatId: 'chat-1' })).toEqual({ key: 'chat-1', reliable: false });
    expect(resolveCharacterScope({
      chatId: 'chat-1',
      getCurrentChatId: () => 'chat-live',
    })).toEqual({ key: 'chat-live', reliable: false });
    expect(resolveCharacterScope({
      chatId: 'chat-1',
      getCurrentChatId: () => '',
    })).toEqual({ key: 'chat-1', reliable: false });
    expect(resolveCharacterScope({ groupId: 'null', chatId: 'undefined' })).toEqual({
      key: CHARACTER_SCOPE_DEFAULT_KEY,
      reliable: false,
    });
    expect(resolveCharacterScope({})).toEqual({ key: CHARACTER_SCOPE_DEFAULT_KEY, reliable: false });
  });

  it('reads the current character scope from global SillyTavern context', () => {
    setGlobal('SillyTavern', {
      getContext: () => ({
        characters: [{ avatar: 'hero.png' }],
        characterId: 0,
      }),
    });
    expect(getCurrentCharacterScopeKey()).toBe('char:hero.png');
  });
});

// ── Configuration storage ───────────────────────────────────────────────────

describe('config-storage — global metadata', () => {
  it('builds the exact default global metadata record', () => {
    expect(buildDefaultGlobalMeta()).toEqual({
      version: 1,
      activeIsolationCode: '',
      isolationCodeList: [],
      migratedLegacySingleStore: false,
      summaryVectorIndexModeGlobal: false,
      plotEnabledGlobal: true,
      vectorMemoryConfigGlobal: null,
    });
  });

  it('loads defaults when missing and round-trips through shujuku_v120_globalMeta_v1', () => {
    expect(loadGlobalMeta()).toEqual(buildDefaultGlobalMeta());
    const meta = makeMeta({
      activeIsolationCode: ' 隔离A ',
      isolationCodeList: ['隔离A', 'B'],
      summaryVectorIndexModeGlobal: true,
      plotEnabledGlobal: false,
      vectorMemoryConfigGlobal: { enabled: true } as never,
    });
    expect(saveGlobalMeta(meta)).toBe(true);
    const raw = getConfigStorage().getItem('shujuku_v120_globalMeta_v1');
    expect(raw).toBeTruthy();
    const loaded = loadGlobalMeta();
    expect(loaded.activeIsolationCode).toBe('隔离A');
    expect(loaded.isolationCodeList).toEqual(['隔离A', 'B']);
    expect(loaded.summaryVectorIndexModeGlobal).toBe(true);
    expect(loaded.plotEnabledGlobal).toBe(false);
    expect(loaded.vectorMemoryConfigGlobal).toEqual({ enabled: true });
  });

  it('normalizes active code and history on load', () => {
    const store = getConfigStorage();
    store.setItem(
      GLOBAL_META_KEY,
      JSON.stringify({
        activeIsolationCode: ' 激活 ',
        isolationCodeList: [' b ', 'a', 'b', '', 'c', 5],
        migratedLegacySingleStore: true,
      }),
    );
    const meta = loadGlobalMeta();
    expect(meta.activeIsolationCode).toBe('激活');
    expect(meta.isolationCodeList).toEqual(['b', 'a', 'c']);
    expect(meta.migratedLegacySingleStore).toBe(true);
    expect(meta.plotEnabledGlobal).toBe(true);
  });

  it('backs up unreadable metadata before degrading to defaults', () => {
    const store = getConfigStorage();
    const corrupt = '{not-json';
    store.setItem(GLOBAL_META_KEY, corrupt);
    expect(loadGlobalMeta()).toEqual(buildDefaultGlobalMeta());
    expect(store.getItem(getConfigBackupKey(GLOBAL_META_KEY))).toBe(corrupt);

    store.setItem(GLOBAL_META_KEY, '[]');
    const second = loadGlobalMeta();
    expect(second).toEqual(buildDefaultGlobalMeta());
    expect(store.getItem(getConfigBackupKey(GLOBAL_META_KEY))).toBe('[]');
  });
});

describe('config-storage — profile settings and templates', () => {
  it('sanitizes global-only fields without mutating the input', () => {
    const settings = makeSettings();
    const sanitized = sanitizeSettingsForProfileSave(settings);
    expect(sanitized.dataIsolationHistory).toBeUndefined();
    expect(sanitized.dataIsolationEnabled).toBeUndefined();
    expect(sanitized.vectorMemoryConfig).toBeUndefined();
    expect(sanitized.autoUpdateThreshold).toBe(3);
    expect(settings.dataIsolationHistory).toEqual(['legacy-history']);
    expect(settings.dataIsolationEnabled).toBe(true);
    expect(settings.vectorMemoryConfig).toEqual({ enabled: true, topK: 5 });
  });

  it('persists settings to the exact profile key with stamped isolation code', () => {
    const settings = makeSettings({
      characterSettings: { 'char:a': { worldbookConfig: { source: 'manual' } } },
      plotWorldbookConfigByCharacter: { 'char:a': { source: 'manual', manualSelection: ['wb'] } },
    });
    expect(persistSettingsToStorage(settings, ' 隔离 A ')).toBe(true);
    const key = 'shujuku_v120_profile_v1__%E9%9A%94%E7%A6%BB%20A__settings';
    expect(key).toBe(getProfileSettingsKey('隔离 A'));
    const raw = getConfigStorage().getItem(key);
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!);
    expect(parsed.dataIsolationCode).toBe('隔离 A');
    expect(parsed.dataIsolationHistory).toBeUndefined();
    expect(parsed.dataIsolationEnabled).toBeUndefined();
    expect(parsed.vectorMemoryConfig).toBeUndefined();
    expect(parsed.characterSettings['char:a'].worldbookConfig.source).toBe('manual');
    expect(parsed.plotWorldbookConfigByCharacter['char:a'].manualSelection).toEqual(['wb']);
    expect(settings.dataIsolationHistory).toEqual(['legacy-history']);

    expect(persistSettingsToStorage(null)).toBe(false);
  });

  it('falls back to settings.dataIsolationCode when no explicit code is supplied', () => {
    const settings = makeSettings({ dataIsolationCode: ' 自动 ' });
    expect(persistSettingsToStorage(settings)).toBe(true);
    expect(getConfigStorage().getItem(getProfileSettingsKey('自动'))).toBeTruthy();
  });

  it('reads settings, backs up corrupt JSON, and writes raw profile settings', () => {
    expect(writeProfileSettings('P', { autoUpdateThreshold: 7 })).toBe(true);
    expect(readProfileSettings('P')).toEqual({ autoUpdateThreshold: 7 });

    const store = getConfigStorage();
    store.setItem(getProfileSettingsKey('P'), '{broken');
    expect(readProfileSettings('P')).toBeNull();
    expect(store.getItem(getProfileSettingsBackupKey('P'))).toBe('{broken');

    backupProfileSettingsRawBeforeDegradation('P', 'manual');
    expect(store.getItem(getProfileSettingsBackupKey('P'))).toBe('{broken');
  });

  it('reads, writes, and backs up profile templates', () => {
    expect(readProfileTemplate('P')).toBeNull();
    expect(writeProfileTemplate('P', '{"mate":{},"sheet_a":{}}')).toBe(true);
    expect(readProfileTemplate('P')).toBe('{"mate":{},"sheet_a":{}}');

    const store = getConfigStorage();
    store.setItem(getProfileTemplateKey('P'), '   ');
    expect(readProfileTemplate('P')).toBeNull();

    store.setItem(getProfileTemplateKey('P'), 'bad-template');
    backupProfileTemplateRawBeforeDegradation('P', 'format_invalid');
    expect(store.getItem(getProfileTemplateBackupKey('P'))).toBe('bad-template');
    expect(store.getItem(getConfigBackupKey(getProfileTemplateKey('P')))).toBe('bad-template');
  });

  it('loads defaults merged with stored settings, forcing profile identity', () => {
    const defaults = makeSettings({
      apiConfig: {
        url: 'https://default.local/v1',
        apiKey: 'default-key',
        model: 'default-model',
        max_tokens: 1000,
        temperature: 0.7,
        customApiFormat: 'openai_compat',
        promptPostProcessing: 'strict',
      },
    });
    writeProfileSettings('P', {
      apiConfig: { model: 'stored-model' },
      autoUpdateThreshold: 9,
    });

    const loaded = loadProfileSettings(' P ', defaults, { characterScopeKey: 'char:a' });
    expect(loaded.dataIsolationCode).toBe('P');
    expect(loaded.dataIsolationEnabled).toBe(true);
    expect(loaded.autoUpdateThreshold).toBe(9);
    expect(loaded.apiConfig.url).toBe('https://default.local/v1');
    expect(loaded.apiConfig.model).toBe('stored-model');
    expect(loaded.characterSettings).toEqual({});
    expect(defaults.autoUpdateThreshold).toBe(3);

    const fallback = loadProfileSettings('missing', defaults, { characterScopeKey: 'char:a' });
    expect(fallback.autoUpdateThreshold).toBe(3);
    expect(fallback.apiConfig.model).toBe('default-model');

    const defaultProfile = loadProfileSettings('', defaults, { characterScopeKey: 'char:a' });
    expect(defaultProfile.dataIsolationCode).toBe('');
    expect(defaultProfile.dataIsolationEnabled).toBe(false);
  });

  it('migrates legacy top-level worldbookConfig into characterSettings', () => {
    writeProfileSettings('P', {
      worldbookConfig: { source: 'manual', manualSelection: ['book-a'] },
      characterSettings: {
        'char:existing': { worldbookConfig: { source: 'character' } },
      },
    });
    const defaults = makeSettings();
    const loaded = loadProfileSettings('P', defaults, { characterScopeKey: 'char:new' });
    expect('worldbookConfig' in (loaded as unknown as Record<string, unknown>)).toBe(false);
    expect(loaded.characterSettings['char:new']).toEqual({
      worldbookConfig: { source: 'manual', manualSelection: ['book-a'] },
    });
    expect(loaded.characterSettings['char:existing']).toEqual({
      worldbookConfig: { source: 'character' },
    });

    const direct = makeSettings({
      worldbookConfig: { source: 'manual', manualSelection: ['x'] },
    });
    expect(migrateLegacyCharacterSettings(direct, 'char:scope')).toBe(true);
    expect(getCharacterSettingsOverride(direct, 'char:scope')?.worldbookConfig.source).toBe('manual');
    expect(migrateLegacyCharacterSettings(direct, 'char:scope')).toBe(false);

    setCharacterSettingsOverride(direct, 'char:other', {
      worldbookConfig: { source: 'character' } as never,
    });
    expect(getCharacterSettingsOverride(direct, 'char:other')).toBeTruthy();
    expect(getCharacterSettingsOverride(direct, 'missing')).toBeNull();
  });

  it('loads the active profile from global metadata', () => {
    saveGlobalMeta(makeMeta({ activeIsolationCode: 'Active' }));
    writeProfileSettings('Active', { autoUpdateThreshold: 42 });
    const loaded = loadActiveProfileSettings(makeSettings(), { characterScopeKey: 'char:a' });
    expect(loaded.dataIsolationCode).toBe('Active');
    expect(loaded.dataIsolationEnabled).toBe(true);
    expect(loaded.autoUpdateThreshold).toBe(42);
  });

  it('migrates the legacy single-store settings/template once', async () => {
    const save = vi.fn();
    const { extensionSettings } = installHost({ save });
    await initTavernSettingsBridge();
    const store = getConfigStorage();
    store.setItem(
      ALL_SETTINGS_KEY,
      JSON.stringify({
        dataIsolationCode: '旧标识',
        autoUpdateThreshold: 5,
        dataIsolationHistory: ['旧标识', 'other'],
        vectorMemoryConfig: { enabled: true },
      }),
    );
    store.setItem(CUSTOM_TEMPLATE_KEY, '{"mate":{},"sheet_legacy":{}}');
    save.mockClear();

    const result = migrateLegacySingleStore();
    expect(result.migrated).toBe(true);
    expect(result.meta.migratedLegacySingleStore).toBe(true);
    expect(result.meta.activeIsolationCode).toBe('旧标识');
    expect(result.meta.isolationCodeList).toEqual(['旧标识', 'other']);

    const migratedSettings = readProfileSettings('旧标识');
    expect(migratedSettings?.autoUpdateThreshold).toBe(5);
    expect(migratedSettings?.dataIsolationCode).toBe('旧标识');
    expect(migratedSettings?.vectorMemoryConfig).toBeUndefined();
    expect(readProfileTemplate('旧标识')).toBe('{"mate":{},"sheet_legacy":{}}');
    expect(store.getItem(ALL_SETTINGS_KEY)).toBeNull();
    expect(store.getItem(CUSTOM_TEMPLATE_KEY)).toBeNull();

    const namespace = (extensionSettings[TAVERN_SETTINGS_ROOT_KEY] as Record<string, Record<string, unknown>>)[
      TAVERN_SETTINGS_NAMESPACE
    ];
    expect(namespace[GLOBAL_META_KEY]).toBeTruthy();
    expect(loadGlobalMeta().migratedLegacySingleStore).toBe(true);

    const again = migrateLegacySingleStore();
    expect(again.migrated).toBe(false);
  });

  it('keeps legacy keys when migration cannot confirm persistence', async () => {
    const save = vi.fn();
    installHost({ save });
    await initTavernSettingsBridge();
    const store = getConfigStorage();
    store.setItem(
      ALL_SETTINGS_KEY,
      JSON.stringify({ dataIsolationCode: 'X', autoUpdateThreshold: 1 }),
    );
    save.mockClear();
    save.mockReturnValueOnce(false);

    const result = migrateLegacySingleStore();
    expect(result.migrated).toBe(false);
    expect(result.meta.migratedLegacySingleStore).toBe(false);
    expect(store.getItem(ALL_SETTINGS_KEY)).toBeTruthy();
    expect(readProfileSettings('X')).toBeNull();
  });
});

// ── Profile repository ──────────────────────────────────────────────────────

describe('profile-repo', () => {
  it('lists profiles from global metadata with default and active flags', () => {
    saveGlobalMeta(makeMeta({
      activeIsolationCode: 'A',
      isolationCodeList: ['B', 'A', 'B', ''],
    }));
    const profiles = listProfiles();
    expect(profiles.map((profile) => profile.code)).toEqual(['', 'B', 'A']);
    expect(profiles[0]).toMatchObject({
      code: '',
      slot: '__default__',
      isDefault: true,
      active: false,
      displayName: '默认',
    });
    expect(profiles[2]).toMatchObject({
      code: 'A',
      slot: 'A',
      isDefault: false,
      active: true,
      displayName: 'A',
    });

    const withMissingActive = listProfiles(makeMeta({
      activeIsolationCode: 'Z',
      isolationCodeList: ['B'],
    }));
    expect(withMissingActive.map((profile) => profile.code)).toEqual(['', 'B', 'Z']);
    expect(withMissingActive[2].active).toBe(true);

    const empty = listProfiles(buildDefaultGlobalMeta());
    expect(empty).toHaveLength(1);
    expect(empty[0].active).toBe(true);
  });

  it('saves, reads, activates, and template-deletes a profile', () => {
    const settings = makeSettings({
      characterSettings: { 'char:a': { worldbookConfig: { source: 'manual' } } },
    });
    expect(saveProfile(' 隔离A ', {
      settings,
      template: '{"mate":{},"sheet_x":{}}',
    }, { activate: true })).toBe(true);

    const meta = loadGlobalMeta();
    expect(meta.activeIsolationCode).toBe('隔离A');
    expect(meta.isolationCodeList[0]).toBe('隔离A');

    const snapshot = getProfile('隔离A');
    expect(snapshot?.metadata.slot).toBe(encodeURIComponent('隔离A'));
    expect(snapshot?.settings?.dataIsolationCode).toBe('隔离A');
    expect(snapshot?.settings?.characterSettings?.['char:a']).toBeTruthy();
    expect(snapshot?.settings?.dataIsolationHistory).toBeUndefined();
    expect(snapshot?.template).toBe('{"mate":{},"sheet_x":{}}');

    expect(saveProfile('隔离A', { template: null })).toBe(true);
    expect(readProfileTemplate('隔离A')).toBeNull();
    expect(readProfileSettings('隔离A')).toBeTruthy();

    expect(saveProfile('隔离A', { template: 'v2' })).toBe(true);
    expect(readProfileTemplate('隔离A')).toBe('v2');
  });

  it('rejects reserved profile codes on save and get', () => {
    expect(saveProfile('default', { settings: makeSettings() })).toBe(false);
    expect(saveProfile('__default__', { settings: makeSettings() })).toBe(false);
    expect(getProfile('default')).toBeNull();
    expect(getProfile('__default__')).toBeNull();
    expect(loadGlobalMeta().isolationCodeList).toEqual([]);
  });

  it('returns null for unknown profiles and a snapshot for the default profile', () => {
    expect(getProfile('Unknown')).toBeNull();
    const defaultProfile = getProfile('');
    expect(defaultProfile).not.toBeNull();
    expect(defaultProfile?.metadata.isDefault).toBe(true);
    expect(defaultProfile?.metadata.active).toBe(true);
    expect(defaultProfile?.settings).toBeNull();
    expect(defaultProfile?.template).toBeNull();
  });

  it('rolls back settings when saving the template fails', async () => {
    const save = vi.fn();
    installHost({ save });
    await initTavernSettingsBridge();

    save.mockReturnValueOnce(undefined).mockReturnValueOnce(false);
    expect(saveProfile('Broken', {
      settings: makeSettings(),
      template: '{"sheet":{}}',
    })).toBe(false);
    expect(readProfileSettings('Broken')).toBeNull();
    expect(readProfileTemplate('Broken')).toBeNull();
    expect(loadGlobalMeta().isolationCodeList).toEqual([]);
  });

  it('renames a profile and updates keys, payload code, history, and active code', () => {
    saveProfile('Old', { settings: makeSettings({ autoUpdateThreshold: 11 }), template: 'tpl-old' });
    expect(setActiveProfileCode('Old')).toBe(true);
    expect(getActiveProfileCode()).toBe('Old');

    expect(renameProfile(' Old ', ' New ')).toBe(true);
    expect(getConfigStorage().getItem(getProfileSettingsKey('Old'))).toBeNull();
    expect(getConfigStorage().getItem(getProfileTemplateKey('Old'))).toBeNull();
    const moved = readProfileSettings('New');
    expect(moved?.dataIsolationCode).toBe('New');
    expect(moved?.autoUpdateThreshold).toBe(11);
    expect(readProfileTemplate('New')).toBe('tpl-old');
    expect(loadGlobalMeta().activeIsolationCode).toBe('New');
    expect(loadGlobalMeta().isolationCodeList).toEqual(['New']);
    expect(getActiveProfileSettingsKey()).toBe(getProfileSettingsKey('New'));
  });

  it('rejects invalid renames and overwrites only when requested', () => {
    expect(renameProfile('Missing', 'New')).toBe(false);
    expect(renameProfile('', 'New')).toBe(false);
    saveProfile('Src', { settings: makeSettings() });
    saveProfile('Dest', { settings: makeSettings({ autoUpdateThreshold: 2 }), template: 'dest-tpl' });

    expect(renameProfile('Src', 'Dest')).toBe(false);
    expect(renameProfile('Src', 'default')).toBe(false);
    expect(renameProfile('Src', '__default__')).toBe(false);

    expect(renameProfile('Src', 'Dest', { overwrite: true })).toBe(true);
    expect(readProfileSettings('Src')).toBeNull();
    expect(readProfileSettings('Dest')?.dataIsolationCode).toBe('Dest');
    expect(readProfileTemplate('Dest')).toBeNull();
    expect(loadGlobalMeta().isolationCodeList).toContain('Dest');
    expect(loadGlobalMeta().isolationCodeList).not.toContain('Src');
  });

  it('rolls back destination writes when renaming cannot clean up the source', async () => {
    const save = vi.fn();
    installHost({ save });
    await initTavernSettingsBridge();
    saveProfile('Src', { settings: makeSettings() });
    save.mockClear();

    // Destination settings write succeeds, then removing the old settings key fails.
    save.mockReturnValueOnce(undefined).mockReturnValueOnce(false);
    expect(renameProfile('Src', 'Dst')).toBe(false);
    expect(readProfileSettings('Src')).toBeTruthy();
    expect(getConfigStorage().getItem(getProfileSettingsKey('Dst'))).toBeNull();
    expect(loadGlobalMeta().isolationCodeList).toEqual(['Src']);
  });

  it('registers the new code when renaming a legacy raw-only profile', () => {
    writeProfileSettings('RawOnly', { autoUpdateThreshold: 6 });
    expect(renameProfile('RawOnly', 'Renamed')).toBe(true);
    expect(readProfileSettings('Renamed')?.autoUpdateThreshold).toBe(6);
    expect(loadGlobalMeta().isolationCodeList).toContain('Renamed');
  });

  it('deletes profiles, clears history, and resets an active deletion to default', () => {
    saveProfile('A', { settings: makeSettings(), template: 'a' });
    saveProfile('B', { settings: makeSettings(), template: 'b' });
    setActiveProfileCode('B');

    expect(deleteProfile('A')).toBe(true);
    expect(readProfileSettings('A')).toBeNull();
    expect(readProfileTemplate('A')).toBeNull();
    expect(loadGlobalMeta().isolationCodeList).toEqual(['B']);
    expect(getActiveProfileCode()).toBe('B');

    expect(deleteProfile('B')).toBe(true);
    expect(readProfileSettings('B')).toBeNull();
    expect(loadGlobalMeta().isolationCodeList).toEqual([]);
    expect(getActiveProfileCode()).toBe('');

    expect(deleteProfile('')).toBe(false);
    expect(deleteProfile('Missing')).toBe(false);
    expect(deleteProfile('default')).toBe(false);
  });

  it('rolls back deleted keys when metadata save fails', async () => {
    const save = vi.fn();
    installHost({ save });
    await initTavernSettingsBridge();
    saveProfile('A', { settings: makeSettings() });
    save.mockClear();

    // Key removal succeeds, then saving global metadata fails.
    save.mockReturnValueOnce(undefined).mockReturnValueOnce(false);
    expect(deleteProfile('A')).toBe(false);
    expect(readProfileSettings('A')).toBeTruthy();
    expect(loadGlobalMeta().isolationCodeList).toContain('A');
  });

  it('manages the active profile code and rejects reserved codes', () => {
    expect(getActiveProfileCode()).toBe('');
    expect(setActiveProfileCode(' B ')).toBe(true);
    expect(getActiveProfileCode()).toBe('B');
    expect(loadGlobalMeta().isolationCodeList).toEqual(['B']);
    expect(getActiveProfileSettingsKey()).toBe(getProfileSettingsKey('B'));

    saveProfile('B', { settings: makeSettings() });
    expect(getActiveProfile()?.settings?.dataIsolationCode).toBe('B');

    expect(setActiveProfileCode('')).toBe(true);
    expect(getActiveProfileCode()).toBe('');
    expect(loadGlobalMeta().isolationCodeList).toEqual(['B']);

    expect(setActiveProfileCode('default')).toBe(false);
    expect(setActiveProfileCode('__default__')).toBe(false);
    expect(getActiveProfileCode()).toBe('');
  });

  it('switches profiles by saving current settings, updating active code, and loading target', () => {
    const defaults = makeSettings();
    saveProfile('A', { settings: makeSettings({ autoUpdateThreshold: 10 }) }, { activate: true });
    const currentA = loadActiveProfileSettings(defaults, { characterScopeKey: 'char:a' });
    expect(currentA.autoUpdateThreshold).toBe(10);
    currentA.autoUpdateThreshold = 77;
    saveProfile('B', { settings: makeSettings({ autoUpdateThreshold: 20 }) });

    const toB = switchProfile(currentA, ' B ', defaults, { characterScopeKey: 'char:a' });
    expect(toB.ok).toBe(true);
    expect(toB.code).toBe('B');
    expect(toB.settings?.autoUpdateThreshold).toBe(20);
    expect(getActiveProfileCode()).toBe('B');
    expect(readProfileSettings('A')?.autoUpdateThreshold).toBe(77);

    const toA = switchProfile(toB.settings, 'A', defaults, { characterScopeKey: 'char:a' });
    expect(toA.ok).toBe(true);
    expect(toA.settings?.autoUpdateThreshold).toBe(77);
    expect(readProfileSettings('B')?.autoUpdateThreshold).toBe(20);
    expect(getActiveProfileCode()).toBe('A');

    expect(switchProfile(toA.settings, 'default', defaults).ok).toBe(false);
    expect(getActiveProfileCode()).toBe('A');
  });
});

// ── Shared read order integration ───────────────────────────────────────────

describe('config storage read order', () => {
  it('prefers host settings, then the IDB cache, then permitted localStorage', async () => {
    const localStorage = createFakeLocalStorage();
    localStorage.data.set('local-only', 'local-value');
    localStorage.data.set('cached-only', 'stale-local');
    setGlobal('localStorage', localStorage);
    setGlobal('indexedDB', installFakeIndexedDb());

    await setCachedConfigValue('cached-only', 'cache-value');
    await flushConfigIdbMirror();
    const host = installHost();
    await initTavernSettingsBridge();
    host.extensionSettings[TAVERN_SETTINGS_ROOT_KEY] = {
      [TAVERN_SETTINGS_NAMESPACE]: { 'host-only': 'host-value' },
    };

    const store = getConfigStorage({ allowBrowserLocalStorage: true });
    expect(store.getItem('host-only')).toBe('host-value');
    expect(store.getItem('cached-only')).toBe('cache-value');
    expect(store.getItem('local-only')).toBe('local-value');
  });
});
