import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, HostContext } from '../../src/core/types/host';
import type {
  IsolationTagData,
  StorageBackend,
} from '../../src/core/types/storage';
import type {
  TableDatabase,
  TableMate,
  TableRow,
  TableSheet,
  TableStorageFrameV2,
} from '../../src/core/types/table';
import type { VectorIndexRecord } from '../../src/core/types/vector';
import {
  applyFrameV2Delta,
  encodeFrameV2Delta,
  hasAnyTableData,
  listIsolationKeysOnMessage,
  readIsolatedSlot,
  readSlotStorageFrame,
  writeIsolatedSlot,
} from '../../src/data/storage/frame-codec';
import {
  CHAT_SAVE_DEBOUNCE_MS,
  cleanupDormantIsolationKeys,
  findLatestTableMessage,
  findLatestTableMessageIndex,
  flushPendingChatSave,
  getActiveChatId,
  getActiveChatStorageIdentity,
  getChatArray,
  getChatScopedConfigContainer,
  getChatScopedConfigField,
  getChatSheetGuideContainer,
  getChatMessage,
  hasPendingChatSave,
  listIsolationKeysInChat,
  listTableMessages,
  normalizeChatScopedConfigContainer,
  peekChatScopedConfigContainer,
  peekChatSheetGuideContainer,
  removeIsolationKeyFromChat,
  resetChatSaveSchedulerForTests,
  restoreChatMetadataFields,
  saveChatDebounced,
  saveChatImmediate,
  setChatMessages,
  setChatScopedConfigContainer,
  setChatSheetGuideContainer,
  snapshotChatMetadataFields,
} from '../../src/data/storage/chat-history';
import {
  OptimizationCacheStore,
  VectorHotCache,
  VectorStFilesStorage,
  VectorTempCache,
  buildVectorIndexContentPackPathV2,
  buildVectorIndexFileName,
  buildVectorIndexMirrorManifestPathV2,
  buildVectorIndexSingleSnapshotV2FilePath,
  buildVectorIndexSnapshotFilePath,
  buildVectorIndexStableDirectory,
  buildVectorIndexStableFilePath,
  buildVectorScopeToken,
  buildVectorTempCacheShardKey,
  getVectorFallbackFileKey,
  normalizeVectorScope,
  serializeVectorScope,
} from '../../src/data/storage/caches';

// ─── Fixtures ─────────────────────────────────────────────────────────────

function makeMate(): TableMate {
  return {
    type: 'chatSheets',
    version: 1,
    updateConfigUiSentinel: -1,
    globalInjectionConfig: {
      readableEntryPlacement: { position: 'before_char', depth: 0, order: 1 },
      wrapperPlacement: { position: 'before_char', depth: 0, order: 2 },
    },
  };
}

function makeSheet(name: string, rows: TableRow[], extra: Partial<TableSheet> = {}): TableSheet {
  return {
    uid: `uid_${name}`,
    name,
    sourceData: {
      note: 'note',
      initNode: '',
      deleteNode: '',
      updateNode: '',
      insertNode: '',
      ddl: `CREATE TABLE "${name}" (row_id INTEGER PRIMARY KEY, name TEXT)`,
    },
    content: [['row_id', 'name', 'note'], ...rows],
    updateConfig: { uiSentinel: -1, contextDepth: 0, updateFrequency: 1, batchSize: 3, skipFloors: 0 },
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
      entryPlacement: { position: '', depth: 0, order: 0 },
      extraIndexPlacement: { position: '', depth: 0, order: 0 },
      fixedEntryPlacement: { position: '', depth: 0, order: 0 },
      fixedIndexPlacement: { position: '', depth: 0, order: 0 },
    },
    orderNo: 1,
    ...extra,
  };
}

function makeDb(sheets: Record<string, TableSheet>, mate: TableMate = makeMate()): TableDatabase {
  return { mate, ...sheets };
}

function makeSlot(partial: Partial<IsolationTagData> = {}): IsolationTagData {
  return {
    independentData: {},
    modifiedKeys: [],
    updateGroupKeys: [],
    ...partial,
  };
}

function makeRecord(indexId: string, scope: Partial<VectorIndexRecord['scope']> = {}, extra: Partial<VectorIndexRecord> = {}): VectorIndexRecord {
  return {
    indexId,
    scope: {
      chatKey: 'chat-1',
      isolationKey: 'default',
      sourceTableKey: 'summary',
      ...scope,
    },
    embedding: { endpointFingerprint: 'ep', model: 'm', dimension: 3, sourceTextVersion: 1 },
    rows: [],
    chunks: [],
    updatedAt: 1,
    ...extra,
  };
}

function createStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  const storage = {
    getItem: (key: string) => (data.has(key) ? data.get(key)! : null),
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
    data,
  };
  return storage;
}

function isStorageBackend(value: unknown): value is StorageBackend {
  const candidate = value as StorageBackend;
  return typeof candidate?.getItem === 'function' && typeof candidate?.setItem === 'function';
}

void isStorageBackend;

// ─── frame-codec: v1 container codec ──────────────────────────────────────

describe('frame-codec: isolated slot container', () => {
  it('reads and writes v1 snapshot slots while preserving other isolation keys', () => {
    const msg: ChatMessage = {};
    const alphaSheet = makeSheet('角色表', [['1', '主角', 'a']]);
    const betaSheet = makeSheet('物品表', [['1', '剑', 'b']]);
    const alpha = makeSlot({
      independentData: { sheet_alpha: alphaSheet },
      modifiedKeys: ['sheet_alpha'],
      updateGroupKeys: ['sheet_alpha'],
      _acu_storage_mode: 'checkpoint',
      _acu_storage_version: 1,
    });
    const beta = makeSlot({
      independentData: { sheet_beta: betaSheet },
      modifiedKeys: ['sheet_beta'],
      updateGroupKeys: [],
      _acu_storage_mode: 'checkpoint',
      _acu_storage_version: 1,
    });

    expect(writeIsolatedSlot(msg, 'alpha', alpha)).toBe(true);
    expect(writeIsolatedSlot(msg, 'beta', beta)).toBe(true);
    expect(writeIsolatedSlot(msg, 'alpha', alpha)).toBe(false);

    expect(Array.isArray(msg.TavernDB_ACU_IsolatedData)).toBe(false);
    expect(readIsolatedSlot(msg, 'alpha')).toEqual(alpha);
    expect(readIsolatedSlot(msg, 'beta')).toEqual(beta);
    expect(listIsolationKeysOnMessage(msg)).toEqual(['alpha', 'beta']);
    expect(hasAnyTableData(msg, 'alpha')).toBe(true);
    expect(hasAnyTableData(msg, 'beta')).toBe(true);
    expect(hasAnyTableData(msg, 'gamma')).toBe(false);

    // Default slot is a valid distinct key from '' vs named slots.
    const defaultSlot = makeSlot({
      independentData: { sheet_default: makeSheet('默认表', [['1', '默认', '']]) },
      modifiedKeys: ['sheet_default'],
    });
    expect(writeIsolatedSlot(msg, '', defaultSlot)).toBe(true);
    expect(readIsolatedSlot(msg, '')).toEqual(defaultSlot);
    expect(listIsolationKeysOnMessage(msg)).toEqual(['alpha', 'beta', '']);
    expect(readIsolatedSlot(msg, 'alpha')?.independentData.sheet_alpha).toEqual(alphaSheet);
  });

  it('removes a slot and deletes the container field when it becomes empty', () => {
    const msg: ChatMessage = {};
    const slot = makeSlot({ independentData: { sheet_x: makeSheet('x', [['1', 'x', '']]) } });
    writeIsolatedSlot(msg, 'alpha', slot);
    expect(writeIsolatedSlot(msg, 'beta', makeSlot({ modifiedKeys: ['sheet_y'] }))).toBe(true);

    expect(writeIsolatedSlot(msg, 'alpha', null)).toBe(true);
    expect(readIsolatedSlot(msg, 'alpha')).toBeNull();
    expect(readIsolatedSlot(msg, 'beta')).not.toBeNull();
    expect(writeIsolatedSlot(msg, 'alpha', null)).toBe(false);

    expect(writeIsolatedSlot(msg, 'beta', null)).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(msg, 'TavernDB_ACU_IsolatedData')).toBe(false);
    expect(writeIsolatedSlot(msg, 'beta', null)).toBe(false);
  });

  it('parses legacy JSON-string containers, preserves other slots, and converts to an object', () => {
    const existing = makeSlot({
      independentData: { sheet_a: makeSheet('A', [['1', 'a', '']]) },
      updatedAt: undefined,
    } as Partial<IsolationTagData>);
    const msg: ChatMessage = {
      TavernDB_ACU_IsolatedData: JSON.stringify({ alpha: existing, other: { modifiedKeys: ['sheet_k'] } }),
    };

    const next = makeSlot({ independentData: { sheet_b: makeSheet('B', [['2', 'b', '']]) } });
    expect(writeIsolatedSlot(msg, 'beta', next)).toBe(true);
    expect(typeof msg.TavernDB_ACU_IsolatedData).toBe('object');
    expect(readIsolatedSlot(msg, 'alpha')).toEqual(existing);
    expect(readIsolatedSlot(msg, 'beta')).toEqual(next);
    expect(readIsolatedSlot(msg, 'other')?.modifiedKeys).toEqual(['sheet_k']);
    expect(listIsolationKeysOnMessage(msg)).toEqual(['alpha', 'other', 'beta']);
  });

  it('aborts writes on a corrupt non-empty string container and preserves the original value', () => {
    const msg: ChatMessage = { TavernDB_ACU_IsolatedData: '{broken-json' };
    expect(() => writeIsolatedSlot(msg, 'alpha', makeSlot())).toThrow('存档容器无法解析');
    expect(msg.TavernDB_ACU_IsolatedData).toBe('{broken-json');
    expect(readIsolatedSlot(msg, 'alpha')).toBeNull();
    expect(listIsolationKeysOnMessage(msg)).toEqual([]);
  });

  it('replaces non-object container payloads with a fresh container on write', () => {
    const arrayMsg: ChatMessage = { TavernDB_ACU_IsolatedData: [1, 2] as unknown as IsolationContainer };
    expect(writeIsolatedSlot(arrayMsg, 'alpha', makeSlot({ modifiedKeys: ['sheet_a'] }))).toBe(true);
    expect(readIsolatedSlot(arrayMsg, 'alpha')?.modifiedKeys).toEqual(['sheet_a']);
    expect(listIsolationKeysOnMessage(arrayMsg)).toEqual(['alpha']);
  });

  it('ignores corrupt containers on read without throwing', () => {
    expect(readIsolatedSlot({ TavernDB_ACU_IsolatedData: 'not json' }, '')).toBeNull();
    expect(readIsolatedSlot({ TavernDB_ACU_IsolatedData: '[]' }, '')).toBeNull();
    expect(listIsolationKeysOnMessage({ TavernDB_ACU_IsolatedData: 42 })).toEqual([]);
  });

  it('reads frameV2 as a read-side alias of storageFrame and keeps frames lossless', () => {
    const frame: TableStorageFrameV2 = { version: 2, logEntries: [] };
    const aliasSlot = makeSlot({ frameV2: frame, _acu_storage_version: 2 });
    expect(readSlotStorageFrame(aliasSlot)).toEqual(frame);

    const msg: ChatMessage = {};
    const persisted = makeSlot({ storageFrame: frame, _acu_storage_version: 2 });
    writeIsolatedSlot(msg, 'alpha', persisted);
    expect(readSlotStorageFrame(readIsolatedSlot(msg, 'alpha'))).toEqual(frame);
    expect(readIsolatedSlot(msg, 'alpha')?.storageFrame).toEqual(frame);
    expect(hasAnyTableData(msg, 'alpha')).toBe(true);
  });

  it('treats damaged partial V2 markers as table data evidence but ignores vector-only slots', () => {
    const partial = makeSlot({ storageFrame: { logEntries: [] } as unknown as TableStorageFrameV2 });
    expect(hasAnyTableData({ TavernDB_ACU_IsolatedData: { alpha: partial } }, 'alpha')).toBe(true);
    const versionMarker = makeSlot({ _acu_storage_version: 2 });
    expect(hasAnyTableData({ TavernDB_ACU_IsolatedData: { alpha: versionMarker } }, 'alpha')).toBe(true);

    const vectorOnly = makeSlot({
      vectorMemoryState: { something: true },
      summaryVectorIndexState: { indexId: 'x' },
      summaryVectorIndexManifest: { indexId: 'x' },
    });
    expect(hasAnyTableData({ TavernDB_ACU_IsolatedData: { alpha: vectorOnly } }, 'alpha')).toBe(false);
    expect(hasAnyTableData({ TavernDB_ACU_IsolatedData: { alpha: vectorOnly } })).toBe(false);

    const deltaV1 = makeSlot({
      _acu_storage_mode: 'delta',
      incrementalData: { sheet_a: { sheetUid: 'uid_a', rowDeltas: [{ row_id: '1', op: 'delete' }] } },
    });
    expect(hasAnyTableData({ TavernDB_ACU_IsolatedData: { alpha: deltaV1 } }, 'alpha')).toBe(true);
  });

  it('separates isolation keys across different messages containing the same data shape', () => {
    const chat: ChatMessage[] = [
      { is_user: false, TavernDB_ACU_IsolatedData: { alpha: makeSlot({ independentData: { sheet_a: makeSheet('A', [['1', 'a', '']]) } }) } },
      { is_user: false, TavernDB_ACU_IsolatedData: { beta: makeSlot({ independentData: { sheet_b: makeSheet('B', [['2', 'b', '']]) } }) } },
    ];
    expect(hasAnyTableData(chat[0], 'alpha')).toBe(true);
    expect(hasAnyTableData(chat[0], 'beta')).toBe(false);
    expect(hasAnyTableData(chat[1], 'beta')).toBe(true);
    expect(hasAnyTableData(chat[1], 'alpha')).toBe(false);
    expect(listIsolationKeysInChat(chat)).toEqual(['alpha', 'beta']);
  });
});

