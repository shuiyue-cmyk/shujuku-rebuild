// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_CALL_LOG_FALLBACK_MAX_JSON_CHARS,
  API_CALL_LOG_MAX_FIELD_CHARS,
  UiApiCallLogStore,
} from '../../../src/ui-bridge/api-call-log-store';

const ENTRIES_KEY = 'acu_api_call_log_entries';
const ENTRIES_KEY_V1 = 'acu_api_call_log_entries_v1';
const LIMIT_KEY_V1 = 'acu_api_call_log_persist_limit_v1';
const SECRET = 'sk-ant-api03-SUPERSECRET99999';

// ─── Minimal in-memory IndexedDB fake (only the surface the store uses) ────
class FakeRequest<T> {
  result!: T;
  error: Error | null = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onupgradeneeded: (() => void) | null = null;
  onblocked: (() => void) | null = null;
}

class FakeTransaction {
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  error: Error | null = null;
  constructor(private readonly db: FakeDatabase) {}
  objectStore(_name: string): FakeObjectStore {
    return new FakeObjectStore(this.db, this);
  }
  completeSoon(): void {
    queueMicrotask(() => this.oncomplete?.());
  }
}

class FakeObjectStore {
  constructor(
    private readonly db: FakeDatabase,
    private readonly tx: FakeTransaction,
  ) {}
  private succeed<T>(value: T, completeTx: boolean): FakeRequest<T> {
    const req = new FakeRequest<T>();
    req.result = value;
    queueMicrotask(() => {
      req.onsuccess?.();
      if (completeTx) this.tx.completeSoon();
    });
    return req;
  }
  get(key: string): FakeRequest<unknown> {
    const hit = this.db.data.get(key);
    return this.succeed(hit === undefined ? undefined : structuredClone(hit), false);
  }
  put(value: unknown, key: string): FakeRequest<unknown> {
    this.db.data.set(key, structuredClone(value));
    return this.succeed(key, true);
  }
  delete(key: string): FakeRequest<unknown> {
    this.db.data.delete(key);
    return this.succeed(undefined, true);
  }
}

class FakeDatabase {
  readonly data = new Map<string, unknown>();
  private stores = new Set<string>();
  readonly objectStoreNames = {
    contains: (name: string): boolean => this.stores.has(name),
  };
  createObjectStore(name: string): void {
    this.stores.add(name);
  }
  transaction(_name: string, _mode: string): FakeTransaction {
    return new FakeTransaction(this);
  }
}

class FakeIDBFactory {
  readonly db = new FakeDatabase();
  open(_name: string, _version?: number): FakeRequest<FakeDatabase> {
    const req = new FakeRequest<FakeDatabase>();
    req.result = this.db;
    queueMicrotask(() => {
      if (!this.db.objectStoreNames.contains('kv')) {
        req.onupgradeneeded?.();
      }
      req.onsuccess?.();
    });
    return req;
  }
}

function makeEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 7,
    startedAt: 1000,
    status: 'error',
    channel: 'tavern',
    kind: 'chat',
    source: '填表',
    model: 'm1',
    stream: false,
    method: 'POST',
    url: 'https://relay.example.com/v1',
    requestHeaders: [{ name: 'Authorization', value: `Bearer ${SECRET}` }],
    responseText: 'ok',
    ...overrides,
  };
}

const settle = async (): Promise<void> => {
  await new Promise(resolve => setTimeout(resolve, 30));
};

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

