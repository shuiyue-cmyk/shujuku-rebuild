import { describe, expect, it } from 'vitest';
import type { ChatMessageRecord, Clock, Logger } from '@core/contracts';
import { UdbChatMetaStore } from '@infra/persistence/chat-meta-store';
import { UDB_V3_CHAT_META_FIELD, UDB_V3_FORMAT_VERSION } from '@infra/persistence/types';
import type { UdbV3ChatSheetGuide } from '@infra/persistence/types';

function createClock(start = 1700000000000): Clock {
  let current = start;
  return {
    now: () => {
      current += 1000;
      return current;
    },
  };
}

function createRecordingLogger(): { logger: Logger; warnings: string[] } {
  const warnings: string[] = [];
  return {
    warnings,
    logger: {
      debug() {},
      info() {},
      warn(message: string) {
        warnings.push(message);
      },
      error() {},
    },
  };
}

describe('UdbChatMetaStore', () => {
  it('normalizes isolation keys cleanly', () => {
    const store = new UdbChatMetaStore();
    expect(store.normalizeIsolationKey()).toBe('');
    expect(store.normalizeIsolationKey(null)).toBe('');
    expect(store.normalizeIsolationKey('   ')).toBe('');
    expect(store.normalizeIsolationKey('  route_a  ')).toBe('route_a');
  });

  it('returns null/false safely for empty chats', () => {
    const store = new UdbChatMetaStore({ clock: createClock() });
    const empty: ChatMessageRecord[] = [];
    expect(store.readChatMeta(empty)).toBeNull();
    expect(store.getScopedConfig(empty, '')).toBeNull();
    expect(store.getSheetGuide(empty, '')).toBeNull();
    expect(store.listIsolationTags(empty)).toEqual([]);
    expect(store.setScopedConfig(empty, '', { a: 1 })).toBe(false);
    expect(store.registerIsolationTag(empty, 'route_a')).toBe(false);
    expect(store.markMigratedFromLegacy(empty)).toBe(false);
  });

  it('stores and retrieves scoped configs, sheet guides with seedRows, isolation tags, and migration timestamp immutably', () => {
    const store = new UdbChatMetaStore({ clock: createClock(1000) });
    const chat: ChatMessageRecord[] = [{ name: 'User', is_user: true, mes: 'hello' }];

    const configInput: Record<string, unknown> = { autoFill: true, nested: { depth: 3 } };
    expect(store.setScopedConfig(chat, '  default_tag  ', configInput)).toBe(true);
    // Mutating caller input after write must not affect stored meta.
    (configInput.nested as { depth: number }).depth = 999;

    const readConfig = store.getScopedConfig(chat, 'default_tag');
    expect(readConfig).toEqual({ autoFill: true, nested: { depth: 3 } });
    // Mutating read result must not affect stored meta.
    (readConfig!.nested as { depth: number }).depth = -1;
    expect(store.getScopedConfig(chat, 'default_tag')).toEqual({
      autoFill: true,
      nested: { depth: 3 },
    });

    const guide: UdbV3ChatSheetGuide = {
      version: 2,
      updatedAt: 5000,
      sheets: [
        {
          sheetKey: 'sheet_chars',
          uid: 'uid_chars',
          name: '角色表',
          orderNo: 1,
          headers: ['row_id', '姓名', '定位'],
          seedRows: [
            [1, '林黛玉', '女主'],
            [2, '贾宝玉', '男主'],
          ],
          ddl: 'CREATE TABLE chars (row_id INTEGER PRIMARY KEY, name TEXT, role TEXT);',
          sourceData: { note: '引导模板' },
        },
      ],
    };

    expect(store.setSheetGuide(chat, '', guide)).toBe(true);
    (guide.sheets[0]!.seedRows![0] as unknown[])[1] = '被污染';

    const storedGuide = store.getSheetGuide(chat, null);
    expect(storedGuide?.sheets[0]?.seedRows).toEqual([
      [1, '林黛玉', '女主'],
      [2, '贾宝玉', '男主'],
    ]);

    expect(store.registerIsolationTag(chat, '')).toBe(false);
    expect(store.registerIsolationTag(chat, 'route_a')).toBe(true);
    expect(store.registerIsolationTag(chat, ' route_a ')).toBe(true);
    expect(store.registerIsolationTag(chat, 'route_b')).toBe(true);
    expect(store.listIsolationTags(chat)).toEqual(['route_a', 'route_b']);

    expect(store.markMigratedFromLegacy(chat, 123456)).toBe(true);
    const meta = store.readChatMeta(chat);
    expect(meta?.v).toBe(UDB_V3_FORMAT_VERSION);
    expect(meta?.migratedFromLegacyAt).toBe(123456);

    // Ensure metadata lives solely on chat[0].udb_v3_meta.
    expect(chat[0]![UDB_V3_CHAT_META_FIELD]).toBeDefined();
  });

  it('rejects corrupt udb_v3_meta gracefully with a warning', () => {
    const { logger, warnings } = createRecordingLogger();
    const store = new UdbChatMetaStore({ logger });

    const chatBadType: ChatMessageRecord[] = [{ mes: 'hi', [UDB_V3_CHAT_META_FIELD]: 'bad' }];
    expect(store.readChatMeta(chatBadType)).toBeNull();

    const chatBadVersion: ChatMessageRecord[] = [
      {
        mes: 'hi',
        [UDB_V3_CHAT_META_FIELD]: {
          v: 99,
          updatedAt: 1,
          isolationTags: [],
          scopedConfigs: {},
          sheetGuides: {},
        },
      },
    ];
    expect(store.readChatMeta(chatBadVersion)).toBeNull();

    const chatBadTime: ChatMessageRecord[] = [
      {
        mes: 'hi',
        [UDB_V3_CHAT_META_FIELD]: {
          v: 3,
          updatedAt: 'not-a-number',
          isolationTags: [],
          scopedConfigs: {},
          sheetGuides: {},
        },
      },
    ];
    expect(store.readChatMeta(chatBadTime)).toBeNull();

    expect(warnings.length).toBe(3);
  });
});