// ─── frame-codec: legacy flat-key fallback ────────────────────────────────

describe('frame-codec: legacy flat-key fallback', () => {
  it('builds a synthetic legacy slot from top-level fields when identity matches', () => {
    const sheet = makeSheet('旧表', [['1', '旧', '']]);
    const msg: ChatMessage = {
      is_user: false,
      TavernDB_ACU_Identity: 'alpha',
      TavernDB_ACU_IndependentData: { sheet_old: sheet },
      TavernDB_ACU_ModifiedKeys: ['sheet_old'],
      TavernDB_ACU_UpdateGroupKeys: ['sheet_old'],
    };

    const slot = readIsolatedSlot(msg, 'alpha');
    expect(slot).not.toBeNull();
    expect(slot?._acu_storage_mode).toBe('legacy');
    expect(slot?.independentData).toEqual({ sheet_old: sheet });
    expect(slot?.modifiedKeys).toEqual(['sheet_old']);
    expect(slot?.updateGroupKeys).toEqual(['sheet_old']);
    // Synthetic fallback must not alias the message's nested sheet objects.
    expect(slot?.independentData.sheet_old).not.toBe(sheet);

    expect(readIsolatedSlot(msg, 'beta')).toBeNull();
    expect(readIsolatedSlot(msg, '')).toBeNull();
    expect(hasAnyTableData(msg, 'alpha')).toBe(true);
    expect(hasAnyTableData(msg, 'beta')).toBe(false);
    expect(hasAnyTableData(msg)).toBe(true);
    expect(listIsolationKeysOnMessage(msg)).toEqual(['alpha']);
  });

  it('matches the default slot only when identity is absent and maps Data/SummaryData sheets', () => {
    const stdSheet = makeSheet('标准表', [['1', '标准', '']]);
    const summarySheet = makeSheet('纪要表', [['1', '纪要', '']]);
    const msg: ChatMessage = {
      is_user: false,
      TavernDB_ACU_Data: { sheet_std: stdSheet },
      TavernDB_ACU_SummaryData: { sheet_sum: summarySheet },
      TavernDB_ACU_ModifiedKeys: ['sheet_std'],
    };

    const slot = readIsolatedSlot(msg, '');
    expect(slot).not.toBeNull();
    expect(Object.keys(slot!.independentData).sort()).toEqual(['sheet_std', 'sheet_sum']);
    expect(slot!.modifiedKeys).toEqual(['sheet_std']);
    expect(readIsolatedSlot(msg, 'alpha')).toBeNull();
    expect(listIsolationKeysOnMessage(msg)).toEqual(['']);
    expect(hasAnyTableData(msg, '')).toBe(true);
  });

  it('prefers a container slot over legacy flat fields for the same key', () => {
    const containerSlot = makeSlot({ independentData: { sheet_new: makeSheet('新', [['1', '新', '']]) } });
    const msg: ChatMessage = {
      TavernDB_ACU_Identity: 'alpha',
      TavernDB_ACU_IndependentData: { sheet_old: makeSheet('旧', [['1', '旧', '']]) },
      TavernDB_ACU_IsolatedData: { alpha: containerSlot },
    };
    expect(readIsolatedSlot(msg, 'alpha')).toBe(containerSlot);
    expect(listIsolationKeysOnMessage(msg)).toEqual(['alpha']);
  });

  it('does not treat identity-only or empty legacy fields as table data', () => {
    const msg: ChatMessage = { TavernDB_ACU_Identity: 'alpha' };
    expect(readIsolatedSlot(msg, 'alpha')).toBeNull();
    expect(hasAnyTableData(msg, 'alpha')).toBe(false);
    expect(listIsolationKeysOnMessage(msg)).toEqual([]);

    const emptyLegacy: ChatMessage = { TavernDB_ACU_IndependentData: {} };
    expect(readIsolatedSlot(emptyLegacy, '')).toBeNull();
    expect(hasAnyTableData(emptyLegacy, '')).toBe(false);
  });
});

// ─── frame-codec: V2 delta encoding / applying ────────────────────────────

