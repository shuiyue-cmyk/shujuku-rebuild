import { describe, expect, it, vi } from 'vitest';
import { createUdbApp } from '../../src/app';
import { LEGACY_SETTINGS_NAMESPACE, VNEXT_SETTINGS_NAMESPACE } from '../../src/infra/host/storage-bridge';
import { UDB_V3_MESSAGE_FIELD } from '../../src/infra/persistence/types';

describe('createUdbApp end-to-end integration (real sql.js WASM)', () => {
  it('migrates legacy settings, hydrates legacy chat into SQLite, mounts runtime-gated AutoCardUpdaterAPI, writes udb_v3 without mutating legacy fields, and disposes cleanly', async () => {
    const legacySnapshot = {
      mate: { type: 'chatSheets', version: 1 },
      sheet_chars: {
        uid: 'sheet_chars',
        name: '人物表',
        orderNo: 0,
        content: [
          ['row_id', '姓名', '状态'],
          ['1', '林雾', '探索中'],
        ],
        sourceData: {
          note: '',
          initNode: '',
          deleteNode: '',
          updateNode: '',
          insertNode: '',
          ddl: 'CREATE TABLE characters (row_id INTEGER PRIMARY KEY, name TEXT, status TEXT);',
        },
        updateConfig: { uiSentinel: -1, contextDepth: 10, updateFrequency: 1, batchSize: 1, skipFloors: 0 },
        exportConfig: {
          enabled: false,
          splitByRow: false,
          entryName: '人物表',
          entryType: 'constant',
          keywords: '',
          preventRecursion: true,
          injectionTemplate: '',
          extraIndexEnabled: false,
          extraIndexEntryName: '',
          extraIndexColumns: [],
          extraIndexColumnModes: {},
          extraIndexInjectionTemplate: '',
          entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
          extraIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 101 },
          fixedEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
          fixedIndexPlacement: { position: 'at_depth_as_system', depth: 2, order: 101 },
        },
      },
    };

    const legacySerialized = JSON.stringify({
      '': {
        independentData: { sheet_chars: legacySnapshot.sheet_chars },
        modifiedKeys: ['sheet_chars'],
        updateGroupKeys: [],
      },
    });

    const chat: Array<Record<string, unknown>> = [
      { is_user: false, mes: '开场白' },
      {
        is_user: false,
        mes: '第一回合正文',
        TavernDB_ACU_IsolatedData: legacySerialized,
      },
    ];

    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const extensionSettings: Record<string, unknown> = {
      __userscripts: {
        [LEGACY_SETTINGS_NAMESPACE]: {
          shujuku_v120_globalMeta_v1: JSON.stringify({ version: 1, activeIsolationCode: '', isolationCodeList: [] }),
          shujuku_v120_allSettings_v2: JSON.stringify({
            autoUpdateEnabled: true,
            autoUpdateFrequency: 2,
          }),
        },
      },
    };

    const fakeWindow: Record<string, unknown> = {
      SillyTavern: {
        getContext: () => ({
          chat,
          chatId: 'chat_e2e_01',
          characterId: 'char_01',
          name1: '旅者',
          extensionSettings,
          saveSettingsDebounced: vi.fn(),
          saveChat: vi.fn(async () => true),
          eventSource: {
            on: (ev: string, fn: (...args: unknown[]) => void) => {
              let set = listeners.get(ev);
              if (!set) {
                set = new Set();
                listeners.set(ev, set);
              }
              set.add(fn);
            },
            removeListener: (ev: string, fn: (...args: unknown[]) => void) => {
              listeners.get(ev)?.delete(fn);
            },
            emit: (ev: string, ...args: unknown[]) => {
              for (const fn of listeners.get(ev) ?? []) fn(...args);
            },
          },
        }),
      },
    };

    const app = createUdbApp({
      getWindow: () => fakeWindow,
    });

    // Before start, SQL read API is not ready
    expect(app.getStatus()).toBe('created');

    await app.start();
    expect(app.getStatus()).toBe('running');

    // Legacy settings migrated without touching legacy namespace
    expect(app.services.settings.getSnapshot().migratedFromLegacy).toBe(true);
    expect(extensionSettings[VNEXT_SETTINGS_NAMESPACE]).toBeDefined();
    expect(
      (extensionSettings['__userscripts'] as Record<string, unknown>)[LEGACY_SETTINGS_NAMESPACE],
    ).toBeDefined();

    // Mounted AutoCardUpdaterAPI exposes runtime-gated SQL read methods
    const api = fakeWindow['AutoCardUpdaterAPI'] as ReturnType<typeof app.getPublicApi>;
    expect(api).toBeDefined();
    expect(typeof api.executeSqlQuery).toBe('function');

    const queryRes = api.executeSqlQuery?.('SELECT name, status FROM characters') as {
      columns: string[];
      values: unknown[][];
    };
    expect(queryRes.columns).toEqual(['name', 'status']);
    expect(queryRes.values).toEqual([['林雾', '探索中']]);

    // Mutate via public CRUD API (writes udb_v3, leaves legacy field untouched).
    // PR-34: insertRow returns the new 1-based data row index (1 seeded row -> 2).
    const inserted = await api.insertRow('人物表', { 姓名: '苏晴', 状态: '同行' });
    expect(inserted).toBe(2);
    expect(chat[1]?.['TavernDB_ACU_IsolatedData']).toBe(legacySerialized);
    expect(chat[1]?.[UDB_V3_MESSAGE_FIELD]).toBeDefined();

    const afterInsert = api.executeSqlQuery?.('SELECT COUNT(*) AS cnt FROM characters') as {
      values: unknown[][];
    };
    expect(afterInsert.values).toEqual([[2]]);

    // Clean disposal removes global API and clears host listeners
    await app.dispose();
    expect(app.getStatus()).toBe('disposed');
    expect('AutoCardUpdaterAPI' in fakeWindow).toBe(false);
    for (const set of listeners.values()) {
      expect(set.size).toBe(0);
    }
  });
});
