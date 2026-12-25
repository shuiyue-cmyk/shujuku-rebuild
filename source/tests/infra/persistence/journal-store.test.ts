import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessageRecord, Clock, Logger } from '@core/contracts';
import { createEmptySheet, deepCloneTableCatalog } from '@core/table-model';
import type { TableCatalog, TableMate, TableSheet } from '@core/table-model';
import { UdbV3JournalStore } from '@infra/persistence/journal-store';
import {
  UDB_V3_FORMAT_VERSION,
  UDB_V3_MESSAGE_FIELD,
} from '@infra/persistence/types';
import type { UdbV3VectorMirrorRef } from '@infra/persistence/types';
import { extractCatalogFromSqlite } from '@infra/sqlite/schema-hydrator';
import { SqliteEngine } from '@infra/sqlite/sqlite-engine';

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

function createStoryCatalog(initialRowCount = 12): TableCatalog {
  const characters = createEmptySheet({
    uid: 'uid_characters',
    name: '角色表',
    headers: ['row_id', '姓名', '位置', '状态', '备注'],
    orderNo: 1,
    ddl: `CREATE TABLE characters ( -- 角色表
  row_id INTEGER PRIMARY KEY, -- 行号
  name TEXT NOT NULL, -- 姓名
  location TEXT, -- 位置
  status TEXT, -- 状态
  note TEXT -- 备注
);`,
  });
  characters.sourceData.note = '主要角色状态追踪';
  characters.sourceData.initNode = '初始化所有主要角色';
  characters.sourceData.updateNode = '每次场景变化后更新位置和状态';
  characters.exportConfig.enabled = true;
  characters.exportConfig.injectionTemplate = '角色: {{name}} @ {{location}} ({{status}})';

  for (let i = 1; i <= initialRowCount; i += 1) {
    characters.content.push([
      i,
      `角色${i}`,
      `地点${i}`,
      '正常',
      `背景描述_${i}_${'长文本'.repeat(12)}`,
    ]);
  }

  const events = createEmptySheet({
    uid: 'uid_events',
    name: '事件日志',
    headers: ['row_id', '事件', '摘要'],
    orderNo: 2,
  });
  for (let i = 1; i <= 8; i += 1) {
    events.content.push([i, `事件${i}`, `详细摘要_${i}_${'剧情'.repeat(10)}`]);
  }

  return {
    mate: createMate(),
    sheet_characters: characters,
    sheet_events: events,
  };
}

function createChat(count: number): ChatMessageRecord[] {
  const chat: ChatMessageRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    chat.push({
      name: i % 2 === 0 ? 'User' : 'Assistant',
      is_user: i % 2 === 0,
      mes: `message ${i}`,
    });
  }
  return chat;
}