describe('frame-codec: V2 delta frames', () => {
  const baseSheetA = makeSheet('角色', [
    ['1', '主角', 'false'],
    ['2', '配角', 'false'],
    ['3', '路人', 'false'],
  ], { orderNo: 1 });
  const baseSheetB = makeSheet('物品', [
    ['10', '木剑', '1'],
    ['11', '布衣', '1'],
  ], { orderNo: 2 });

  function makeBase(): TableDatabase {
    return makeDb({
      sheet_a: structuredClone(baseSheetA),
      sheet_b: structuredClone(baseSheetB),
    });
  }

  it('emits a full checkpoint frame when there is no previous database', () => {
    const next = makeBase();
    const frame = encodeFrameV2Delta(null, next, { createdAt: 1234, checkpointReason: 'migration' });
    expect(frame.version).toBe(2);
    expect(frame.logEntries).toEqual([]);
    expect(frame.checkpoint?.kind).toBe('full');
    expect(frame.checkpoint?.createdAt).toBe(1234);
    expect(frame.checkpoint?.reason).toBe('migration');
    expect(frame.checkpoint?.data).toEqual(next);

    // Losslessness: mutation of the source after encoding does not leak into the frame.
    next.sheet_a.content.push(['4', '新行', 'false']);
    expect(frame.checkpoint?.data.sheet_a.content).toHaveLength(4);

    const applied = applyFrameV2Delta(null, frame);
    expect(applied).toEqual(makeBase());
  });

  it('encodes compact row diffs for cell edits, inserts, and deletes without full sheet replacement', () => {
    const prev = makeBase();
    const next = makeBase();
    next.sheet_a.content = [
      ['row_id', 'name', 'note'],
      ['1', '主角', 'true'],
      ['3', '路人', 'false'],
      ['4', '新角色', 'false'],
    ];
    const frame = encodeFrameV2Delta(prev, next, { createdAt: 1000, seq: 7, source: 'auto_fill' });

    expect(frame.checkpoint).toBeUndefined();
    expect(frame.logEntries).toHaveLength(1);
    const entry = frame.logEntries[0];
    expect(entry.seq).toBe(7);
    expect(entry.source).toBe('auto_fill');
    expect(entry.changedSheetKeys).toEqual(['sheet_a']);
    expect(entry.filledSheetKeys).toEqual([]);
    expect(entry.operations.every((op) => op.kind === 'row_upsert' || op.kind === 'row_delete')).toBe(true);
    expect(entry.operations).toEqual([
      { kind: 'row_upsert', sheetKey: 'sheet_a', rowId: '1', cells: ['1', '主角', 'true'] },
      { kind: 'row_upsert', sheetKey: 'sheet_a', rowId: '4', cells: ['4', '新角色', 'false'] },
      { kind: 'row_delete', sheetKey: 'sheet_a', rowId: '2' },
    ]);

    const applied = applyFrameV2Delta(prev, frame);
    expect(applied).toEqual(next);
    // Base database must not be mutated by apply.
    expect(prev.sheet_a.content).toHaveLength(4);
    expect(prev.sheet_a.content[1]).toEqual(['1', '主角', 'false']);
    // The encoded delta payload is much smaller than a full data snapshot.
    expect(JSON.stringify(frame).length).toBeLessThan(JSON.stringify(next).length);
  });

  it('keeps auto-numbered single-row edits compact even on large sheets', () => {
    const rows: TableRow[] = [];
    for (let index = 1; index <= 80; index += 1) rows.push([String(index), `第${index}条`, String(index)]);
    const sheet = makeSheet('纪要表', rows, { orderNo: 1 });
    const prev = makeDb({ sheet_summary: sheet });
    const next = makeDb({ sheet_summary: makeSheet('纪要表', rows.map((row, i) => (i === 39 ? [row[0], row[1], '999'] : [...row])), { orderNo: 1 }) });

    const frame = encodeFrameV2Delta(prev, next);
    const operations = frame.logEntries[0].operations;
    expect(operations).toHaveLength(1);
    expect(operations[0]).toEqual({ kind: 'row_upsert', sheetKey: 'sheet_summary', rowId: '40', cells: ['40', '第40条', '999'] });
    expect(applyFrameV2Delta(prev, frame)).toEqual(next);
    expect(JSON.stringify(frame).length).toBeLessThan(JSON.stringify(prev).length / 4);
  });

  it('encodes metadata-only updates as meta_update and updates sourceData without ddl', () => {
    const prev = makeBase();
    const next = makeBase();
    next.sheet_b = {
      ...baseSheetB,
      name: '物品表',
      orderNo: 9,
      updateConfig: { ...baseSheetB.updateConfig, batchSize: 5 },
      sourceData: { ...baseSheetB.sourceData, note: '新备注', tableAliases: ['items'] },
    };
    const frame = encodeFrameV2Delta(prev, next);
    const operations = frame.logEntries[0].operations;
    expect(operations).toEqual([{
      kind: 'meta_update',
      sheetKey: 'sheet_b',
      meta: {
        name: '物品表',
        orderNo: 9,
        updateConfig: { ...baseSheetB.updateConfig, batchSize: 5 },
        sourceData: { note: '新备注', tableAliases: ['items'] },
      },
    }]);
    expect(applyFrameV2Delta(prev, frame)).toEqual(next);
    expect(frame.logEntries[0].changedSheetKeys).toEqual(['sheet_b']);
  });

  it('falls back to sheet_replace when structure, uid, headers, or row order changes', () => {
    // Row inserted in the middle: append-only row_upsert replay would reorder rows.
    const middleInsertPrev = makeDb({
      sheet_a: makeSheet('A', [['1', '一', ''], ['2', '二', '']]),
    });
    const middleInsertNext = makeDb({
      sheet_a: makeSheet('A', [['1', '一', ''], ['3', '三', ''], ['2', '二', '']]),
    });
    const middleFrame = encodeFrameV2Delta(middleInsertPrev, middleInsertNext);
    expect(middleFrame.logEntries[0].operations).toEqual([{
      kind: 'sheet_replace',
      sheetKey: 'sheet_a',
      sheet: middleInsertNext.sheet_a,
      reason: 'system',
    }]);
    expect(applyFrameV2Delta(middleInsertPrev, middleFrame)).toEqual(middleInsertNext);

    // Header change.
    const headerPrev = makeDb({ sheet_a: makeSheet('A', [['1', '一', '']]) });
    const headerNext = makeDb({
      sheet_a: makeSheet('A', [], { content: [['row_id', 'name', 'note', 'extra'], ['1', '一', '', '']] }),
    });
    expect(encodeFrameV2Delta(headerPrev, headerNext).logEntries[0].operations[0].kind).toBe('sheet_replace');
    expect(applyFrameV2Delta(headerPrev, encodeFrameV2Delta(headerPrev, headerNext))).toEqual(headerNext);

    // uid change.
    const uidNext = makeBase();
    uidNext.sheet_a.uid = 'other_uid';
    expect(encodeFrameV2Delta(makeBase(), uidNext).logEntries[0].operations[0].kind).toBe('sheet_replace');
    expect(applyFrameV2Delta(makeBase(), encodeFrameV2Delta(makeBase(), uidNext))).toEqual(uidNext);

    // Duplicate row ids or whitespace-padded ids are not replay-safe.
    const dupNext = makeBase();
    dupNext.sheet_a.content = [['row_id', 'name', 'note'], ['1', 'a', ''], ['1', 'b', '']];
    expect(encodeFrameV2Delta(makeBase(), dupNext).logEntries[0].operations[0].kind).toBe('sheet_replace');
    expect(applyFrameV2Delta(makeBase(), encodeFrameV2Delta(makeBase(), dupNext))).toEqual(dupNext);
  });

  it('falls back to sheet_replace when sourceData.ddl or removed sourceData keys change', () => {
    const prev = makeDb({ sheet_a: { ...baseSheetA, sourceData: { ...baseSheetA.sourceData, tableAliases: ['a'] } } });
    const ddlChanged = makeDb({
      sheet_a: { ...prev.sheet_a, sourceData: { ...prev.sheet_a.sourceData, ddl: 'CREATE TABLE t2 (row_id INTEGER PRIMARY KEY)' } },
    });
    expect(encodeFrameV2Delta(prev, ddlChanged).logEntries[0].operations[0].kind).toBe('sheet_replace');
    expect(applyFrameV2Delta(prev, encodeFrameV2Delta(prev, ddlChanged))).toEqual(ddlChanged);

    const { tableAliases: _removed, ...sourceWithoutAliases } = prev.sheet_a.sourceData;
    const keyRemoved = makeDb({ sheet_a: { ...prev.sheet_a, sourceData: sourceWithoutAliases } });
    expect(encodeFrameV2Delta(prev, keyRemoved).logEntries[0].operations[0].kind).toBe('sheet_replace');
    expect(applyFrameV2Delta(prev, encodeFrameV2Delta(prev, keyRemoved))).toEqual(keyRemoved);
  });

  it('handles added sheets with sheet_replace and removed sheets or mate changes with data_replace', () => {
    const prev = makeBase();
    const added = makeBase();
    added.sheet_c = makeSheet('新表', [['1', '新', '']], { orderNo: 3 });
    const addedFrame = encodeFrameV2Delta(prev, added);
    expect(addedFrame.logEntries[0].operations).toEqual([{
      kind: 'sheet_replace',
      sheetKey: 'sheet_c',
      sheet: added.sheet_c,
      reason: 'system',
    }]);
    expect(addedFrame.logEntries[0].changedSheetKeys).toEqual(['sheet_c']);
    expect(applyFrameV2Delta(prev, addedFrame)).toEqual(added);

    const removed = makeBase();
    delete removed.sheet_b;
    const removedFrame = encodeFrameV2Delta(prev, removed);
    expect(removedFrame.logEntries[0].operations[0].kind).toBe('data_replace');
    expect(removedFrame.logEntries[0].changedSheetKeys).toEqual(['sheet_b']);
    expect(applyFrameV2Delta(prev, removedFrame)).toEqual(removed);

    const mateChanged = makeBase();
    mateChanged.mate = { ...makeMate(), version: 2 };
    const mateFrame = encodeFrameV2Delta(prev, mateChanged);
    expect(mateFrame.logEntries[0].operations[0].kind).toBe('data_replace');
    expect(applyFrameV2Delta(prev, mateFrame)).toEqual(mateChanged);
  });

  it('returns an empty log for equal databases and forceCheckpoint switches to a checkpoint', () => {
    const base = makeBase();
    const noop = encodeFrameV2Delta(base, makeBase());
    expect(noop.logEntries).toEqual([]);
    expect(applyFrameV2Delta(base, noop)).toEqual(base);

    const forced = encodeFrameV2Delta(base, base, { forceCheckpoint: true, checkpointReason: 'manual', createdAt: 55 });
    expect(forced.checkpoint?.reason).toBe('manual');
    expect(forced.checkpoint?.createdAt).toBe(55);
    expect(forced.logEntries).toEqual([]);
    expect(applyFrameV2Delta(base, forced)).toEqual(base);
  });

  it('honors maxRowPatchesPerSheet before falling back to sheet_replace', () => {
    const prevRows: TableRow[] = [];
    for (let index = 1; index <= 12; index += 1) prevRows.push([String(index), `v${index}`, '']);
    const prev = makeDb({ sheet_a: makeSheet('A', prevRows) });
    const nextRows: TableRow[] = prevRows.map((row) => [row[0], `${row[1]}-new`, row[2]]);
    const next = makeDb({ sheet_a: makeSheet('A', nextRows) });

    const defaultFrame = encodeFrameV2Delta(prev, next);
    expect(defaultFrame.logEntries[0].operations).toHaveLength(1);
    expect(defaultFrame.logEntries[0].operations[0].kind).toBe('sheet_replace');
    expect(applyFrameV2Delta(prev, defaultFrame)).toEqual(next);

    const raisedFrame = encodeFrameV2Delta(prev, next, { maxRowPatchesPerSheet: 20 });
    expect(raisedFrame.logEntries[0].operations.every((op) => op.kind === 'row_upsert')).toBe(true);
    expect(raisedFrame.logEntries[0].operations).toHaveLength(12);
    expect(applyFrameV2Delta(prev, raisedFrame)).toEqual(next);
  });

  it('applies hand-built frames with row patches, metadata patches, per-sheet checkpoints, and history wrappers', () => {
    const base = makeBase();
    const frame: TableStorageFrameV2 = {
      version: 2,
      perSheetCheckpoints: {
        sheet_b: {
          kind: 'sheet_full',
          createdAt: 1,
          reason: 'schema_change',
          sheetKey: 'sheet_b',
          data: makeSheet('物品', [['20', '铁剑', '2']], { orderNo: 2 }),
        },
      },
      logEntries: [
        {
          seq: 2,
          entryId: 'e2',
          createdAt: 2,
          source: 'system',
          targetMessageIndex: 3,
          aiFloor: 2,
          filledSheetKeys: ['sheet_a'],
          changedSheetKeys: ['sheet_a'],
          operations: [
            { kind: 'row_upsert', sheetKey: 'sheet_a', rowId: '1', cells: ['1', '勇者', 'true'] },
            { kind: 'row_delete', sheetKey: 'sheet_a', rowId: '3' },
            { kind: 'row_upsert', sheetKey: 'sheet_a', rowId: '9', cells: ['9', '追加', 'false'] },
            { kind: 'meta_update', sheetKey: 'sheet_a', meta: { name: '角色表', orderNo: 5 } },
          ],
        },
        {
          seq: 1,
          entryId: 'e1',
          createdAt: 1,
          source: 'system',
          targetMessageIndex: 2,
          aiFloor: 1,
          filledSheetKeys: [],
          changedSheetKeys: ['sheet_a'],
          operations: [
            { kind: 'meta_update', sheetKey: 'sheet_a', meta: { name: '旧名' } },
          ],
        },
      ],
    };

    const applied = applyFrameV2Delta(base, frame);
    expect(applied.sheet_b.content).toEqual([['row_id', 'name', 'note'], ['20', '铁剑', '2']]);
    expect(applied.sheet_a.content).toEqual([
      ['row_id', 'name', 'note'],
      ['1', '勇者', 'true'],
      ['2', '配角', 'false'],
      ['9', '追加', 'false'],
    ]);
    expect(applied.sheet_a.name).toBe('角色表');
    expect(applied.sheet_a.orderNo).toBe(5);

    // History delta wrapper unwraps `.frame`.
    const wrapped = {
      version: 2 as const,
      kind: 'delta_frame' as const,
      messageIndex: 4,
      aiFloor: 3,
      frame: {
        version: 2 as const,
        logEntries: [{
          seq: 1,
          entryId: 'e',
          createdAt: 1,
          source: 'system' as const,
          targetMessageIndex: 4,
          aiFloor: 3,
          filledSheetKeys: [],
          changedSheetKeys: ['sheet_a'],
          operations: [{ kind: 'row_delete' as const, sheetKey: 'sheet_a', rowId: '1' }],
        }],
      },
    };
    expect(applyFrameV2Delta(base, wrapped).sheet_a.content).toEqual([
      ['row_id', 'name', 'note'],
      ['2', '配角', 'false'],
      ['3', '路人', 'false'],
    ]);

    // Legacy patches are applied when operations are absent.
    const legacyFrame: TableStorageFrameV2 = {
      version: 2,
      logEntries: [{
        seq: 1,
        entryId: 'legacy',
        createdAt: 1,
        source: 'system',
        targetMessageIndex: 1,
        aiFloor: 1,
        filledSheetKeys: [],
        changedSheetKeys: ['sheet_a'],
        operations: [],
        patches: [{ kind: 'row_delete', sheetKey: 'sheet_a', rowId: '2' }],
      }],
    };
    expect(applyFrameV2Delta(base, legacyFrame).sheet_a.content.map((row) => row[0])).toEqual(['row_id', '1', '3']);
  });

  it('supports legacy row_upsert-as-delete and rejects invalid patch payloads', () => {
    const base = makeBase();
    const legacyDeleteFrame: TableStorageFrameV2 = {
      version: 2,
      logEntries: [{
        seq: 1,
        entryId: 'd',
        createdAt: 1,
        source: 'system',
        targetMessageIndex: 1,
        aiFloor: 1,
        filledSheetKeys: [],
        changedSheetKeys: ['sheet_a'],
        operations: [{ kind: 'row_upsert', sheetKey: 'sheet_a', rowId: '2', cells: ['', '', ''] }],
      }],
    };
    expect(applyFrameV2Delta(base, legacyDeleteFrame).sheet_a.content.map((row) => row[0])).toEqual(['row_id', '1', '3']);

    expect(() => applyFrameV2Delta(null, { version: 2, logEntries: [] })).toThrow('缺少基底数据库');
    const badWidth: TableStorageFrameV2 = {
      version: 2,
      logEntries: [{
        seq: 1,
        entryId: 'bad',
        createdAt: 1,
        source: 'system',
        targetMessageIndex: 1,
        aiFloor: 1,
        filledSheetKeys: [],
        changedSheetKeys: ['sheet_a'],
        operations: [{ kind: 'row_upsert', sheetKey: 'sheet_a', rowId: '1', cells: ['1', 'too-short'] }],
      }],
    };
    expect(() => applyFrameV2Delta(base, badWidth)).toThrow('行宽不匹配');
    expect(() => applyFrameV2Delta(base, {
      version: 2,
      logEntries: [{
        seq: 1,
        entryId: 'ddl',
        createdAt: 1,
        source: 'system',
        targetMessageIndex: 1,
        aiFloor: 1,
        filledSheetKeys: [],
        changedSheetKeys: [],
        operations: [{
          kind: 'meta_update',
          sheetKey: 'sheet_a',
          meta: { sourceData: { ddl: 'DROP TABLE x' } as never },
        }],
      }],
    })).toThrow('sourceData.ddl');
    expect(() => applyFrameV2Delta(base, {
      version: 2,
      logEntries: [{
        seq: 1,
        entryId: 'sql',
        createdAt: 1,
        source: 'system',
        targetMessageIndex: 1,
        aiFloor: 1,
        filledSheetKeys: [],
        changedSheetKeys: [],
        operations: [{ kind: 'sql_batch', statements: ['DELETE FROM t'] }],
      }],
    })).toThrow('不支持的操作类型');
  });

  it('supports delta frames in slots end-to-end with isolation separation', () => {
    const prev = makeBase();
    const next = makeBase();
    next.sheet_a.content[1] = ['1', '主角', 'true'];
    const frame = encodeFrameV2Delta(prev, next, { targetMessageIndex: 5, aiFloor: 5 });

    const msg: ChatMessage = {};
    writeIsolatedSlot(msg, 'alpha', makeSlot({ storageFrame: frame, _acu_storage_version: 2 }));
    const slot = readIsolatedSlot(msg, 'alpha');
    expect(slot).not.toBeNull();
    expect(readSlotStorageFrame(slot)?.logEntries).toHaveLength(1);
    expect(applyFrameV2Delta(prev, readSlotStorageFrame(slot)!)).toEqual(next);
    expect(readIsolatedSlot(msg, 'beta')).toBeNull();
  });
});