describe('UiApiCallLogStore IndexedDB persistence', () => {
  it('migrates legacy localStorage entries to IndexedDB, cleans legacy keys, and aborts stale pending entries', async () => {
    localStorage.setItem(ENTRIES_KEY, JSON.stringify([makeEntry({ status: 'pending', id: 11 })]));
    localStorage.setItem(LIMIT_KEY_V1, '20');
    const factory = new FakeIDBFactory();
    const store = new UiApiCallLogStore(50, { indexedDB: factory as unknown as IDBFactory });

    // Synchronous restore: pending from previous session becomes aborted, secrets masked.
    const restored = store.getEntries();
    expect(restored).toHaveLength(1);
    expect(restored[0]?.status).toBe('aborted');
    expect(restored[0]?.error).toBe('页面刷新或关闭时请求尚未完成');
    expect(JSON.stringify(restored)).not.toContain(SECRET);
    expect(store.getPersistLimit()).toBe(20);

    await settle();
    await store.flushPersistence();

    const idbEntries = factory.db.data.get('entries') as Array<Record<string, unknown>>;
    expect(Array.isArray(idbEntries)).toBe(true);
    expect(idbEntries).toHaveLength(1);
    expect(JSON.stringify(idbEntries)).not.toContain(SECRET);
    expect(localStorage.getItem(ENTRIES_KEY)).toBeNull();
    expect(localStorage.getItem(LIMIT_KEY_V1)).toBeNull();

    // A fresh store over the same DB sees the migrated entries.
    const store2 = new UiApiCallLogStore(50, { indexedDB: factory as unknown as IDBFactory });
    await vi.waitFor(() => {
      expect(store2.getEntries().length).toBeGreaterThan(0);
    });
    expect(store2.getEntries()[0]?.status).toBe('aborted');
  });

  it('removes the legacy entries key immediately when IDB already holds every entry (P2-14)', async () => {
    const entry = makeEntry({ id: 11, requestHeaders: [] });
    localStorage.setItem(ENTRIES_KEY, JSON.stringify([entry]));
    const factory = new FakeIDBFactory();
    factory.db.data.set('entries', [structuredClone(entry)]);
    const store = new UiApiCallLogStore(50, { indexedDB: factory as unknown as IDBFactory });

    // No flushPersistence call: the merge itself must drop the legacy key.
    await settle();
    expect(localStorage.getItem(ENTRIES_KEY)).toBeNull();
    expect(store.getEntries()).toHaveLength(1);
    expect(store.getEntries()[0]?.id).toBe(11);
  });

  it('keeps the legacy entries key when IDB lacks a local entry', async () => {
    const entry = makeEntry({ id: 12, requestHeaders: [] });
    localStorage.setItem(ENTRIES_KEY, JSON.stringify([entry]));
    const factory = new FakeIDBFactory();
    factory.db.data.set('entries', [makeEntry({ id: 99, requestHeaders: [] })]);
    const store = new UiApiCallLogStore(50, { indexedDB: factory as unknown as IDBFactory });

    await settle();
    expect(localStorage.getItem(ENTRIES_KEY)).not.toBeNull();
    expect(store.getEntries().map(e => e.id)).toContain(12);
  });

  it('does not rewrite requestBodyText solely for JSON reformatting (semantic compare)', async () => {
    const compressed = JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] });
    localStorage.setItem(ENTRIES_KEY, JSON.stringify([makeEntry({ requestBodyText: compressed })]));
    const factory = new FakeIDBFactory();
    const store = new UiApiCallLogStore(50, { indexedDB: factory as unknown as IDBFactory });
    await settle();
    await store.flushPersistence();
    const idbEntries = factory.db.data.get('entries') as Array<Record<string, unknown>>;
    expect(idbEntries[0]?.requestBodyText).toBe(compressed);
    expect(store.getEntries()[0]?.requestBodyText).toBe(compressed);
  });

  it('debounces writes and clear() cancels pending writes deterministically', async () => {
    vi.useFakeTimers();
    const store = new UiApiCallLogStore(50, { indexedDB: null });
    const id = store.start({ channel: 'direct', url: 'https://api.example.com/v1', model: 'm' });
    store.finish(id, { status: 'success', responseText: 'hello' });
    // Debounced: nothing persisted synchronously.
    expect(localStorage.getItem(ENTRIES_KEY)).toBeNull();
    await vi.advanceTimersByTimeAsync(300);
    await Promise.resolve();
    expect(localStorage.getItem(ENTRIES_KEY)).toContain('hello');

    const id2 = store.start({ channel: 'direct', url: 'https://api.example.com/v1', model: 'm2' });
    expect(id2).toBeGreaterThan(id);
    store.clear();
    expect(store.getEntries()).toEqual([]);
    expect(localStorage.getItem(ENTRIES_KEY)).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.resolve();
    expect(store.getEntries()).toEqual([]);
    expect(localStorage.getItem(ENTRIES_KEY)).toBeNull();
  });
});

describe('UiApiCallLogStore bounded fallback', () => {
  it('truncates oversized fields and caps the localStorage fallback JSON size', async () => {
    const store = new UiApiCallLogStore(50, { indexedDB: null });
    const id = store.start({ channel: 'direct', url: 'https://api.example.com/v1', model: 'm' });
    store.finish(id, {
      status: 'success',
      responseText: 'x'.repeat(API_CALL_LOG_MAX_FIELD_CHARS + 100_000),
      responseRawText: 'y'.repeat(700_000),
    });
    const entry = store.getEntries()[0]!;
    expect(entry.responseText!.length).toBeLessThanOrEqual(API_CALL_LOG_MAX_FIELD_CHARS);
    expect(entry.responseText).toContain('已截断');
    expect(entry.responseRawText!.length).toBeLessThanOrEqual(API_CALL_LOG_MAX_FIELD_CHARS);

    await store.flushPersistence();
    const persisted = localStorage.getItem(ENTRIES_KEY) ?? '';
    expect(persisted.length).toBeLessThanOrEqual(API_CALL_LOG_FALLBACK_MAX_JSON_CHARS);
  });

  it('migrates _v1 keys and sanitizes dirty entries on construction (fallback mode)', async () => {
    localStorage.setItem(LIMIT_KEY_V1, '3');
    localStorage.setItem(ENTRIES_KEY_V1, JSON.stringify([makeEntry({ id: 3 })]));
    const store = new UiApiCallLogStore(50, { indexedDB: null });
    expect(store.getPersistLimit()).toBe(3);
    expect(JSON.stringify(store.getEntries())).not.toContain(SECRET);
    await store.flushPersistence();
    expect(localStorage.getItem(ENTRIES_KEY_V1)).toBeNull();
    const persisted = localStorage.getItem(ENTRIES_KEY) ?? '';
    expect(persisted).not.toContain(SECRET);
    expect(persisted).toContain('Bearer ***');
  });
});

describe('UiApiCallLogStore response fields', () => {
  it('stores responseText and normalizes raw provider tool-call shapes with redaction', () => {
    const store = new UiApiCallLogStore(50, { indexedDB: null });
    const id = store.start({ channel: 'tavern', url: 'https://relay.example.com/v1', model: 'm' });
    store.finish(id, {
      status: 'success',
      responseText: '回复正文 Bearer shorttoken',
      responseToolCalls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'table_fill', arguments: `{"api_key":"${SECRET}"}` },
        },
        { name: 'plain_tool', arguments: { q: 'x' } },
        { tool: 'legacy_tool', input: 'hello' },
      ],
    });
    const entry = store.getEntries()[0]!;
    expect(entry.responseText).toContain('Bearer ***');
    expect(entry.responseToolCalls).toEqual([
      { id: 'call_1', name: 'table_fill', arguments: '{"api_key":"***"}' },
      { name: 'plain_tool', arguments: '{"q":"x"}' },
      { name: 'legacy_tool', arguments: 'hello' },
    ]);
    expect(JSON.stringify(entry)).not.toContain(SECRET);
  });
});
