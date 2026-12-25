import { describe, expect, it, vi } from 'vitest';
import {
  LEGACY_SETTINGS_NAMESPACE,
  SettingsStorageBridge,
  TauriTavernHostGateway,
  VNEXT_SETTINGS_NAMESPACE,
} from '../../../src/infra/host';

interface FakeIdbHarness {
  factory: IDBFactory;
  data: Map<string, unknown>;
}

function createFakeIndexedDb(): FakeIdbHarness {
  const data = new Map<string, unknown>();
  const storeNames = new Set<string>();

  const makeRequest = <T>(executor: () => T): IDBRequest<T> => {
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      onsuccess: null as ((ev: Event) => unknown) | null,
      onerror: null as ((ev: Event) => unknown) | null,
    };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.(new Event('success'));
      } catch (err) {
        req.error = err as DOMException;
        req.onerror?.(new Event('error'));
      }
    });
    return req as unknown as IDBRequest<T>;
  };

  const fakeDb = {
    objectStoreNames: {
      contains: (name: string) => storeNames.has(name),
    },
    createObjectStore: (name: string) => {
      storeNames.add(name);
      return {};
    },
    onversionchange: null as ((ev: Event) => unknown) | null,
    close: vi.fn(),
    transaction: () => ({
      objectStore: () => ({
        get: (key: string) => makeRequest(() => data.get(key)),
        put: (value: unknown, key: string) =>
          makeRequest(() => {
            data.set(key, value);
            return key;
          }),
      }),
    }),
  };

  const factory = {
    open: () => {
      const req = {
        result: fakeDb,
        error: null as DOMException | null,
        onupgradeneeded: null as ((ev: Event) => unknown) | null,
        onsuccess: null as ((ev: Event) => unknown) | null,
        onerror: null as ((ev: Event) => unknown) | null,
      };
      queueMicrotask(() => {
        if (storeNames.size === 0) {
          req.onupgradeneeded?.(new Event('upgradeneeded'));
        }
        req.onsuccess?.(new Event('success'));
      });
      return req;
    },
  } as unknown as IDBFactory;

  return { factory, data };
}

function createHost(extensionSettings: Record<string, unknown> | null) {
  const saveSettingsDebounced = vi.fn();
  const win = {
    SillyTavern: {
      getContext: () => ({
        extensionSettings,
        saveSettingsDebounced,
      }),
    },
  };
  return {
    host: new TauriTavernHostGateway({ getWindow: () => win }),
    saveSettingsDebounced,
  };
}

describe('SettingsStorageBridge', () => {
  it('exposes the exact expected namespace constants', () => {
    expect(VNEXT_SETTINGS_NAMESPACE).toBe('udb_v3_settings');
    expect(LEGACY_SETTINGS_NAMESPACE).toBe('shujuku_v120__userscript_settings_v1');
  });

  it('reads and writes vnext settings under extensionSettings[VNEXT_SETTINGS_NAMESPACE]', async () => {
    const ext: Record<string, unknown> = {};
    const { host, saveSettingsDebounced } = createHost(ext);
    const idb = createFakeIndexedDb();
    const bridge = new SettingsStorageBridge({ host, indexedDb: idb.factory });

    expect(await bridge.hasVnextSettings()).toBe(false);
    expect(await bridge.readVnextSettings()).toBeNull();

    const payload = { version: 3, theme: 'light', nested: { enabled: true } };
    expect(await bridge.writeVnextSettings(payload)).toBe(true);
    expect(ext[VNEXT_SETTINGS_NAMESPACE]).toEqual(payload);
    expect(saveSettingsDebounced).toHaveBeenCalledTimes(1);
    expect(idb.data.get(VNEXT_SETTINGS_NAMESPACE)).toEqual(payload);

    expect(await bridge.hasVnextSettings()).toBe(true);
    expect(await bridge.readVnextSettings<typeof payload>()).toEqual(payload);
    bridge.dispose();
  });

  it('does not leak stale IndexedDB values when extensionSettings is available and empty', async () => {
    const ext: Record<string, unknown> = {};
    const { host } = createHost(ext);
    const idb = createFakeIndexedDb();
    idb.data.set(VNEXT_SETTINGS_NAMESPACE, { stale: true });
    const bridge = new SettingsStorageBridge({ host, indexedDb: idb.factory });

    expect(await bridge.readVnextSettings()).toBeNull();
    expect(await bridge.hasVnextSettings()).toBe(false);
    bridge.dispose();
  });

  it('falls back to IndexedDB when extensionSettings is unavailable', async () => {
    const { host } = createHost(null);
    const idb = createFakeIndexedDb();
    const bridge = new SettingsStorageBridge({ host, indexedDb: idb.factory });

    expect(await bridge.readVnextSettings()).toBeNull();
    expect(await bridge.writeVnextSettings({ fallback: true })).toBe(true);
    expect(await bridge.readVnextSettings<{ fallback: boolean }>()).toEqual({ fallback: true });
    expect(await bridge.hasVnextSettings()).toBe(true);
    bridge.dispose();
  });

  it('returns false on write when neither extensionSettings nor IndexedDB is available', async () => {
    const { host } = createHost(null);
    const bridge = new SettingsStorageBridge({ host });
    expect(await bridge.writeVnextSettings({ nope: true })).toBe(false);
    expect(await bridge.readVnextSettings()).toBeNull();
    expect(await bridge.hasVnextSettings()).toBe(false);
  });

  it('reads legacy settings strictly read-only and never modifies or deletes legacy namespace', async () => {
    const legacyOriginal = { oldKey: 'preserve-me', nested: { count: 42 } };
    const ext: Record<string, unknown> = {
      [LEGACY_SETTINGS_NAMESPACE]: legacyOriginal,
    };
    const { host } = createHost(ext);
    const bridge = new SettingsStorageBridge({ host });

    // Writing vnext settings must leave legacy namespace completely untouched
    expect(await bridge.writeVnextSettings({ vnext: true })).toBe(true);
    expect(ext[LEGACY_SETTINGS_NAMESPACE]).toBe(legacyOriginal);

    const read = await bridge.readLegacySettingsRaw();
    expect(read).toEqual(legacyOriginal);
    expect(read).not.toBe(legacyOriginal);

    // Mutating returned object must NOT affect host legacy settings
    read!['oldKey'] = 'mutated';
    (read!['nested'] as Record<string, unknown>)['count'] = 999;
    expect(legacyOriginal.oldKey).toBe('preserve-me');
    expect(legacyOriginal.nested.count).toBe(42);
  });

  it('reads historical nested __userscripts legacy container without creating or modifying it', async () => {
    const nestedLegacy = { legacyFlag: true };
    const extWithNested: Record<string, unknown> = {
      __userscripts: {
        [LEGACY_SETTINGS_NAMESPACE]: nestedLegacy,
      },
    };
    const { host: hostNested } = createHost(extWithNested);
    const bridgeNested = new SettingsStorageBridge({ host: hostNested });
    expect(await bridgeNested.readLegacySettingsRaw()).toEqual({ legacyFlag: true });

    const extEmpty: Record<string, unknown> = {};
    const { host: hostEmpty } = createHost(extEmpty);
    const bridgeEmpty = new SettingsStorageBridge({ host: hostEmpty });
    expect(await bridgeEmpty.readLegacySettingsRaw()).toBeNull();
    expect('__userscripts' in extEmpty).toBe(false);
    expect(LEGACY_SETTINGS_NAMESPACE in extEmpty).toBe(false);
  });
});