// ─── chat-history ─────────────────────────────────────────────────────────

describe('chat-history: host context, saves, lookup and cleanup', () => {
  let context: HostContext;

  function installContext(overrides: Partial<HostContext> = {}): HostContext {
    context = {
      chat: [],
      chatMetadata: {},
      getCurrentChatId: () => 'chat-1',
      saveChat: vi.fn(async () => undefined),
      updateChatMetadata: vi.fn(),
      setChatMessages: vi.fn(async () => undefined),
      ...overrides,
    };
    vi.stubGlobal('SillyTavern', { getContext: () => context });
    return context;
  }

  beforeEach(() => {
    resetChatSaveSchedulerForTests();
    vi.useFakeTimers();
    installContext();
  });

  afterEach(() => {
    resetChatSaveSchedulerForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('reads live chat messages and chat ids from the host context', async () => {
    const chat: ChatMessage[] = [{ is_user: true, mes: 'hi' }, { is_user: false, mes: 'hello' }];
    const host = installContext({ chat });
    expect(getChatArray()).toBe(chat);
    expect(getChatMessage(0)?.mes).toBe('hi');
    expect(getChatMessage(5)).toBeNull();
    expect(getChatMessage(-1)).toBeNull();
    expect(getActiveChatId()).toBe('chat-1');
    expect(getActiveChatStorageIdentity(chat)).toBe('chat-1');

    const result = await setChatMessages(chat, { refresh: 'none' });
    expect(result).toBe(true);
    expect(host.setChatMessages).toHaveBeenCalledWith(chat, { refresh: 'none' });

    installContext({ chat, getCurrentChatId: undefined, chatId: undefined, setChatMessages: undefined });
    expect(getActiveChatStorageIdentity(chat)).toBe('__host_without_chat_id__');
    expect(getActiveChatStorageIdentity([])).toBe('');
    expect(await setChatMessages(chat)).toBe(false);
  });

  it('debounces chat saves and coalesces multiple marks into one host call', async () => {
    const host = installContext();
    saveChatDebounced(100);
    saveChatDebounced(100);
    expect(hasPendingChatSave()).toBe(true);
    expect(host.saveChat).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(99);
    expect(host.saveChat).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(host.saveChat).toHaveBeenCalledTimes(1);
    expect(hasPendingChatSave()).toBe(false);

    // Default debounce delay exported and used.
    expect(CHAT_SAVE_DEBOUNCE_MS).toBeGreaterThan(0);
  });

  it('saves immediately, cancels pending debounce, and keeps dirty state after failures', async () => {
    const host = installContext();
    saveChatDebounced(1000);
    await saveChatImmediate();
    expect(host.saveChat).toHaveBeenCalledTimes(1);
    expect(hasPendingChatSave()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(host.saveChat).toHaveBeenCalledTimes(1);

    const failingHost = installContext({
      saveChat: vi.fn(async () => { throw new Error('disk full'); }),
    });
    saveChatDebounced(50);
    await vi.advanceTimersByTimeAsync(50);
    expect(failingHost.saveChat).toHaveBeenCalledTimes(1);
    expect(hasPendingChatSave()).toBe(true);

    // flush is best-effort and retries the pending save.
    await flushPendingChatSave();
    expect(failingHost.saveChat).toHaveBeenCalledTimes(2);
    expect(hasPendingChatSave()).toBe(true);

    // Host without saveChat: strict immediate rejects, flush stays silent.
    installContext({ saveChat: undefined });
    await expect(saveChatImmediate()).rejects.toThrow('saveChat 不可用');
    await expect(flushPendingChatSave()).resolves.toBeUndefined();
    expect(hasPendingChatSave()).toBe(true);
  });

  it('finds latest and indexed table-data messages including hidden data-bearing floors', () => {
    const alphaSheet = makeSheet('A', [['1', 'a', '']]);
    const chat: ChatMessage[] = [
      { is_user: true, mes: 'u0' },
      { is_user: false, mes: 'ai1', TavernDB_ACU_IsolatedData: { alpha: makeSlot({ independentData: { sheet_a: alphaSheet } }) } },
      { is_user: true, mes: 'u1' },
      { is_user: false, is_system: true, mes: 'hidden', TavernDB_ACU_IsolatedData: { alpha: makeSlot({ independentData: { sheet_a: alphaSheet } }) } },
      { is_user: false, mes: 'beta-only', TavernDB_ACU_IsolatedData: { beta: makeSlot({ independentData: { sheet_b: makeSheet('B', [['1', 'b', '']]) } }) } },
      { is_user: false, mes: 'legacy', TavernDB_ACU_Identity: 'alpha', TavernDB_ACU_IndependentData: { sheet_a: alphaSheet } },
    ];

    const locations = listTableMessages(chat, 'alpha');
    expect(locations.map((item) => item.index)).toEqual([1, 3, 5]);
    // Wide AI-floor ordinal counts every AI floor in chat[0..index]; hidden floors do not advance it.
    expect(locations.map((item) => item.aiFloor)).toEqual([1, 1, 3]);

    const latest = findLatestTableMessage(chat, 'alpha');
    expect(latest?.index).toBe(5);
    expect(latest?.slot._acu_storage_mode).toBe('legacy');
    expect(findLatestTableMessageIndex(chat, 'alpha')).toBe(5);
    expect(findLatestTableMessageIndex(chat, 'beta')).toBe(4);
    expect(findLatestTableMessageIndex(chat, 'gamma')).toBe(-1);

    // Index bounds restrict scans to a floor window.
    expect(findLatestTableMessageIndex(chat, 'alpha', { maxIndex: 3 })).toBe(3);
    expect(listTableMessages(chat, 'alpha', { minIndex: 2, maxIndex: 4 }).map((item) => item.index)).toEqual([3]);
    expect(findLatestTableMessage(chat, 'alpha', { minIndex: 2, maxIndex: 4 })?.index).toBe(3);

    // User messages are skipped unless explicitly requested.
    const userData: ChatMessage = {
      is_user: true,
      TavernDB_ACU_IsolatedData: { alpha: makeSlot({ independentData: { sheet_a: alphaSheet } }) },
    };
    expect(hasAnyTableData(userData, 'alpha')).toBe(true);
    expect(listTableMessages([userData], 'alpha')).toEqual([]);
    expect(listTableMessages([userData], 'alpha', { includeUserMessages: true }).map((item) => item.index)).toEqual([0]);
  });

  it('removes one isolation key from every non-user message and cleans legacy flat fields', () => {
    const chat: ChatMessage[] = [
      {
        is_user: false,
        TavernDB_ACU_IsolatedData: {
          alpha: makeSlot({ independentData: { sheet_a: makeSheet('A', [['1', 'a', '']]) } }),
        },
      },
      {
        is_user: false,
        TavernDB_ACU_IsolatedData: {
          alpha: makeSlot({ modifiedKeys: ['sheet_a'] }),
          beta: makeSlot({ independentData: { sheet_b: makeSheet('B', [['1', 'b', '']]) } }),
        },
      },
      {
        is_user: false,
        TavernDB_ACU_Identity: 'alpha',
        TavernDB_ACU_IndependentData: { sheet_a: makeSheet('A', [['1', 'a', '']]) },
        TavernDB_ACU_ModifiedKeys: ['sheet_a'],
      },
      {
        is_user: false,
        TavernDB_ACU_Identity: 'beta',
        TavernDB_ACU_IndependentData: { sheet_b: makeSheet('B', [['1', 'b', '']]) },
      },
      {
        is_user: true,
        TavernDB_ACU_IsolatedData: { alpha: makeSlot({ independentData: { sheet_a: makeSheet('A', [['1', 'a', '']]) } }) },
      },
    ];

    expect(listIsolationKeysInChat(chat)).toEqual(['alpha', 'beta']);
    const result = removeIsolationKeyFromChat(chat, 'alpha');
    expect(result).toEqual({ removedKeys: ['alpha'], changedMessages: 3 });

    expect(Object.prototype.hasOwnProperty.call(chat[0], 'TavernDB_ACU_IsolatedData')).toBe(false);
    expect(listIsolationKeysOnMessage(chat[1])).toEqual(['beta']);
    expect(chat[1].TavernDB_ACU_IsolatedData).toBeTruthy();
    expect((chat[2] as unknown as Record<string, unknown>).TavernDB_ACU_Identity).toBeUndefined();
    expect((chat[2] as unknown as Record<string, unknown>).TavernDB_ACU_IndependentData).toBeUndefined();
    // Other isolation keys and user messages are untouched.
    expect(listIsolationKeysOnMessage(chat[3])).toEqual(['beta']);
    expect(listIsolationKeysOnMessage(chat[4])).toEqual(['alpha']);
    expect(removeIsolationKeyFromChat(chat, 'alpha').changedMessages).toBe(0);
  });

  it('cleans dormant isolation keys while keeping active ones', () => {
    const chat: ChatMessage[] = [
      { is_user: false, TavernDB_ACU_IsolatedData: {
        alpha: makeSlot({ independentData: { sheet_a: makeSheet('A', [['1', 'a', '']]) } }),
        beta: makeSlot({ independentData: { sheet_b: makeSheet('B', [['1', 'b', '']]) } }),
      } },
      { is_user: false, TavernDB_ACU_Identity: 'beta', TavernDB_ACU_IndependentData: { sheet_b: makeSheet('B', [['1', 'b', '']]) } },
      { is_user: false, TavernDB_ACU_IsolatedData: {
        alpha: makeSlot({ modifiedKeys: ['sheet_a'] }),
        '': makeSlot({ independentData: { sheet_default: makeSheet('D', [['1', 'd', '']]) } }),
      } },
    ];

    const result = cleanupDormantIsolationKeys(chat, ['alpha']);
    expect(result.removedKeys).toEqual(['beta', '']);
    expect(result.changedMessages).toBe(3);
    expect(listIsolationKeysOnMessage(chat[0])).toEqual(['alpha']);
    expect((chat[1] as unknown as Record<string, unknown>).TavernDB_ACU_IndependentData).toBeUndefined();
    expect(listIsolationKeysOnMessage(chat[2])).toEqual(['alpha']);
    expect(cleanupDormantIsolationKeys(chat, ['alpha'])).toEqual({ removedKeys: [], changedMessages: 0 });
  });

  it('skips corrupt containers during cleanup without destroying the original data', () => {
    const chat: ChatMessage[] = [
      { is_user: false, TavernDB_ACU_IsolatedData: '{bad' },
      { is_user: false, TavernDB_ACU_IsolatedData: { beta: makeSlot({ modifiedKeys: ['sheet_b'] }) } },
    ];
    const result = cleanupDormantIsolationKeys(chat, []);
    expect(result.removedKeys).toEqual(['beta']);
    expect(result.changedMessages).toBe(1);
    expect(chat[0].TavernDB_ACU_IsolatedData).toBe('{bad');
    expect(listIsolationKeysOnMessage(chat[1])).toEqual([]);
  });
});

describe('chat-history: chat-scoped metadata containers', () => {
  let metadata: Record<string, unknown>;
  let updateChatMetadata: ReturnType<typeof vi.fn>;
  let chat: ChatMessage[];

  function install(overrides: Partial<HostContext> = {}): void {
    metadata = {};
    chat = [{ is_user: false, mes: 'greeting' }];
    updateChatMetadata = vi.fn();
    vi.stubGlobal('SillyTavern', {
      getContext: () => ({
        chat,
        chatMetadata: metadata,
        getCurrentChatId: () => 'chat-1',
        updateChatMetadata,
        ...overrides,
      }),
    });
  }

  beforeEach(() => {
    install();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sets, mirrors, and reads scoped config containers with owner fields', () => {
    const container = { version: 1, templateArchives: [{ name: 'tpl' }], activeTemplateName: 'tpl' };
    setChatScopedConfigContainer(chat, container);
    expect(metadata.TavernDB_ACU_ScopedConfig).toBe(container);
    expect(metadata.TavernDB_ACU_ScopedConfig__chatId).toBe('chat-1');
    expect((chat[0] as unknown as Record<string, unknown>).TavernDB_ACU_ScopedConfig).toBe(container);
    expect(updateChatMetadata).toHaveBeenLastCalledWith(
      { TavernDB_ACU_ScopedConfig: container, TavernDB_ACU_ScopedConfig__chatId: 'chat-1' },
      false,
    );
    expect(getChatScopedConfigContainer(chat)).toEqual(container);
    expect(getChatScopedConfigField(chat, 'activeTemplateName')).toBe('tpl');

    setChatScopedConfigContainer(chat, null);
    expect(metadata.TavernDB_ACU_ScopedConfig).toBeUndefined();
    expect(metadata.TavernDB_ACU_ScopedConfig__chatId).toBeUndefined();
    expect((chat[0] as unknown as Record<string, unknown>).TavernDB_ACU_ScopedConfig).toBeUndefined();
  });

  it('merges missing legacy chat[0] slots into chatMetadata on read, but not on peek', () => {
    chat[0].TavernDB_ACU_ScopedConfig = {
      version: 1,
      activeTemplateName: 'legacy',
      nested: { a: 1 },
    };
    metadata.TavernDB_ACU_ScopedConfig = {
      version: 1,
      activeTemplateName: 'modern',
      nested: { b: 2 },
      templateArchives: ['kept'],
    };

    const peeked = peekChatScopedConfigContainer(chat);
    expect(peeked).toEqual({
      version: 1,
      activeTemplateName: 'modern',
      nested: { b: 2, a: 1 },
      templateArchives: ['kept'],
    });
    expect(updateChatMetadata).not.toHaveBeenCalled();

    const merged = getChatScopedConfigContainer(chat);
    expect(merged).toEqual(peeked);
    expect(metadata.TavernDB_ACU_ScopedConfig).toEqual(merged);
    expect(metadata.TavernDB_ACU_ScopedConfig__chatId).toBe('chat-1');
    expect(updateChatMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        TavernDB_ACU_ScopedConfig: merged,
        TavernDB_ACU_ScopedConfig__chatId: 'chat-1',
      }),
      false,
    );
    expect(getChatScopedConfigField(chat, 'nested')).toEqual({ b: 2, a: 1 });
  });

  it('ignores metadata containers owned by another chat and uses the legacy mirror instead', () => {
    metadata.TavernDB_ACU_ScopedConfig = { version: 1, activeTemplateName: 'foreign' };
    metadata.TavernDB_ACU_ScopedConfig__chatId = 'other-chat';
    chat[0].TavernDB_ACU_ScopedConfig = { version: 1, activeTemplateName: 'legacy-mine' };

    expect(peekChatScopedConfigContainer(chat)).toEqual({ version: 1, activeTemplateName: 'legacy-mine' });
  });

  it('normalizes scoped config versions and clones input containers', () => {
    const source = { templateArchives: [] as unknown[] };
    const normalized = normalizeChatScopedConfigContainer(source);
    expect(normalized.version).toBe(1);
    expect(normalized.templateArchives).not.toBe(source.templateArchives);
    expect(normalizeChatScopedConfigContainer({ version: 4.9 }).version).toBe(4);
    expect(normalizeChatScopedConfigContainer(null)).toEqual({ version: 1 });
  });

  it('reads, merges and sets sheet guide containers including legacy tags', () => {
    chat[0].TavernDB_ACU_InternalSheetGuide = { version: 2, tags: { alpha: { sheet_a: { name: 'A' } } } };
    metadata.TavernDB_ACU_InternalSheetGuide = { version: 2, tags: { beta: { sheet_b: { name: 'B' } } } };

    expect(peekChatSheetGuideContainer(chat)).toEqual({
      version: 2,
      tags: {
        beta: { sheet_b: { name: 'B' } },
        alpha: { sheet_a: { name: 'A' } },
      },
    });
    expect(updateChatMetadata).not.toHaveBeenCalled();

    const setContainer = { version: 2, tags: { gamma: {} } };
    setChatSheetGuideContainer(chat, setContainer);
    expect(metadata.TavernDB_ACU_InternalSheetGuide).toBe(setContainer);
    expect(metadata.TavernDB_ACU_InternalSheetGuide__chatId).toBe('chat-1');
    expect(chat[0].TavernDB_ACU_InternalSheetGuide).toBe(setContainer);

    // Reading after host write does not re-merge stale legacy tags.
    expect(getChatSheetGuideContainer(chat)).toEqual(setContainer);
    setChatSheetGuideContainer(chat, null);
    expect(chat[0].TavernDB_ACU_InternalSheetGuide).toBeUndefined();
  });

  it('snapshots and restores metadata containers with owner fields', () => {
    metadata.TavernDB_ACU_ScopedConfig = { version: 1, activeTemplateName: 'before' };
    metadata.TavernDB_ACU_ScopedConfig__chatId = 'chat-1';
    const snapshot = snapshotChatMetadataFields(['TavernDB_ACU_ScopedConfig', 'TavernDB_ACU_InternalSheetGuide']);
    expect(snapshot.metadata).toBe(metadata);
    expect(snapshot.fields[0]).toMatchObject({
      field: 'TavernDB_ACU_ScopedConfig',
      ownerField: 'TavernDB_ACU_ScopedConfig__chatId',
      fieldExisted: true,
      ownerExisted: true,
    });
    expect(snapshot.fields[1].fieldExisted).toBe(false);

    metadata.TavernDB_ACU_ScopedConfig = { version: 1, activeTemplateName: 'mutated' };
    metadata.TavernDB_ACU_InternalSheetGuide = { version: 2 };
    delete metadata.TavernDB_ACU_ScopedConfig__chatId;

    restoreChatMetadataFields(snapshot);
    expect(metadata.TavernDB_ACU_ScopedConfig).toEqual({ version: 1, activeTemplateName: 'before' });
    expect(metadata.TavernDB_ACU_ScopedConfig__chatId).toBe('chat-1');
    expect(Object.prototype.hasOwnProperty.call(metadata, 'TavernDB_ACU_InternalSheetGuide')).toBe(false);
    expect(updateChatMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        TavernDB_ACU_ScopedConfig: { version: 1, activeTemplateName: 'before' },
        TavernDB_ACU_InternalSheetGuide: undefined,
      }),
      false,
    );
  });
});