describe('UdbV3JournalStore', () => {
  const engines: SqliteEngine[] = [];

  afterEach(() => {
    while (engines.length > 0) {
      engines.pop()?.dispose();
    }
  });

  it('accumulates multi-turn deltas, emits sparse snapshot at snapshotInterval, and replays every floor identically', () => {
    const store = new UdbV3JournalStore({ snapshotInterval: 3, clock: createClock() });
    const chat = createChat(7);
    const states: TableCatalog[] = [];

    let current = createStoryCatalog(5);
    states.push(deepCloneTableCatalog(current));
    const r0 = store.commitCatalogAtFloor(chat, 0, '', current, { source: 'manual_fill' });
    expect(r0.kind).toBe('snap');
    expect(r0.seq).toBe(1);

    for (let floor = 1; floor <= 5; floor += 1) {
      current = deepCloneTableCatalog(current);
      const chars = current.sheet_characters as TableSheet;
      chars.content[1] = [1, '角色1', `地点_第${floor}回合`, '活跃', chars.content[1]![4]!];
      states.push(deepCloneTableCatalog(current));

      const res = store.commitCatalogAtFloor(chat, floor, '', current, { source: 'auto_fill' });
      expect(res.written).toBe(true);
      expect(res.seq).toBe(floor + 1);
      // Floors 1, 2, 3 are deltas (3 deltas); floor 4 hits deltasSinceSnapshot === 3 => snap; floor 5 is delta!
      expect(res.kind).toBe(floor === 4 ? 'snap' : 'delta');
    }

    // Verify exact state at every single historical floor.
    for (let floor = 0; floor <= 5; floor += 1) {
      const replay = store.replayUpTo(chat, '', floor);
      expect(replay.found).toBe(true);
      expect(replay.source).toBe('udb_v3');
      expect(replay.catalog).toEqual(states[floor]);
    }

    const latest = store.replayUpTo(chat, '');
    expect(latest.lastSnapshotMessageIndex).toBe(4);
    expect(latest.lastFrameMessageIndex).toBe(5);
    expect(latest.deltasSinceSnapshot).toBe(1);
    expect(latest.framesReplayed).toBe(2);
    expect(latest.lastSeq).toBe(6);
  });

  it('supports noop skip, forced snapshots, and vectorMirror propagation', () => {
    const store = new UdbV3JournalStore({ clock: createClock() });
    const chat = createChat(5);
    const catalog = createStoryCatalog(3);
    const mirrorV1: UdbV3VectorMirrorRef = {
      sourceTableKey: 'sheet_events',
      manifestHash: 'hash_v1',
      vectorRevision: 'rev1',
    };
    const mirrorV2: UdbV3VectorMirrorRef = {
      sourceTableKey: 'sheet_events',
      manifestHash: 'hash_v2',
      vectorRevision: 'rev2',
    };

    const r0 = store.commitCatalogAtFloor(chat, 0, '', catalog, {
      source: 'import',
      vectorMirror: mirrorV1,
    });
    expect(r0.kind).toBe('snap');

    // Identical catalog + identical vectorMirror => noop.
    const r1 = store.commitCatalogAtFloor(chat, 1, '', catalog, {
      source: 'auto_fill',
      vectorMirror: mirrorV1,
    });
    expect(r1).toMatchObject({ written: false, kind: 'noop', serializedBytes: 0 });

    // Identical catalog + updated vectorMirror => writes delta carrying new mirror ref.
    const r2 = store.commitCatalogAtFloor(chat, 2, '', catalog, {
      source: 'system',
      vectorMirror: mirrorV2,
    });
    expect(r2.written).toBe(true);
    expect(r2.kind).toBe('delta');
    expect(store.replayUpTo(chat, '', 2).vectorMirror).toEqual(mirrorV2);

    // forceSnapshot writes snap even when unchanged.
    const r3 = store.commitCatalogAtFloor(chat, 3, '', catalog, {
      source: 'manual_crud',
      forceSnapshot: true,
    });
    expect(r3.written).toBe(true);
    expect(r3.kind).toBe('snap');
  });

  it('rolls back cleanly on floor deletion, swipe/overwrite at floor K, and chat branch fork', () => {
    const store = new UdbV3JournalStore({ clock: createClock() });
    const chat = createChat(4);

    const c0 = createStoryCatalog(3);
    store.commitCatalogAtFloor(chat, 0, '', c0, { source: 'manual_fill' });

    const c1 = deepCloneTableCatalog(c0);
    (c1.sheet_characters as TableSheet).content[1]![2] = '大观园';
    store.commitCatalogAtFloor(chat, 1, '', c1, { source: 'auto_fill' });

    const c2 = deepCloneTableCatalog(c1);
    (c2.sheet_characters as TableSheet).content[1]![2] = '潇湘馆';
    store.commitCatalogAtFloor(chat, 2, '', c2, { source: 'auto_fill' });

    // Branch fork from floor 1 BEFORE floor 2/3 diverge.
    const branchChat = structuredClone(chat.slice(0, 2));
    branchChat.push({ name: 'User', is_user: true, mes: 'branch turn 2' });
    const branchC2 = deepCloneTableCatalog(c1);
    (branchC2.sheet_characters as TableSheet).content[1]![2] = '荣国府';
    store.commitCatalogAtFloor(branchChat, 2, '', branchC2, { source: 'auto_fill' });

    // Swipe/overwrite floor 2 on main chat.
    const swipeC2 = deepCloneTableCatalog(c1);
    (swipeC2.sheet_characters as TableSheet).content[1]![2] = '秋爽斋';
    const swipeResult = store.commitCatalogAtFloor(chat, 2, '', swipeC2, { source: 'auto_fill' });
    expect(swipeResult.seq).toBeGreaterThan(3);

    expect((store.replayUpTo(chat, '').catalog!.sheet_characters as TableSheet).content[1]![2]).toBe('秋爽斋');
    expect((store.replayUpTo(branchChat, '').catalog!.sheet_characters as TableSheet).content[1]![2]).toBe('荣国府');

    // Deleting floor 2 rolls main chat back to exact floor 1 state.
    chat.splice(2, 1);
    expect(store.replayUpTo(chat, '').catalog).toEqual(c1);
  });

  it('isolates multiple isolationKeys and leaves legacy TavernDB_ACU_* fields untouched', () => {
    const store = new UdbV3JournalStore({ clock: createClock() });
    const chat = createChat(3);
    chat[0]!.TavernDB_ACU_Data = { legacy: 'keep-me' };
    chat[1]!.TavernDB_ACU_Summary = { summary: 'also-keep' };

    const defaultCat = createStoryCatalog(2);
    const routeACat = deepCloneTableCatalog(defaultCat);
    (routeACat.sheet_characters as TableSheet).content[1]![1] = '分支A角色';

    store.commitCatalogAtFloor(chat, 0, '', defaultCat, { source: 'manual_fill' });
    store.commitCatalogAtFloor(chat, 0, ' route_a ', routeACat, { source: 'manual_fill' });

    expect(store.hasV3Frames(chat)).toBe(true);
    expect(store.hasV3Frames(chat, 'route_a')).toBe(true);
    expect(store.hasV3Frames(chat, 'route_b')).toBe(false);
    expect(store.listIsolationKeys(chat)).toEqual(['', 'route_a']);

    expect((store.replayUpTo(chat, '').catalog!.sheet_characters as TableSheet).content[1]![1]).toBe('角色1');
    expect((store.replayUpTo(chat, 'route_a').catalog!.sheet_characters as TableSheet).content[1]![1]).toBe('分支A角色');

    expect(store.clearIsolationSlot(chat, 'route_a')).toBe(1);
    expect(store.listIsolationKeys(chat)).toEqual(['']);
    expect(chat[0]![UDB_V3_MESSAGE_FIELD]).toBeDefined();

    expect(store.clearIsolationSlot(chat, '')).toBe(1);
    expect(chat[0]![UDB_V3_MESSAGE_FIELD]).toBeUndefined();

    // Legacy fields untouched.
    expect(chat[0]!.TavernDB_ACU_Data).toEqual({ legacy: 'keep-me' });
    expect(chat[1]!.TavernDB_ACU_Summary).toEqual({ summary: 'also-keep' });
  });

  it('handles corrupt frames and orphan deltas safely without throwing', () => {
    const warnings: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: msg => warnings.push(msg),
      error() {},
    };
    const store = new UdbV3JournalStore({ logger });
    const chat = createChat(3);

    chat[0]![UDB_V3_MESSAGE_FIELD] = {
      '': { v: 99, kind: 'snap', seq: 1, createdAt: 1, source: 'system' } as never,
    };
    chat[1]![UDB_V3_MESSAGE_FIELD] = {
      '': {
        v: UDB_V3_FORMAT_VERSION,
        kind: 'delta',
        seq: 2,
        createdAt: 2,
        source: 'auto_fill',
        delta: { sheets: [] },
      },
    };

    const replay = store.replayUpTo(chat, '');
    expect(replay.found).toBe(false);
    expect(replay.source).toBe('empty');
    expect(replay.warnings.length).toBeGreaterThanOrEqual(2);
    expect(warnings.length).toBeGreaterThanOrEqual(1);
  });

  it('hydrates replayed state into real sql.js WASM engine via hydrateReplayToSqlite', async () => {
    const engine = new SqliteEngine();
    engines.push(engine);
    await engine.init();

    const store = new UdbV3JournalStore({ clock: createClock() });
    const chat = createChat(3);

    const c0 = createStoryCatalog(3);
    store.commitCatalogAtFloor(chat, 0, '', c0, { source: 'manual_fill' });

    const c1 = deepCloneTableCatalog(c0);
    (c1.sheet_characters as TableSheet).content[1] = [1, '林黛玉', '潇湘馆', '吟诗', '修订'];
    store.commitCatalogAtFloor(chat, 1, '', c1, { source: 'auto_fill' });

    const replay = store.hydrateReplayToSqlite(engine, chat, '', 1);
    expect(replay.found).toBe(true);

    const extracted = extractCatalogFromSqlite(engine);
    expect((extracted.sheet_characters as TableSheet).content[1]).toEqual([
      1,
      '林黛玉',
      '潇湘馆',
      '吟诗',
      '修订',
    ]);
    expect((extracted.sheet_events as TableSheet).content.length).toBe(9);
  });

  it('proves 10 turns of 1-row updates use far fewer bytes than 10 full snapshots', () => {
    const deltaStore = new UdbV3JournalStore({ snapshotInterval: 12, clock: createClock() });
    const snapStore = new UdbV3JournalStore({ snapshotInterval: 1, clock: createClock() });

    const deltaChat = createChat(10);
    const snapChat = createChat(10);

    let current = createStoryCatalog(12);
    for (let floor = 0; floor < 10; floor += 1) {
      if (floor > 0) {
        current = deepCloneTableCatalog(current);
        (current.sheet_characters as TableSheet).content[1]![2] = `场景_${floor}`;
      }
      deltaStore.commitCatalogAtFloor(deltaChat, floor, '', current, { source: 'auto_fill' });
      snapStore.commitCatalogAtFloor(snapChat, floor, '', current, {
        source: 'auto_fill',
        forceSnapshot: true,
      });
    }

    const deltaBytes = deltaStore.measureStorageBytes(deltaChat, '');
    const snapBytes = snapStore.measureStorageBytes(snapChat, '');

    expect(deltaBytes).toBeLessThan(snapBytes * 0.3);
    expect(deltaStore.replayUpTo(deltaChat, '').catalog).toEqual(current);
  });

  it('shares one frame per floor across swipes (baseline semantics): swipeId is diagnostic only', () => {
    const store = new UdbV3JournalStore({ snapshotInterval: 10, clock: createClock() });
    const chat = createChat(3);
    chat[0]!.swipe_id = 0;
    chat[1]!.swipe_id = 0;
    chat[2]!.swipe_id = 1;

    const baseCatalog = createStoryCatalog(2);
    store.commitCatalogAtFloor(chat, 0, '', baseCatalog, { source: 'manual_fill' });
    const f0 = store.readSlotFrame(chat[0], '');
    expect(f0?.swipeId).toBe(0);

    // Floor 1 delta committed under swipe 0
    const swipe0Catalog = deepCloneTableCatalog(baseCatalog);
    (swipe0Catalog.sheet_characters as TableSheet).content[1]![2] = 'SWIPE_0_LOC';
    store.commitCatalogAtFloor(chat, 1, '', swipe0Catalog, { source: 'auto_fill' });
    expect(store.readSlotFrame(chat[1], '')?.swipeId).toBe(0);

    // Switching floor 1 to another swipe keeps the floor's shared history
    // (d681465c: one frame per floor for all swipes) — no data loss.
    chat[1]!.swipe_id = 2;
    const afterSwipe = store.replayUpTo(chat, '', 1);
    expect(afterSwipe.found).toBe(true);
    expect((afterSwipe.catalog!.sheet_characters as TableSheet).content[1]![2]).toBe('SWIPE_0_LOC');

    // Old frame without swipeId also remains active regardless of swipe_id.
    const rawEnv = chat[0]![UDB_V3_MESSAGE_FIELD] as Record<string, Record<string, unknown>>;
    delete rawEnv['']!['swipeId'];
    chat[0]!.swipe_id = 3;
    const legacyCompatible = store.replayUpTo(chat, '', 1);
    expect(legacyCompatible.found).toBe(true);
    expect((legacyCompatible.catalog!.sheet_characters as TableSheet).content[1]![2]).toBe('SWIPE_0_LOC');

    // Switching floor 1 back to swipe 0 still sees the same shared floor data.
    chat[1]!.swipe_id = 0;
    const restored = store.replayUpTo(chat, '', 1);
    expect((restored.catalog!.sheet_characters as TableSheet).content[1]![2]).toBe('SWIPE_0_LOC');
  });
});
