/**
 * @vitest-environment jsdom
 *
 * W9-C regression suite:
 * - P0-13: deleting/swiping away the floor carrying the sole `snap` checkpoint
 *   must not orphan the surviving deltas (checkpoint backup + promotion).
 * - P0-14: coalesced saves flush on pagehide / visibilitychange(hidden) /
 *   beforeunload and on the 120s watchdog; host failures stay dirty and
 *   report failure instead of false success.
 * - PR-15: purge tombstones block legacy `chatMetadata` / `TavernDB_ACU_*`
 *   blobs from resurrecting into v3 meta.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessageRecord, Clock } from '../../../src/core/contracts';
import { createEmptySheet } from '../../../src/core/table-model';
import type { TableCatalog, TableMate } from '../../../src/core/table-model';
import { TauriTavernHostGateway } from '../../../src/infra/host/host-gateway';
import { UnifiedChatPersistence } from '../../../src/infra/migration/unified-chat-loader';
import { UdbChatMetaStore } from '../../../src/infra/persistence/chat-meta-store';
import {
  UDB_V3_CHECKPOINT_BACKUP_FIELD,
  UdbV3JournalStore,
} from '../../../src/infra/persistence/journal-store';
import {
  UDB_V3_CHAT_META_FIELD,
  UDB_V3_LEGACY_TOMBSTONE_FIELD,
} from '../../../src/infra/persistence/types';
import { GOLDEN_ERA1_CHAT } from '../../infra/migration/fixtures/legacy-golden-fixtures';

const quietLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function createClock(start = 1700000000000): Clock {
  let tick = start;
  return {
    now: () => {
      tick += 10;
      return tick;
    },
  };
}

function createMate(): TableMate {
  return {
    type: 'chatSheets',
    version: 3,
    updateConfigUiSentinel: 1,
    globalInjectionConfig: {
      readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 9999 },
    },
  };
}

function createCatalog(label: string): TableCatalog {
  const sheet = createEmptySheet({
    uid: 'uid_chars',
    name: '角色表',
    headers: ['row_id', '姓名', '位置', '状态', '备注'],
    orderNo: 1,
  });
  sheet.content.push([1, '角色1', label, '正常', `备注_${label}`]);
  sheet.content.push([2, '角色2', '地点2', '正常', '备注2']);
  return { mate: createMate(), sheet_characters: sheet };
}

function sysFloor(mes = 'greeting'): ChatMessageRecord {
  return { name: 'System', is_user: false, mes };
}

function aiFloor(mes: string): ChatMessageRecord {
  return { name: 'AI', is_user: false, mes };
}

function userFloor(mes: string): ChatMessageRecord {
  return { name: 'User', is_user: true, mes };
}

function cloneGolden(): ChatMessageRecord[] {
  return JSON.parse(JSON.stringify(GOLDEN_ERA1_CHAT)) as ChatMessageRecord[];
}

// ─── P0-13 journal level ─────────────────────────────────────────────────────

describe('P0-13 checkpoint backup orphan recovery (journal)', () => {
  it('replays orphan deltas from the persistent backup after the snapshot floor is deleted', () => {
    const store = new UdbV3JournalStore({ clock: createClock() });
    const chat: ChatMessageRecord[] = [sysFloor(), aiFloor('snap'), userFloor('u1'), aiFloor('d2')];
    const snap = createCatalog('snap');
    const d1 = createCatalog('d1');
    const d2 = createCatalog('d2');

    expect(store.commitCatalogAtFloor(chat, 1, '', snap, { source: 'manual_fill' }).kind).toBe('snap');
    expect(store.commitCatalogAtFloor(chat, 2, '', d1, { source: 'auto_fill' }).kind).toBe('delta');
    expect(store.commitCatalogAtFloor(chat, 3, '', d2, { source: 'auto_fill' }).kind).toBe('delta');

    // Host deletes the floor carrying the sole snapshot.
    chat.splice(1, 1);

    const latest = store.replayUpTo(chat, '');
    expect(latest.found).toBe(true);
    expect(latest.catalog).toEqual(d2);
    expect(latest.warnings.some(w => w.includes('checkpoint backup'))).toBe(true);

    // Historical replay at the first surviving delta floor stays exact.
    expect(store.replayUpTo(chat, '', 1).catalog).toEqual(d1);

    // A fresh store instance (no in-memory vault) still recovers from the
    // persistent backup anchored on the surviving chat[0].
    const fresh = new UdbV3JournalStore({ clock: createClock() });
    expect(fresh.replayUpTo(chat, '').catalog).toEqual(d2);

    // The next write after the loss builds on the recovered catalog instead
    // of cementing an empty one.
    chat.push(aiFloor('d3'));
    const d3 = createCatalog('d3');
    expect(store.commitCatalogAtFloor(chat, 3, '', d3, { source: 'auto_fill' }).written).toBe(true);
    expect(store.replayUpTo(chat, '').catalog).toEqual(d3);
  });

  it('recovers via the in-memory vault when the deleted snapshot floor was chat[0]', () => {
    const store = new UdbV3JournalStore({ clock: createClock() });
    const chat: ChatMessageRecord[] = [aiFloor('snap'), userFloor('u1'), aiFloor('d2')];
    const snap = createCatalog('snap');
    const d2 = createCatalog('d2');
    store.commitCatalogAtFloor(chat, 0, '', snap, { source: 'manual_fill' });
    store.commitCatalogAtFloor(chat, 1, '', createCatalog('d1'), { source: 'auto_fill' });
    store.commitCatalogAtFloor(chat, 2, '', d2, { source: 'auto_fill' });

    chat.splice(0, 1);

    // Same store instance: in-memory vault (baseline delete-guard analogue).
    expect(store.replayUpTo(chat, '').catalog).toEqual(d2);
    // Fresh instance: the persistent backup died with floor 0 — honest empty.
    const fresh = new UdbV3JournalStore({ clock: createClock() });
    const freshReplay = fresh.replayUpTo(chat, '');
    expect(freshReplay.found).toBe(false);
    expect(freshReplay.warnings.some(w => w.includes('orphan'))).toBe(true);
  });

  it('ensureSurvivingCheckpointBeforeFloorLoss captures the backup before the loss', () => {
    const store = new UdbV3JournalStore({ clock: createClock() });
    const chat: ChatMessageRecord[] = [sysFloor(), aiFloor('snap'), userFloor('u1'), aiFloor('d2')];
    store.commitCatalogAtFloor(chat, 1, '', createCatalog('snap'), { source: 'manual_fill' });
    store.commitCatalogAtFloor(chat, 2, '', createCatalog('d1'), { source: 'auto_fill' });
    store.commitCatalogAtFloor(chat, 3, '', createCatalog('d2'), { source: 'auto_fill' });

    const ensured = store.ensureSurvivingCheckpointBeforeFloorLoss(chat, '', {
      lostMessageIndices: [1],
    });
    expect(ensured.ensured).toBe(true);
    // No snapshot survives the impending loss, so the helper materializes
    // and promotes one onto the latest AI floor before the floor is removed.
    expect(ensured.recovered).toBe(true);
    expect(ensured.messageIndex).toBe(3);
    expect(store.readCheckpointBackup(chat, '')?.seq).toBe(1);

    chat.splice(1, 1);
    expect(store.replayUpTo(chat, '').catalog).toEqual(createCatalog('d2'));
  });

  it('promoteOrRecoverCheckpoint materializes a surviving snapshot after floor loss', () => {
    const store = new UdbV3JournalStore({ clock: createClock() });
    const chat: ChatMessageRecord[] = [sysFloor(), aiFloor('snap'), userFloor('u1'), aiFloor('d2')];
    store.commitCatalogAtFloor(chat, 1, '', createCatalog('snap'), { source: 'manual_fill' });
    store.commitCatalogAtFloor(chat, 2, '', createCatalog('d1'), { source: 'auto_fill' });
    store.commitCatalogAtFloor(chat, 3, '', createCatalog('d2'), { source: 'auto_fill' });

    chat.splice(1, 1);

    const promoted = store.promoteOrRecoverCheckpoint(chat, '');
    expect(promoted.ensured).toBe(true);
    expect(promoted.recovered).toBe(true);
    expect(promoted.messageIndex).toBe(2);
    expect(store.readSlotFrame(chat[2], '')?.kind).toBe('snap');
    // True pre-delta base restored so historical replay stays exact.
    expect(store.readCheckpointBackup(chat, '')?.seq).toBe(1);
    expect(store.replayUpTo(chat, '').catalog).toEqual(createCatalog('d2'));
    expect(store.replayUpTo(chat, '', 1).catalog).toEqual(createCatalog('d1'));
  });

  it('keeps replay stable across a swipe of the snapshot floor', () => {
    const store = new UdbV3JournalStore({ clock: createClock() });
    const chat: ChatMessageRecord[] = [sysFloor(), aiFloor('snap'), aiFloor('d1')];
    store.commitCatalogAtFloor(chat, 1, '', createCatalog('snap'), { source: 'manual_fill' });
    store.commitCatalogAtFloor(chat, 2, '', createCatalog('d1'), { source: 'auto_fill' });

    chat[1] = { ...chat[1], mes: 'snap (swipe variant)', swipe_id: 2 };
    expect(store.replayUpTo(chat, '').catalog).toEqual(createCatalog('d1'));
  });

  it('clearing a slot drops its checkpoint backup (no resurrection)', () => {
    const store = new UdbV3JournalStore({ clock: createClock() });
    const chat: ChatMessageRecord[] = [sysFloor(), aiFloor('snap')];
    store.commitCatalogAtFloor(chat, 1, '', createCatalog('snap'), { source: 'manual_fill' });
    expect(store.readCheckpointBackup(chat, '')).not.toBeNull();

    store.clearIsolationSlot(chat, '');
    expect(store.readCheckpointBackup(chat, '')).toBeNull();
    expect(store.replayUpTo(chat, '').found).toBe(false);
  });
});

// ─── P0-13 loader level ──────────────────────────────────────────────────────

describe('P0-13 unified loader fallback', () => {
  it('loadSlot recovers orphan deltas via checkpoint backup (never empty catalog)', async () => {
    const clock = createClock();
    const journal = new UdbV3JournalStore({ clock });
    const persistence = new UnifiedChatPersistence({
      clock,
      journalStore: journal,
      metaStore: new UdbChatMetaStore({ clock }),
    });
    const chat: ChatMessageRecord[] = [sysFloor(), aiFloor('snap'), userFloor('u1'), aiFloor('d2')];
    persistence.commitSlot(chat, 1, '', createCatalog('snap'), { source: 'manual_fill' });
    persistence.commitSlot(chat, 2, '', createCatalog('d1'), { source: 'auto_fill' });
    persistence.commitSlot(chat, 3, '', createCatalog('d2'), { source: 'auto_fill' });

    chat.splice(1, 1);

    const loaded = await persistence.loadSlot(chat, '');
    expect(loaded.found).toBe(true);
    expect(loaded.source).toBe('udb_v3');
    expect(loaded.catalog).toEqual(createCatalog('d2'));

    // Explicit recovery entry point for deletion/swipe handlers.
    const chat2: ChatMessageRecord[] = [sysFloor(), aiFloor('snap'), aiFloor('d1')];
    const persistence2 = new UnifiedChatPersistence({ clock: createClock() });
    persistence2.commitSlot(chat2, 1, '', createCatalog('snap'), { source: 'manual_fill' });
    persistence2.commitSlot(chat2, 2, '', createCatalog('d1'), { source: 'auto_fill' });
    chat2.splice(1, 1);
    const recovered = persistence2.recoverSlotCheckpoint(chat2, '');
    expect(recovered.recovered).toBe(true);
    expect((await persistence2.loadSlot(chat2, '')).catalog).toEqual(createCatalog('d1'));
  });

  it('loadSlot falls back to legacy frames when neither snapshot nor backup survives', async () => {
    const clock = createClock();
    const chat = cloneGolden();
    const persistence = new UnifiedChatPersistence({ clock });
    persistence.commitSlot(chat, 3, '', createCatalog('snap'), { source: 'manual_fill' });
    chat.push(aiFloor('Floor 4'));
    persistence.commitSlot(chat, 4, '', createCatalog('d1'), { source: 'auto_fill' });

    // Simulate a pre-backup-feature chat: no persistent backup, fresh loader
    // (empty in-memory vault), then delete the snapshot floor.
    delete chat[0]![UDB_V3_CHECKPOINT_BACKUP_FIELD];
    const fresh = new UnifiedChatPersistence({ clock: createClock() });
    chat.splice(3, 1);

    const loaded = await fresh.loadSlot(chat, '');
    expect(loaded.found).toBe(true);
    expect(loaded.source).toBe('legacy_migrated');
    expect(loaded.catalog).not.toBeNull();
    expect(loaded.warnings.some(w => w.includes('legacy frames'))).toBe(true);
  });
});

// ─── PR-15 purge tombstone ───────────────────────────────────────────────────

describe('PR-15 purge tombstone anti-resurrection', () => {
  it('suppressLegacySlot drops the slot scoped config / sheet guide from meta', () => {
    const clock = createClock();
    const metaStore = new UdbChatMetaStore({ clock });
    const chat: ChatMessageRecord[] = [sysFloor(), aiFloor('a')];
    metaStore.setScopedConfig(chat, 'slotA', { template: 'stale' });
    metaStore.setSheetGuide(chat, 'slotA', { version: 1, updatedAt: 1, sheets: [] });

    expect(metaStore.suppressLegacySlot(chat, 'slotA')).toBe(true);

    const meta = metaStore.readChatMeta(chat);
    expect(meta?.scopedConfigs['slotA']).toBeUndefined();
    expect(meta?.sheetGuides['slotA']).toBeUndefined();
    expect(meta?.legacySuppressedSlots).toContain('slotA');
    expect(metaStore.isLegacySuppressed(chat, 'slotA')).toBe(true);
  });

  it('loadChatMeta strips tombstoned legacy slots even after udb_v3_meta deletion', () => {
    const clock = createClock();
    const metaStore = new UdbChatMetaStore({ clock });

    const chat = cloneGolden();
    metaStore.suppressLegacySlot(chat, '');
    // Purge deleted the meta anchor; only the dedicated tombstone field remains.
    delete chat[0]![UDB_V3_CHAT_META_FIELD];
    const persistence = new UnifiedChatPersistence({ clock, metaStore });
    const loaded = persistence.loadChatMeta(chat);
    expect(loaded.meta?.sheetGuides['']).toBeUndefined();
    expect(loaded.meta?.isolationTags).not.toContain('');

    const chat2 = cloneGolden();
    metaStore.suppressLegacySlot(chat2, '');
    metaStore.suppressLegacySlot(chat2, 'alt_branch');
    delete chat2[0]![UDB_V3_CHAT_META_FIELD];
    const loaded2 = persistence.loadChatMeta(chat2);
    expect(loaded2).toEqual({ meta: null, source: 'empty' });
  });

  it('loadChatMeta strips a tombstoned slot planted inside existing v3 meta', () => {
    const clock = createClock();
    const metaStore = new UdbChatMetaStore({ clock });
    const chat: ChatMessageRecord[] = [sysFloor(), aiFloor('a')];
    chat[0]![UDB_V3_LEGACY_TOMBSTONE_FIELD] = ['old_slot'];
    metaStore.writeChatMeta(chat, {
      v: 3,
      updatedAt: clock.now(),
      isolationTags: ['old_slot', ''],
      scopedConfigs: { old_slot: { stale: true }, '': { live: true } },
      sheetGuides: {
        old_slot: { version: 1, updatedAt: 1, sheets: [] },
        '': { version: 1, updatedAt: 1, sheets: [] },
      },
    });

    const persistence = new UnifiedChatPersistence({ clock, metaStore });
    const loaded = persistence.loadChatMeta(chat);
    expect(loaded.meta?.scopedConfigs['old_slot']).toBeUndefined();
    expect(loaded.meta?.scopedConfigs['']).toEqual({ live: true });
    expect(loaded.meta?.sheetGuides['old_slot']).toBeUndefined();
    expect(loaded.meta?.isolationTags).not.toContain('old_slot');
  });

  it('commitSlot first-write extraction never re-merges tombstoned legacy blobs', () => {
    const clock = createClock();
    const metaStore = new UdbChatMetaStore({ clock });
    const chat: ChatMessageRecord[] = [
      {
        name: 'System',
        is_user: false,
        mes: 'greeting',
        TavernDB_ACU_ScopedConfig: {
          version: 2,
          flightModeByIsolationKey: {
            old_slot: { mode: 'stale' },
            keep_slot: { mode: 'live' },
          },
        },
      },
      aiFloor('a1'),
    ];
    metaStore.suppressLegacySlot(chat, 'old_slot');
    delete chat[0]![UDB_V3_CHAT_META_FIELD];

    const persistence = new UnifiedChatPersistence({ clock, metaStore });
    const result = persistence.commitSlot(chat, 1, '', createCatalog('snap'), { source: 'manual_fill' });
    expect(result.written).toBe(true);

    const meta = metaStore.readChatMeta(chat);
    expect(meta?.scopedConfigs['old_slot']).toBeUndefined();
    expect(meta?.scopedConfigs['keep_slot']).toBeDefined();
    expect(meta?.isolationTags).not.toContain('old_slot');
    expect(meta?.legacySuppressedSlots).toContain('old_slot');
  });
});

// ─── P0-14 host gateway ──────────────────────────────────────────────────────

type LifecycleHandler = (event: unknown) => void;

interface FakeHost {
  readonly gateway: TauriTavernHostGateway;
  readonly saveChat: ReturnType<typeof vi.fn>;
  readonly winHandlers: Map<string, LifecycleHandler[]>;
  readonly docHandlers: Map<string, LifecycleHandler[]>;
  readonly doc: Record<string, unknown>;
  readonly winRemove: ReturnType<typeof vi.fn>;
  readonly docRemove: ReturnType<typeof vi.fn>;
  fireWindow(name: string, event?: unknown): void;
  fireDocument(name: string): void;
}

function createFakeHost(saveChatImpl?: () => Promise<unknown>): FakeHost {
  const saveChat = vi.fn(saveChatImpl ?? (async () => undefined));
  const ctx: Record<string, unknown> = {
    chat: [],
    chatId: 'chat-1',
    characterId: 0,
    characters: [{ name: 'Alice', avatar: 'alice.png' }],
    getCurrentChatId: () => 'chat-1',
    saveChat,
  };
  const winHandlers = new Map<string, LifecycleHandler[]>();
  const docHandlers = new Map<string, LifecycleHandler[]>();
  const track = (map: Map<string, LifecycleHandler[]>) => (name: string, handler: LifecycleHandler) => {
    const list = map.get(name) ?? [];
    list.push(handler);
    map.set(name, list);
  };
  const untrack = (map: Map<string, LifecycleHandler[]>) => (name: string, handler: LifecycleHandler) => {
    map.set(name, (map.get(name) ?? []).filter(h => h !== handler));
  };
  const winAdd = vi.fn(track(winHandlers));
  const winRemove = vi.fn(untrack(winHandlers));
  const docAdd = vi.fn(track(docHandlers));
  const docRemove = vi.fn(untrack(docHandlers));
  const doc: Record<string, unknown> = {
    visibilityState: 'visible',
    addEventListener: docAdd,
    removeEventListener: docRemove,
  };
  const win: Record<string, unknown> = {
    SillyTavern: { getContext: () => ctx },
    addEventListener: winAdd,
    removeEventListener: winRemove,
    document: doc,
  };
  const gateway = new TauriTavernHostGateway({ getWindow: () => win, logger: quietLogger });
  return {
    gateway,
    saveChat,
    winHandlers,
    docHandlers,
    doc,
    winRemove,
    docRemove,
    fireWindow(name, event) {
      for (const handler of [...(winHandlers.get(name) ?? [])]) handler(event ?? {});
    },
    fireDocument(name) {
      for (const handler of [...(docHandlers.get(name) ?? [])]) handler({});
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('P0-14 coalesced save lifecycle flush & error propagation', () => {
  it('flushes pending coalesced saves on pagehide', async () => {
    const host = createFakeHost();
    const end = host.gateway.beginCoalescedSaveWindow();
    expect(await host.gateway.saveChat()).toBe(true);
    expect(host.saveChat).not.toHaveBeenCalled();
    expect(host.gateway.hasPendingCoalescedChatSave()).toBe(true);

    host.fireWindow('pagehide');
    await vi.waitFor(() => expect(host.saveChat).toHaveBeenCalledTimes(1));
    expect(host.gateway.hasPendingCoalescedChatSave()).toBe(false);

    await end();
    expect(host.saveChat).toHaveBeenCalledTimes(1);
    host.gateway.dispose();
  });

  it('flushes on visibilitychange only when hidden', async () => {
    const host = createFakeHost();
    const end = host.gateway.beginCoalescedSaveWindow();
    await host.gateway.saveChat();

    host.doc['visibilityState'] = 'visible';
    host.fireDocument('visibilitychange');
    await flushMicrotasks();
    expect(host.saveChat).not.toHaveBeenCalled();

    host.doc['visibilityState'] = 'hidden';
    host.fireDocument('visibilitychange');
    await vi.waitFor(() => expect(host.saveChat).toHaveBeenCalledTimes(1));

    await end();
    host.gateway.dispose();
  });

  it('flushes on beforeunload and prompts the host to keep the page alive', async () => {
    const host = createFakeHost();
    const end = host.gateway.beginCoalescedSaveWindow();
    await host.gateway.saveChat();

    const event: Record<string, unknown> = { preventDefault: vi.fn() };
    host.fireWindow('beforeunload', event);
    expect(event['preventDefault']).toHaveBeenCalledTimes(1);
    expect(event['returnValue']).toBe(true);
    await vi.waitFor(() => expect(host.saveChat).toHaveBeenCalledTimes(1));

    await end();
    host.gateway.dispose();
  });

  it('120s watchdog flushes a still-deferred coalesced save', async () => {
    vi.useFakeTimers();
    const host = createFakeHost();
    const end = host.gateway.beginCoalescedSaveWindow();
    expect(await host.gateway.saveChat()).toBe(true);
    expect(host.saveChat).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(119_999);
    expect(host.saveChat).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(host.saveChat).toHaveBeenCalledTimes(1);
    expect(host.gateway.hasPendingCoalescedChatSave()).toBe(false);

    host.gateway.dispose();
    await end().catch(() => undefined);
  });

  it('direct saveChat failure returns false, keeps dirty state, and flush retries', async () => {
    const host = createFakeHost();
    host.saveChat.mockRejectedValueOnce(new Error('disk full'));

    expect(await host.gateway.saveChat({ immediate: true })).toBe(false);
    expect(host.gateway.hasPendingCoalescedChatSave()).toBe(true);

    expect(await host.gateway.flushCoalescedChatSave()).toBe(true);
    expect(host.gateway.hasPendingCoalescedChatSave()).toBe(false);
    expect(host.saveChat).toHaveBeenCalledTimes(2);
    host.gateway.dispose();
  });

  it('window-close flush failure does not report false success', async () => {
    const host = createFakeHost();
    host.saveChat.mockRejectedValue(new Error('disk full'));

    const end = host.gateway.beginCoalescedSaveWindow();
    expect(await host.gateway.saveChat()).toBe(true);
    await end();
    expect(host.gateway.hasPendingCoalescedChatSave()).toBe(true);

    host.saveChat.mockResolvedValue(undefined);
    expect(await host.gateway.flushCoalescedChatSave()).toBe(true);
    expect(host.gateway.hasPendingCoalescedChatSave()).toBe(false);
    host.gateway.dispose();
  });

  it('unavailable host saveChat returns false and retains the pending change', async () => {
    // Gateway whose host has no saveChat at all.
    const ctx: Record<string, unknown> = {
      chat: [],
      chatId: 'chat-1',
      characterId: 0,
      characters: [{ avatar: 'alice.png' }],
      getCurrentChatId: () => 'chat-1',
    };
    const win: Record<string, unknown> = {
      SillyTavern: { getContext: () => ctx },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      document: { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: 'visible' },
    };
    const gateway = new TauriTavernHostGateway({ getWindow: () => win, logger: quietLogger });
    expect(await gateway.saveChat()).toBe(false);
    expect(gateway.hasPendingCoalescedChatSave()).toBe(true);
    gateway.dispose();
  });

  it('dispose removes lifecycle listeners and clears the watchdog', async () => {
    vi.useFakeTimers();
    const host = createFakeHost();
    const end = host.gateway.beginCoalescedSaveWindow();
    await host.gateway.saveChat();
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    host.gateway.dispose();
    expect(host.winRemove).toHaveBeenCalledWith('pagehide', expect.any(Function));
    expect(host.winRemove).toHaveBeenCalledWith('beforeunload', expect.any(Function));
    expect(host.docRemove).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);

    host.fireWindow('pagehide');
    await vi.advanceTimersByTimeAsync(0);
    expect(host.saveChat).not.toHaveBeenCalled();
    void end;
  });
});