// ─── caches: OptimizationCacheStore ───────────────────────────────────────

describe('caches: OptimizationCacheStore', () => {
  it('persists optimization base via window then localStorage fallback', () => {
    const windowHost: Record<string, unknown> = {};
    const storage = createStorage();
    const store = new OptimizationCacheStore({ window: windowHost, storage, now: () => 1000 });
    const record = { messageIndex: 3, messageId: 'm3', baseContent: '原文', chatKey: 'c1', updatedAt: 10 };

    store.saveBase(record);
    expect(windowHost.__ACU_LAST_OPTIMIZATION_BASE__).toBe(record);
    expect(JSON.parse(storage.getItem('ACU_LAST_OPTIMIZATION_BASE')!)).toEqual(record);
    expect(store.loadBase()).toBe(record);

    delete windowHost.__ACU_LAST_OPTIMIZATION_BASE__;
    expect(store.loadBase()).toEqual(record);

    store.clearBase();
    expect(storage.getItem('ACU_LAST_OPTIMIZATION_BASE')).toBeNull();
    expect(store.loadBase()).toBeNull();
  });

  it('keeps content_replacement and auto_table_fill processed sets separate and bounded', () => {
    const windowHost: Record<string, unknown> = {};
    const storage = createStorage();
    let now = 100;
    const store = new OptimizationCacheStore({
      window: windowHost,
      storage,
      now: () => now,
      limits: { content_replacement: 2, auto_table_fill: 2 },
    });

    // content_replacement requires contentHash.
    expect(store.recordProcessed('content_replacement', { messageId: 'm1', messageIndex: 1 })).toBeNull();
    const first = store.recordProcessed('content_replacement', {
      messageId: 'm1',
      messageIndex: 1,
      contentHash: 'h1',
      chatKey: 'chat-1',
    });
    expect(first).toMatchObject({ chain: 'content_replacement', messageId: 'm1', contentHash: 'h1', updatedAt: 100 });
    expect(store.findProcessed('content_replacement', 'm1', 'chat-1')).toEqual(first);
    expect(store.findProcessed('content_replacement', 'm1', 'chat-2')).toBeNull();

    // auto_table_fill allows missing contentHash and does not pollute the other set.
    now = 200;
    const fill = store.recordProcessed('auto_table_fill', { messageId: 'm1', messageIndex: 1, chatKey: 'chat-1' });
    expect(fill).toMatchObject({ chain: 'auto_table_fill', contentHash: '', updatedAt: 200 });
    expect(store.findProcessed('auto_table_fill', 'm1', 'chat-1')).toEqual(fill);
    expect(store.findProcessed('content_replacement', 'm1', 'chat-1')?.chain).toBe('content_replacement');

    // Deduplicate by messageId keeping newest and cap at the configured limit.
    now = 300;
    store.recordProcessed('content_replacement', { messageId: 'm1', contentHash: 'h2', chatKey: 'chat-1' });
    now = 400;
    store.recordProcessed('content_replacement', { messageId: 'm2', contentHash: 'h3', chatKey: 'chat-1' });
    now = 500;
    store.recordProcessed('content_replacement', { messageId: 'm3', contentHash: 'h4', chatKey: 'chat-1' });
    const entries = store.loadProcessed('content_replacement');
    expect(entries.map((entry) => entry.messageId)).toEqual(['m3', 'm2']);
    expect(entries[0].updatedAt).toBe(500);
    expect(windowHost.__ACU_CONTENT_OPTIMIZATION_PROCESSED__).toMatchObject({ entries });

    // Window layer is preferred; localStorage is the fallback after the window cache disappears.
    delete windowHost.__ACU_CONTENT_OPTIMIZATION_PROCESSED__;
    expect(store.loadProcessed('content_replacement').map((entry) => entry.messageId)).toEqual(['m3', 'm2']);

    // Remove respects chatKey protection and removeProcessedForMessage clears both chains by messageId.
    expect(store.removeProcessedByMessageId('content_replacement', 'm2', 'other-chat')).toBe(0);
    expect(store.removeProcessedByMessageId('content_replacement', 'm2', 'chat-1')).toBe(1);
    // m1 was evicted from content_replacement by the limit; register it again so both chains match.
    store.recordProcessed('content_replacement', { messageId: 'm1', contentHash: 'h5', chatKey: 'chat-1' });
    expect(store.removeProcessedForMessage('m1', 'chat-1')).toEqual({ content_replacement: 1, auto_table_fill: 1 });
    expect(store.findProcessed('auto_table_fill', 'm1')).toBeNull();

    store.clearProcessed('content_replacement');
    expect(store.loadProcessed('content_replacement')).toEqual([]);
    expect(windowHost.__ACU_CONTENT_OPTIMIZATION_PROCESSED__).toBeUndefined();
    expect(storage.getItem('ACU_CONTENT_OPTIMIZATION_PROCESSED')).toBeNull();
  });

  it('trims invalid processed entries', () => {
    const store = new OptimizationCacheStore({ window: null, storage: createStorage() });
    const trimmed = store.trimProcessed('auto_table_fill', [
      null,
      { messageId: '' },
      { messageId: 'm1', messageIndex: 1.5, updatedAt: 'bad', chatKey: 'c' },
      { messageId: 'm1', messageIndex: 2, updatedAt: 50 },
      { messageId: 'm2', messageIndex: 'x', updatedAt: 10 },
    ]);
    expect(trimmed).toEqual([
      { chain: 'auto_table_fill', messageIndex: 2, messageId: 'm1', contentHash: '', chatKey: '', updatedAt: 50 },
      { chain: 'auto_table_fill', messageIndex: -1, messageId: 'm2', contentHash: '', chatKey: '', updatedAt: 10 },
    ]);
  });
});

// ─── caches: VectorHotCache ───────────────────────────────────────────────

describe('caches: VectorHotCache', () => {
  it('stores records by indexId, validates scope, and supports scope deletion', () => {
    const cache = new VectorHotCache({ maxBytes: 1024 * 1024, now: () => 100 });
    const alpha = makeRecord('idx-alpha', { chatKey: 'chat-1', isolationKey: 'default' });
    const beta = makeRecord('idx-beta', { chatKey: 'chat-2', isolationKey: 'other' });

    expect(cache.put(alpha)).toBe(true);
    expect(cache.put(beta)).toBe(true);
    expect(cache.put(makeRecord(''))).toBe(false);
    expect(cache.get('idx-alpha')).toBe(alpha);
    expect(cache.get('idx-alpha', { chatKey: 'chat-1', isolationKey: 'default' })).toBe(alpha);
    expect(cache.get('idx-alpha', { chatKey: 'chat-2' })).toBeNull();
    expect(cache.has('idx-beta', { chatKey: 'chat-2' })).toBe(true);
    expect(cache.has('idx-beta', { chatKey: 'chat-1' })).toBe(false);

    expect(cache.deleteByScope({ chatKey: 'chat-2' })).toBe(1);
    expect(cache.has('idx-beta')).toBe(false);
    expect(cache.has('idx-alpha')).toBe(true);
    expect(cache.deleteByScope({})).toBe(0);
    expect(cache.delete('idx-alpha')).toBe(true);
    expect(cache.delete('idx-alpha')).toBe(false);
    expect(cache.size).toBe(0);
  });

  it('evicts least-recently-used entries to stay within the byte budget', () => {
    const cache = new VectorHotCache({
      maxBytes: 20,
      now: () => 100,
      sizeOf: () => 10,
    });
    cache.put(makeRecord('a'));
    cache.put(makeRecord('b'));
    expect(cache.estimate()).toEqual({ bytes: 20, count: 2 });

    // Touch `a` so `b` becomes the least-recently-used entry.
    expect(cache.get('a')?.indexId).toBe('a');
    cache.put(makeRecord('c'));
    expect(cache.has('a')).toBe(true);
    expect(cache.has('b')).toBe(false);
    expect(cache.has('c')).toBe(true);
    expect(cache.estimate()).toEqual({ bytes: 20, count: 2 });

    cache.trimToBudget(10);
    expect(cache.size).toBe(1);
    expect(cache.totalBytes).toBe(10);

    cache.clear();
    expect(cache.estimate()).toEqual({ bytes: 0, count: 0 });
  });

  it('skips non-cacheable records such as immutable V2 snapshots', () => {
    const cache = new VectorHotCache({
      maxBytes: 1024 * 1024,
      isCacheable: (record) => !record.writeGeneration,
    });
    expect(cache.put(makeRecord('mutable', {}, { writeGeneration: '' }))).toBe(true);
    expect(cache.put(makeRecord('immutable', {}, { writeGeneration: 'gen-1' }))).toBe(false);
    expect(cache.get('immutable')).toBeNull();
    expect(cache.has('mutable')).toBe(true);
  });
});

// ─── caches: VectorTempCache ──────────────────────────────────────────────

describe('caches: VectorTempCache', () => {
  it('manages shard entries keyed by indexId::shardId with chat and checksum checks', () => {
    const cache = new VectorTempCache<{ shard: string }>({ maxBytes: 1024 * 1024, now: () => 10 });
    expect(buildVectorTempCacheShardKey(' idx ', ' s1 ')).toBe('idx::s1');

    cache.setShard('idx', 's1', { shard: 'one' }, { chatKey: 'chat-1', checksum: 'sum-1' });
    expect(cache.getShard('idx', 's1', { chatKey: 'chat-1', expectedChecksum: 'sum-1' })).toEqual({ shard: 'one' });
    expect(cache.getShard('idx', 's1', { chatKey: 'chat-2' })).toBeNull();
    expect(cache.getShard('idx', 's1', { expectedChecksum: 'sum-2' })).toBeNull();
    expect(cache.hasChat('chat-1')).toBe(true);
    expect(cache.hasChat('chat-2')).toBe(false);

    // Reading backfills a missing chatKey so chat cleanup can find legacy entries.
    cache.setShard('idx', 's2', { shard: 'two' });
    expect(cache.getShard('idx', 's2', { chatKey: 'chat-1' })).toEqual({ shard: 'two' });
    expect(cache.hasChat('chat-1')).toBe(true);
    expect(cache.deleteByChat('chat-1')).toBe(2);
    expect(cache.size).toBe(0);

    cache.set('idx::a', { shard: 'a' }, { indexId: 'idx' });
    cache.set('idx::b', { shard: 'b' }, { indexId: 'idx' });
    cache.set('other::c', { shard: 'c' }, { indexId: 'other' });
    expect(cache.deleteByIndexId('idx')).toBe(2);
    expect(cache.size).toBe(1);
    expect(cache.delete('other::c')).toBe(true);
    expect(cache.delete('other::c')).toBe(false);
  });

  it('enforces TTL expiry and LRU byte budget', () => {
    let now = 0;
    const cache = new VectorTempCache<string>({ maxBytes: 20, now: () => now, sizeOf: () => 10, ttlMs: 100 });
    cache.set('a', 'A');
    cache.set('b', 'B');
    expect(cache.get('a')).toBe('A');
    cache.set('c', 'C');
    // `b` was least recently used and got evicted.
    expect(cache.peek('b')).toBeNull();
    expect(cache.peek('a')).toBe('A');
    expect(cache.peek('c')).toBe('C');
    expect(cache.estimate()).toEqual({ bytes: 20, count: 2 });

    now = 50;
    cache.set('d', 'D', { ttlMs: 20, expiresAt: undefined });
    expect(cache.peek('d')).toBe('D');
    now = 69;
    expect(cache.peek('d')).toBe('D');
    now = 70;
    expect(cache.peek('d')).toBeNull();

    now = 100;
    expect(cache.pruneExpired()).toBe(2);
    expect(cache.size).toBe(0);
  });

  it('supports explicit expiry and peek without touching LRU order', () => {
    let now = 0;
    const cache = new VectorTempCache<string>({ maxBytes: 20, now: () => now, sizeOf: () => 10 });
    cache.set('a', 'A');
    cache.set('b', 'B');
    cache.peek('a');
    cache.set('c', 'C');
    // peek must not refresh `a`, so `a` is still evicted first.
    expect(cache.peek('a')).toBeNull();
    expect(cache.peek('b')).toBe('B');

    cache.set('expires', 'E', { expiresAt: 5 });
    expect(cache.peek('expires')).toBe('E');
    now = 5;
    expect(cache.peek('expires')).toBeNull();
    cache.clear();
    expect(cache.size).toBe(0);
  });
});

// ─── caches: VectorStFilesStorage ─────────────────────────────────────────

function createMockResponse(init: {
  ok?: boolean;
  status?: number;
  statusText?: string;
  json?: () => Promise<unknown>;
  text?: () => Promise<string>;
}): Response {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    statusText: init.statusText ?? 'OK',
    json: init.json ?? (async () => ({})),
    text: init.text ?? (async () => ''),
    body: { cancel: async () => undefined },
  } as unknown as Response;
}

describe('caches: VectorStFilesStorage', () => {
  it('builds legacy and V2 vector file paths with exact prefixes and 43-char scope tokens', () => {
    const scope = { chatKey: 'chat-1', isolationKey: 'alpha', sourceTableKey: 'summary' };
    expect(normalizeVectorScope({})).toEqual({ chatKey: 'current-chat', isolationKey: 'default', sourceTableKey: 'summary' });
    expect(serializeVectorScope(scope)).toBe('["chat-1","alpha","summary"]');

    const token = buildVectorScopeToken(scope);
    expect(token).toHaveLength(43);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(buildVectorScopeToken({ ...scope })).toBe(token);
    expect(buildVectorScopeToken({ ...scope, chatKey: 'chat-2' })).not.toBe(token);

    expect(buildVectorIndexFileName({ ...scope, indexId: 'idx 1', role: 'base_shard', shardId: 's 1' }))
      .toBe('TavernDB_ACU_vector_chat-1_alpha_idx_1_base_shard_s_1');
    expect(buildVectorIndexStableDirectory(scope)).toBe('TavernDB_ACU_vector_chat-1_alpha_summary');
    expect(buildVectorIndexStableFilePath({ ...scope, role: 'manifest' })).toBe('TavernDB_ACU_vector_chat-1_alpha_summary_manifest');
    expect(buildVectorIndexStableFilePath({ ...scope, role: 'vector_pack' }))
      .toBe('TavernDB_ACU_vector_chat-1_alpha_summary_vector_pack_pack_0001');
    expect(buildVectorIndexSnapshotFilePath({ ...scope, indexId: 'idx', role: 'delta_shard' }))
      .toBe('TavernDB_ACU_vector_chat-1_alpha_summary_idx_delta_shard_shard_0001');

    const snapshotPath = buildVectorIndexSingleSnapshotV2FilePath({
      ...scope,
      indexId: 'idx_1',
      writeGeneration: 'write-42',
    });
    expect(snapshotPath).toBe(`TavernDB_ACU_vector_v2_${token}_idx_1_write-42_snapshot`);
    expect(buildVectorIndexContentPackPathV2({ ...scope, packKey: 'pack_abc' }))
      .toBe(`TavernDB_ACU_vector_v2pack_${token}_pack_abc`);
    expect(buildVectorIndexMirrorManifestPathV2({ ...scope, manifestHash: 'hash_xyz' }))
      .toBe(`TavernDB_ACU_vector_v2vcp_${token}_hash_xyz`);
    expect(() => buildVectorIndexContentPackPathV2({ ...scope, packKey: 'x'.repeat(300) })).toThrow('V2 对象路径超长');
  });

  it('writes, reads, deletes and manages a registry through fallback storage when fetch is unavailable', async () => {
    const storage = createStorage();
    const storageImpl = new VectorStFilesStorage({
      fetchImpl: null,
      fallbackStorage: storage,
      now: () => 1_700_000_000_000,
    });

    const written = await storageImpl.writeJson('TavernDB_ACU_vector_v2_test', { rows: [1, 2, 3] }, {
      role: 'snapshot',
      scope: { chatKey: 'chat-1', isolationKey: 'default', sourceTableKey: 'summary' },
      chunkCount: 2,
      rowCount: 3,
    });
    expect(written.ok).toBe(true);
    expect(written.ref).toMatchObject({
      role: 'snapshot',
      path: 'TavernDB_ACU_vector_v2_test',
      byteSize: JSON.stringify({ rows: [1, 2, 3] }).length,
      chunkCount: 2,
      rowCount: 3,
      status: 'ready',
      createdAt: new Date(1_700_000_000_000).toISOString(),
    });
    expect(written.ref?.scope).toEqual({ chatKey: 'chat-1', isolationKey: 'default', sourceTableKey: 'summary' });
    expect(storage.getItem(getVectorFallbackFileKey('TavernDB_ACU_vector_v2_test'))).toBe('{"rows":[1,2,3]}');

    const loaded = await storageImpl.readJson<{ rows: number[] }>('TavernDB_ACU_vector_v2_test');
    expect(loaded).toMatchObject({ ok: true, data: { rows: [1, 2, 3] }, fromFallback: true });

    const missing = await storageImpl.readJson('missing-file');
    expect(missing).toMatchObject({ ok: false, status: 404, corrupted: false, fromFallback: true });

    // Missing registry resolves to an empty store; save/load roundtrips.
    const emptyRegistry = await storageImpl.loadRegistry();
    expect(emptyRegistry).toEqual({
      version: 1,
      updatedAt: new Date(1_700_000_000_000).toISOString(),
      files: [],
    });

    const ref = written.ref!;
    await storageImpl.registerFiles([ref]);
    await storageImpl.registerFiles([
      // A status-only update without scope must keep the persisted scope.
      { ...ref, status: 'published' },
    ]);
    const registry = await storageImpl.loadRegistry();
    expect(registry.files).toHaveLength(1);
    expect(registry.files[0]).toMatchObject({ path: ref.path, status: 'published', scope: ref.scope });

    // Concurrent registry mutations are serialized and must not lose entries.
    const second = { ...ref, path: 'TavernDB_ACU_vector_v2_second' };
    await Promise.all([
      storageImpl.registerFiles([second]),
      storageImpl.registerFiles([{ ...ref, path: 'TavernDB_ACU_vector_v2_third' }]),
    ]);
    expect((await storageImpl.loadRegistry()).files.map((file) => file.path).sort()).toEqual([
      'TavernDB_ACU_vector_v2_second',
      'TavernDB_ACU_vector_v2_test',
      'TavernDB_ACU_vector_v2_third',
    ]);

    await storageImpl.unregisterFiles([`/user/files/${second.path}`]);
    expect((await storageImpl.loadRegistry()).files.map((file) => file.path).sort()).toEqual([
      ref.path,
      'TavernDB_ACU_vector_v2_third',
    ]);

    const deleted = await storageImpl.deleteRegisteredFilesWhere((file) => file.path.endsWith('third'));
    expect(deleted).toEqual(['TavernDB_ACU_vector_v2_third']);
    expect((await storageImpl.loadRegistry()).files.map((file) => file.path)).toEqual([ref.path]);

    const removed = await storageImpl.deleteJson('TavernDB_ACU_vector_v2_test');
    expect(removed).toEqual({ ok: true, path: 'TavernDB_ACU_vector_v2_test' });
    expect((await storageImpl.readJson('TavernDB_ACU_vector_v2_test')).ok).toBe(false);
  });

  it('uses host file endpoints when fetch is available, preserving upload/read semantics', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let uploadBody: unknown = null;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init: init ?? {} });
      if (url.endsWith('/api/files/upload')) {
        uploadBody = JSON.parse(String(init?.body ?? '{}'));
        return createMockResponse({ ok: true, status: 200 });
      }
      if (url.includes('/user/files/')) {
        return createMockResponse({ ok: true, status: 200, json: async () => ({ ok: 1 }) });
      }
      return createMockResponse({ ok: false, status: 404, statusText: 'Not Found' });
    });

    const storageImpl = new VectorStFilesStorage({
      baseUrl: 'http://host',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getRequestHeaders: () => ({ 'X-Test': '1' }),
      now: () => 1000,
    });

    const write = await storageImpl.writeJson('folder/my file.json', { hello: '世界' }, { role: 'manifest' });
    expect(write.ok).toBe(true);
    expect(write.ref?.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(write.ref?.role).toBe('manifest');
    expect(calls[0].url).toBe('http://host/api/files/upload');
    expect(calls[0].init.method).toBe('POST');
    expect((calls[0].init.headers as Record<string, string>)['X-Test']).toBe('1');
    expect((calls[0].init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(uploadBody).toMatchObject({ name: 'folder/my file.json' });
    const decoded = Buffer.from((uploadBody as { data: string }).data, 'base64').toString('utf8');
    expect(JSON.parse(decoded)).toEqual({ hello: '世界' });

    const read = await storageImpl.readJson<{ ok: number }>('folder/my file.json');
    expect(read).toEqual({ ok: true, data: { ok: 1 } });
    expect(calls[1].url).toBe('http://host/user/files/folder/my%20file.json?t=1000');
    expect(calls[1].init.method).toBe('GET');
  });

  it('maps host read/upload failures without treating non-404 errors as missing', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/files/upload')) {
        return createMockResponse({ ok: false, status: 500, statusText: 'Boom', text: async () => 'server error' });
      }
      if (url.includes('missing')) return createMockResponse({ ok: false, status: 404, statusText: 'Not Found' });
      if (url.includes('forbidden')) return createMockResponse({ ok: false, status: 403, statusText: 'Forbidden' });
      if (url.includes('badjson')) return createMockResponse({ ok: true, json: async () => { throw new SyntaxError('bad json'); } });
      throw new Error('offline');
    });
    const storageImpl = new VectorStFilesStorage({ fetchImpl: fetchImpl as unknown as typeof fetch, now: () => 5 });

    expect((await storageImpl.readJson('missing')).ok).toBe(false);
    expect(await storageImpl.readJson('missing')).toMatchObject({ status: 404, corrupted: false });
    expect(await storageImpl.readJson('forbidden')).toMatchObject({ status: 403, corrupted: true });
    expect(await storageImpl.readJson('badjson')).toMatchObject({ ok: false, corrupted: true });
    expect((await storageImpl.readJson('badjson')).error).toContain('JSON 解析失败');
    const offline = await storageImpl.readJson('offline');
    expect(offline).toMatchObject({ ok: false, corrupted: true });
    expect(offline.error).toContain('网络失败');

    const upload = await storageImpl.writeJson('a.json', { x: 1 });
    expect(upload.ok).toBe(false);
    expect(upload.error).toContain('上传失败 500');
  });

  it('deletes host files and only treats 404 as success when a follow-up probe confirms absence', async () => {
    const makeStorage = (probeStatus: number, deleteStatus = 404) => {
      const calls: string[] = [];
      const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${url}`);
        if (url.endsWith('/api/files/delete')) {
          return createMockResponse({ ok: false, status: deleteStatus, statusText: 'Not Found', text: async () => 'nf' });
        }
        if (method === 'HEAD') {
          return createMockResponse({ ok: probeStatus >= 200 && probeStatus < 300, status: probeStatus, statusText: 'probe' });
        }
        return createMockResponse({ ok: false, status: 500 });
      });
      const storageImpl = new VectorStFilesStorage({ fetchImpl: fetchImpl as unknown as typeof fetch, now: () => 10 });
      return { storageImpl, calls };
    };

    const missing = makeStorage(404);
    const removed = await missing.storageImpl.deleteJson('/user/files/a.json');
    expect(removed).toEqual({ ok: true, path: 'a.json' });
    expect(missing.calls.filter((call) => call.startsWith('HEAD'))).toHaveLength(1);

    const present = makeStorage(200);
    const notRemoved = await present.storageImpl.deleteJson('a.json');
    expect(notRemoved.ok).toBe(false);
    expect(notRemoved.error).toContain('探测确认文件仍存在');

    const unknown = makeStorage(503);
    const unknownResult = await unknown.storageImpl.deleteJson('a.json');
    expect(unknownResult.ok).toBe(false);
    expect(unknownResult.error).toContain('探测证据不足');

    // Successful delete stops on the first accepted candidate.
    const okCalls: string[] = [];
    const okFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      okCalls.push(`${init?.method ?? 'GET'} ${String(input)}`);
      return createMockResponse({ ok: true, status: 200 });
    });
    const okStorage = new VectorStFilesStorage({ fetchImpl: okFetch as unknown as typeof fetch });
    expect(await okStorage.deleteJson('a.json')).toEqual({ ok: true, path: 'a.json' });
    expect(okCalls).toHaveLength(1);
  });

  it('fails closed when registry reads are corrupt or disconnected from a provable 404', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('forbidden')) return createMockResponse({ ok: false, status: 403 });
      return createMockResponse({ ok: true, json: async () => ({ version: 1 }) });
    });
    const storageImpl = new VectorStFilesStorage({ fetchImpl: fetchImpl as unknown as typeof fetch });
    // Corrupt registry schema (missing files array) must not be treated as empty.
    await expect(storageImpl.loadRegistry()).rejects.toThrow('不符合 schema');

    const forbidden = new VectorStFilesStorage({
      fetchImpl: (async () => createMockResponse({ ok: false, status: 403 })) as unknown as typeof fetch,
    });
    await expect(forbidden.loadRegistry()).rejects.toThrow('无法证明文件不存在');
  });

  it('handles a cross-realm style backend shape without throwing during fallback persistence', async () => {
    const backend: StorageBackend = {
      persistent: true,
      getItem: () => null,
      setItem: () => true,
      removeItem: () => true,
    };
    const storageImpl = new VectorStFilesStorage({
      fetchImpl: null,
      fallbackStorage: {
        getItem: (key) => backend.getItem(key),
        setItem: (key, value) => { backend.setItem(key, value); },
        removeItem: (key) => { backend.removeItem(key); },
      },
    });
    expect((await storageImpl.writeJson('x', { a: 1 })).ok).toBe(true);
    // Writes went into the provided backend (no-op here), so reads are 404.
    expect(await storageImpl.readJson('x')).toMatchObject({ ok: false, status: 404 });
    expect(isStorageBackend(backend)).toBe(true);
  });
});
