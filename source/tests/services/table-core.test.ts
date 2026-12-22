import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../src/core/types/host';
import type {
  TableCheckpointV2,
  TableDatabase,
  TableMate,
  TableRow,
  TableSheet,
  TableStorageFrameV2,
} from '../../src/core/types/table';
import {
  applyAutoNumbering,
  findAutoNumberColumnIndex,
  formatAutoNumberCode,
  normalizeCellValue,
  normalizeSheet,
  normalizeTableDatabase,
} from '../../src/services/table/row-normalizer';
import {
  RowIdAllocator,
  allocateRowId,
  createRowIdReservation,
} from '../../src/services/table/row-id-allocator';
import {
  allocateStableSheetKeys,
  canonicalizeDisplayName,
  computeColumnSimilarity,
  matchSheetIdentity,
  mergeDatabaseWithTemplate,
} from '../../src/services/table/sheet-identity';
import {
  replayFramesToFloor,
  replayFramesToFloorDetailed,
} from '../../src/services/table/frame-replay';
import {
  collectCheckpointFloors,
  findLatestBaseline,
  getLatestFullCheckpointMessageIndex,
  getLatestSheetReplayMessageIndex,
  getLatestTableAppendMessageIndex,
  listTableHistoryFrames,
  reconstructTableStateAtFloor,
  resolveTableHistoryState,
  resolveTableHistoryStates,
} from '../../src/services/table/table-history';
import {
  addSheet,
  deleteRow,
  diffDatabases,
  insertRow,
  removeSheet,
  renameSheet,
  updateRow,
  upsertRow,
  validateCheckpoint,
} from '../../src/services/table/table-crud';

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

function makeSheet(
  name: string,
  content: TableRow[],
  overrides: Partial<TableSheet> = {},
): TableSheet {
  return {
    uid: `uid_${name}`,
    name,
    sourceData: { note: '', initNode: '', deleteNode: '', updateNode: '', insertNode: '' },
    content,
    updateConfig: { uiSentinel: -1, contextDepth: 0, updateFrequency: 1, batchSize: 3, skipFloors: 0 },
    exportConfig: {
      enabled: false,
      splitByRow: false,
      entryName: name,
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
    orderNo: 0,
    ...overrides,
  };
}

function makeDb(sheets: Record<string, TableSheet>): TableDatabase {
  return { mate: makeMate(), ...sheets } as TableDatabase;
}

function userMessage(): ChatMessage {
  return { is_user: true, mes: 'hi' };
}

function aiMessage(extra: Record<string, unknown> = {}): ChatMessage {
  return { is_user: false, mes: 'ai', ...extra };
}

function v2Message(frame: TableStorageFrameV2, isolationKey = '', stringify = false): ChatMessage {
  const isolated = {
    [isolationKey]: {
      storageFrame: frame,
      _acu_storage_version: 2,
    },
  };
  return aiMessage({
    TavernDB_ACU_IsolatedData: stringify ? JSON.stringify(isolated) : isolated,
  });
}

function v1IsolatedMessage(
  sheets: Record<string, TableSheet>,
  options: { isolationKey?: string; modifiedKeys?: string[]; updateGroupKeys?: string[]; mode?: string } = {},
): ChatMessage {
  const isolationKey = options.isolationKey ?? '';
  return aiMessage({
    TavernDB_ACU_IsolatedData: {
      [isolationKey]: {
        independentData: sheets,
        modifiedKeys: options.modifiedKeys ?? [],
        updateGroupKeys: options.updateGroupKeys ?? [],
        ...(options.mode ? { _acu_storage_mode: options.mode } : {}),
      },
    },
  });
}

function makeFullCheckpoint(data: TableDatabase, extra: Partial<TableCheckpointV2> = {}): TableStorageFrameV2 {
  return {
    version: 2,
    checkpoint: {
      kind: 'full',
      createdAt: 1,
      reason: 'init',
      data,
      ...extra,
    },
    logEntries: [],
  };
}

// ─── Row normalizer ───────────────────────────────────────────────────────

describe('row-normalizer', () => {
  it('normalizes cells by trimming strings, nulling blanks and stringifying scalars', () => {
    expect(normalizeCellValue('  hello  ')).toBe('hello');
    expect(normalizeCellValue('   ')).toBeNull();
    expect(normalizeCellValue(null)).toBeNull();
    expect(normalizeCellValue(undefined)).toBeNull();
    expect(normalizeCellValue(42)).toBe('42');
    expect(normalizeCellValue(false)).toBe('false');
  });

  it('aligns legacy header identity, pads/truncates row width and drops empty row ids', () => {
    const sheet = makeSheet('表', [
      ['id', ' 名称 ', '数量', '多余'],
      ['1', ' 剑 ', 2],
      ['', '无身份', '1', 'x'],
      ['1', '重复', '3', 'x', 'extra'],
    ]);
    const result = normalizeSheet(sheet, 'sheet_a', { autoNumber: 'off' });

    expect(result.sheet.content[0]).toEqual(['row_id', '名称', '数量', '多余']);
    expect(result.sheet.content[1]).toEqual(['1', '剑', '2', null]);
    expect(result.sheet.content[2]).toEqual(['1', '重复', '3', 'x']);
    expect(result.issues.map(issue => issue.code)).toEqual(expect.arrayContaining([
      'header_identity_aligned',
      'row_padded',
      'empty_row_id',
      'duplicate_row_id',
      'row_truncated',
    ]));
    expect(result.removedRowIds).toEqual([]);
    // Original sheet is untouched.
    expect(sheet.content[0][0]).toBe('id');
  });

  it('prepends row_id when column 0 is a real business label and preserves business cells', () => {
    const sheet = makeSheet('表', [
      ['物品编号', '名称'],
      ['A-01', '药水'],
    ]);
    const result = normalizeSheet(sheet, 'sheet_a', { autoNumber: 'off' });
    expect(result.sheet.content).toEqual([
      ['row_id', '物品编号', '名称'],
      ['1', 'A-01', '药水'],
    ]);
    expect(result.issues.some(issue => issue.code === 'header_identity_inserted')).toBe(true);
  });

  it('is idempotent and reports no changes on canonical data', () => {
    const sheet = makeSheet('表', [['row_id', '名称'], ['1', '剑']]);
    const once = normalizeSheet(sheet, 'sheet_a', { autoNumber: 'off' });
    expect(once.changed).toBe(false);
    const twice = normalizeSheet(once.sheet, 'sheet_a', { autoNumber: 'off' });
    expect(twice.changed).toBe(false);
    expect(twice.issues).toEqual([]);
  });

  it('normalizes a whole database without mutating untouched entries', () => {
    const db = makeDb({
      sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'x']]),
      sheet_b: makeSheet('B', [['row_id', 'v'], ['', 'drop']]),
    });
    const result = normalizeTableDatabase(db, { autoNumber: 'off' });
    expect(result.changedSheetKeys).toEqual(['sheet_b']);
    expect(result.database.sheet_a).toBe(db.sheet_a);
    expect((result.database.sheet_b as TableSheet).content).toEqual([['row_id', 'v']]);
  });

  it('preserves existing auto-number codes and only fills missing cells', () => {
    const sheet = makeSheet('纪要表', [
      ['row_id', '事件', '编码索引'],
      ['1', 'a', 'AM0001'],
      ['2', 'b', ''],
      ['3', 'c', 'AM0007'],
      ['4', 'd', null],
    ]);
    expect(findAutoNumberColumnIndex(sheet)).toBe(2);
    const result = applyAutoNumbering(sheet, { mode: 'preserve' });
    expect(result.changed).toBe(true);
    expect(result.changedRowIds).toEqual(['2', '4']);
    expect(result.sheet.content).toEqual([
      ['row_id', '事件', '编码索引'],
      ['1', 'a', 'AM0001'],
      ['2', 'b', 'AM0008'],
      ['3', 'c', 'AM0007'],
      ['4', 'd', 'AM0009'],
    ]);

    const again = applyAutoNumbering(result.sheet, { mode: 'preserve' });
    expect(again.changed).toBe(false);
    expect(again.changedRowIds).toEqual([]);
  });

  it('renumbers only rows whose code differs', () => {
    const sheet = makeSheet('总结表', [
      ['row_id', '内容', '编码索引'],
      ['1', 'a', 'AM0001'],
      ['2', 'b', 'AM0002'],
      ['3', 'c', 'AM9999'],
    ]);
    const result = applyAutoNumbering(sheet, { mode: 'renumber' });
    expect(result.changedRowIds).toEqual(['3']);
    expect(formatAutoNumberCode(3)).toBe('AM0003');
    expect(result.sheet.content[3][2]).toBe('AM0003');
  });

  it('flags trimmed header normalization even when column 0 is already row_id', () => {
    const sheet = makeSheet('表', [
      [' row_id ', ' 名称 ', ''],
      ['1', '剑', null],
    ]);
    const result = normalizeSheet(sheet, 'sheet_a', { autoNumber: 'off' });
    expect(result.changed).toBe(true);
    expect(result.sheet.content[0]).toEqual(['row_id', '名称', null]);

    const database = normalizeTableDatabase(makeDb({ sheet_a: sheet }), { autoNumber: 'off' });
    expect(database.changedSheetKeys).toEqual(['sheet_a']);
    expect((database.database.sheet_a as TableSheet).content[0]).toEqual(['row_id', '名称', null]);
  });

  it('marks auto-number changes on rows without a row_id', () => {
    const sheet = makeSheet('纪要表', [
      ['row_id', '事件', '编码索引'],
      [null, '无身份', ''],
    ]);
    const direct = applyAutoNumbering(sheet, { mode: 'preserve' });
    expect(direct.changed).toBe(true);
    expect(direct.changedRowIds).toEqual([]);
    expect(direct.sheet.content[1][2]).toBe('AM0001');

    const normalized = normalizeSheet(sheet, 'sheet_summary', { dropEmptyRowIds: false });
    expect(normalized.changed).toBe(true);
    expect(normalized.sheet.content[1][2]).toBe('AM0001');
  });
});

// ─── Row ID allocator ─────────────────────────────────────────────────────

describe('row-id-allocator', () => {
  it('allocates max + 1 and never reuses a deleted high-water ID', () => {
    const allocator = new RowIdAllocator([['1', 'a'], ['3', 'b']], { skipHeader: false });
    expect(allocator.allocate()).toBe('4');
    // Simulate deleting row 4: the timeline allocator still remembers it.
    expect(allocator.allocate()).toBe('5');
    expect(allocator.highWaterMark).toBe('5');
  });

  it('reserves decimal spellings and non-numeric ids without rewriting them', () => {
    const reserved = new Set(['1', '05', 'abc', '0010']);
    expect(allocateRowId(reserved)).toBe('11');
    expect(reserved.has('05')).toBe(true);
    expect(createRowIdReservation([['row_id'], ['7'], ['']], { skipHeader: true })).toEqual(new Set(['7']));
  });

  it('fails closed at the positive safe integer boundary', () => {
    const reserved = new Set([String(Number.MAX_SAFE_INTEGER)]);
    expect(() => allocateRowId(reserved)).toThrow(/安全整数上限/);
    expect(() => allocateRowId(new Set([String(Number.MAX_SAFE_INTEGER + 1)]))).toThrow(/安全整数上限/);
  });

  it('observes existing ids and allocates only for missing ones', () => {
    const allocator = new RowIdAllocator([['10']]);
    expect(allocator.ensure('12')).toBe('12');
    expect(allocator.ensure(null)).toBe('13');
    expect(allocator.snapshot().has('13')).toBe(true);
  });
});

// ─── Sheet identity ───────────────────────────────────────────────────────

describe('sheet-identity', () => {
  const templateSheet = makeSheet('重要角色表', [
    ['row_id', '姓名', '性别/年龄', '一句话介绍'],
  ], { uid: 'uid_important' });

  it('matches by uid, canonical name, alias and column similarity in priority order', () => {
    const candidates = [
      { sheetKey: 'sheet_x', sheet: makeSheet('重要角色表', [['row_id', '姓名', '性别/年龄', '一句话介绍']], { uid: 'other' }) },
      { sheetKey: 'sheet_uid', sheet: makeSheet('旧名', [['row_id', '别的']], { uid: 'uid_important' }) },
    ];
    const byUid = matchSheetIdentity(templateSheet, candidates);
    expect(byUid?.sheetKey).toBe('sheet_uid');
    expect(byUid?.reason).toBe('uid');

    const sourceWithoutUid = makeSheet('重要角色表', [['row_id', '姓名', '性别/年龄', '一句话介绍']], { uid: 'uid_template_only' });
    const byName = matchSheetIdentity(sourceWithoutUid, candidates, { sheetKey: 'sheet_missing' });
    expect(byName?.sheetKey).toBe('sheet_x');
    expect(byName?.reason).toBe('canonical_name');

    const aliased = makeSheet('角色', [['row_id', '姓名', '性别/年龄', '一句话介绍']], {
      uid: 'uid_new',
      sourceData: {
        note: '',
        initNode: '',
        deleteNode: '',
        updateNode: '',
        insertNode: '',
        tableAliases: ['重要角色表'],
      },
    });
    const byAlias = matchSheetIdentity(aliased, [{ sheetKey: 'sheet_y', sheet: templateSheet }]);
    expect(byAlias?.reason).toBe('alias');

    const renamed = makeSheet('角色总览', [['row_id', '姓名', '性别/年龄', '一句话介绍']], { uid: 'uid_new' });
    const byColumns = matchSheetIdentity(renamed, [{ sheetKey: 'sheet_z', sheet: templateSheet }], { minColumnSimilarity: 0.6 });
    expect(byColumns?.reason).toBe('columns');
    expect(byColumns?.columnSimilarity).toBe(1);

    const unrelated = makeSheet('物品', [['row_id', '价格', '重量']], { uid: 'uid_x' });
    expect(matchSheetIdentity(unrelated, [{ sheetKey: 'sheet_z', sheet: templateSheet }], { minColumnSimilarity: 0.6 })).toBeNull();
  });

  it('computes normalized column similarity and canonical display names', () => {
    expect(canonicalizeDisplayName('  重要   角色表 ')).toBe('重要 角色表');
    expect(computeColumnSimilarity(
      makeSheet('A', [['row_id', '姓名', '年龄']]),
      makeSheet('B', [['row_id', '姓名', '年龄', '性别']]),
    )).toBeCloseTo(2 / 3);
  });

  it('allocates deterministic collision-free sheet keys', () => {
    const allocation = allocateStableSheetKeys(['a b', 'a_b', '物品']);
    expect(allocation.keys[0]).toMatch(/^sheet_a_b_[0-9a-f]{10}$/);
    expect(allocation.keys[1]).toMatch(/^sheet_a_b_[0-9a-f]{10}$/);
    expect(allocation.keys[0]).not.toBe(allocation.keys[1]);
    expect(allocation.keys[2]).toBe('sheet_wu_pin');
    // Same hash for the same canonical name; duplicate names are diagnosed, not silently rewritten.
    expect(allocateStableSheetKeys(['a b', 'a b']).keys[0]).toBe(allocateStableSheetKeys(['a b', 'a b']).keys[1]);
    expect(allocateStableSheetKeys(['角色', '角色']).diagnostics.some(item => item.code === 'duplicate_canonical_name')).toBe(true);
  });

  it('merges historical data into a newer template by header name and keeps unmatched data', () => {
    const oldData = makeDb({
      sheet_old: makeSheet('重要角色表', [
        ['row_id', '姓名', '性别/年龄', '一句话介绍'],
        ['1', '艾莉丝', '女/18', '室友'],
      ], { uid: 'uid_important', sourceData: { ...templateSheet.sourceData, tableAliases: ['旧角色表'] } }),
      sheet_extra: makeSheet('隐藏表', [['row_id', '值'], ['1', '保留']], { uid: 'uid_extra' }),
    });
    const newTemplate = makeDb({
      sheet_new: makeSheet('重要角色表', [
        ['row_id', '一句话介绍', '姓名', '新列'],
      ], { uid: 'uid_important', orderNo: 5 }),
      sheet_added: makeSheet('新模板表', [['row_id', '内容']], { uid: 'uid_added' }),
    });

    const result = mergeDatabaseWithTemplate(oldData, newTemplate);
    const merged = result.database.sheet_new as TableSheet;
    expect(merged.uid).toBe('uid_important');
    expect(merged.orderNo).toBe(5);
    expect(merged.content).toEqual([
      ['row_id', '一句话介绍', '姓名', '新列'],
      ['1', '室友', '艾莉丝', null],
    ]);
    expect(result.matches).toEqual([
      expect.objectContaining({ templateSheetKey: 'sheet_new', dataSheetKey: 'sheet_old', reason: 'uid' }),
    ]);
    expect(result.unmatchedTemplateKeys).toEqual(['sheet_added']);
    expect(result.unmatchedDataKeys).toEqual(['sheet_extra']);
    expect(result.database.sheet_extra).toEqual(oldData.sheet_extra);
    expect((result.database.sheet_added as TableSheet).content).toEqual([['row_id', '内容']]);
  });
});

// ─── Frame replay ─────────────────────────────────────────────────────────

describe('frame-replay', () => {
  it('replays v1 snapshots with newest-per-sheet semantics and floor bounds', () => {
    const chat = [
      userMessage(),
      v1IsolatedMessage({ sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'old']]) }, { modifiedKeys: ['sheet_a'] }),
      userMessage(),
      v1IsolatedMessage({
        sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'new']]),
        sheet_b: makeSheet('B', [['row_id', 'v'], ['1', 'b']]),
      }, { updateGroupKeys: ['sheet_a'] }),
    ];

    const atFloor1 = replayFramesToFloor(chat, '', 1);
    expect((atFloor1?.sheet_a as TableSheet).content).toEqual([['row_id', 'v'], ['1', 'old']]);
    expect(atFloor1?.sheet_b).toBeUndefined();

    const atFloor3 = replayFramesToFloor(chat, '', 3);
    expect((atFloor3?.sheet_a as TableSheet).content).toEqual([['row_id', 'v'], ['1', 'new']]);
    expect((atFloor3?.sheet_b as TableSheet).content).toEqual([['row_id', 'v'], ['1', 'b']]);
  });

  it('merges legacy standard and summary containers and skips wrong-container header-only sheets', () => {
    const summarySheet = makeSheet('纪要表', [['row_id', '事件'], ['1', '开场']]);
    const standardSheet = makeSheet('角色表', [['row_id', '名'], ['1', '甲']]);
    const misplacedHeaderOnly = makeSheet('总结表', [['row_id', '事件']]);
    const chat = [
      aiMessage({
        TavernDB_ACU_Data: {
          sheet_role: standardSheet,
          sheet_summary: misplacedHeaderOnly,
        },
        TavernDB_ACU_SummaryData: {
          sheet_summary: summarySheet,
        },
      }),
    ];

    const result = replayFramesToFloorDetailed(chat, '', 0);
    expect((result.data?.sheet_role as TableSheet).content).toEqual([['row_id', '名'], ['1', '甲']]);
    expect((result.data?.sheet_summary as TableSheet).content).toEqual([['row_id', '事件'], ['1', '开场']]);
    expect(result.repairs.some(repair => repair.kind === 'legacy_flat_skipped')).toBe(true);
  });

  it('applies v1 incremental deltas on top of the latest base snapshot', () => {
    const baseMessage = v1IsolatedMessage({ sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'a'], ['2', 'b']]) });
    const deltaMessage = aiMessage({
      TavernDB_ACU_IsolatedData: {
        '': {
          _acu_storage_mode: 'delta',
          independentData: {},
          modifiedKeys: [],
          updateGroupKeys: [],
          incrementalData: {
            sheet_a: {
              sheetUid: 'uid_A',
              rowDeltas: [
                { row_id: '2', op: 'delete' },
                { row_id: '3', op: 'upsert', cells: ['3', 'c'] },
              ],
              metaChanged: { name: 'A2' },
            },
          },
        },
      },
    });
    const result = replayFramesToFloor([baseMessage, deltaMessage], '', 1);
    expect((result?.sheet_a as TableSheet).name).toBe('A2');
    expect((result?.sheet_a as TableSheet).content).toEqual([['row_id', 'v'], ['1', 'a'], ['3', 'c']]);
  });

  it('replays v2 full checkpoint and log entries up to the target floor', () => {
    const db = makeDb({ sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'a']]) });
    const chat = [
      userMessage(),
      v2Message(makeFullCheckpoint(db, {
        event: { filledSheetKeys: ['sheet_a'], changedSheetKeys: ['sheet_a'] },
      })),
      userMessage(),
      v2Message({
        version: 2,
        logEntries: [{
          seq: 1,
          entryId: 'e1',
          createdAt: 2,
          source: 'auto_fill',
          targetMessageIndex: 3,
          aiFloor: 2,
          filledSheetKeys: ['sheet_a'],
          changedSheetKeys: ['sheet_a'],
          operations: [
            { kind: 'row_upsert', sheetKey: 'sheet_a', rowId: '2', cells: ['2', 'b'] },
            { kind: 'meta_update', sheetKey: 'sheet_a', meta: { name: 'A-renamed' } },
          ],
        }],
      }),
    ];

    const atCheckpoint = replayFramesToFloor(chat, '', 1);
    expect((atCheckpoint?.sheet_a as TableSheet).content).toEqual([['row_id', 'v'], ['1', 'a']]);
    expect((atCheckpoint?.sheet_a as TableSheet).name).toBe('A');

    const atHead = replayFramesToFloorDetailed(chat, '', 3);
    expect(atHead.baseKind).toBe('full_checkpoint');
    expect((atHead.data?.sheet_a as TableSheet).name).toBe('A-renamed');
    expect((atHead.data?.sheet_a as TableSheet).content).toEqual([['row_id', 'v'], ['1', 'a'], ['2', 'b']]);
    expect(atHead.scheduleSummary.sheet_a.lastFilledAiFloor).toBe(2);
  });

  it('applies per-sheet checkpoints and timelines in seq order', () => {
    const root = makeDb({
      sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'root']]),
      sheet_b: makeSheet('B', [['row_id', 'v'], ['1', 'root-b']]),
    });
    const chat = [
      v2Message(makeFullCheckpoint(root)),
      v2Message({
        version: 2,
        perSheetCheckpoints: {
          sheet_a: {
            kind: 'sheet_full',
            createdAt: 2,
            reason: 'manual',
            sheetKey: 'sheet_a',
            data: makeSheet('A', [['row_id', 'v'], ['1', 'replaced']]),
          },
          sheet_new: {
            kind: 'sheet_full',
            createdAt: 2,
            reason: 'schema_change',
            sheetKey: 'sheet_new',
            data: makeSheet('New', [['row_id', 'v'], ['1', 'introduced']]),
            timeline: { kind: 'sheet_introduction', activateAtMessageIndex: 1, afterSeq: 1 },
          },
        },
        logEntries: [{
          seq: 1,
          entryId: 'e1',
          createdAt: 2,
          source: 'auto_fill',
          targetMessageIndex: 1,
          aiFloor: 2,
          filledSheetKeys: [],
          changedSheetKeys: ['sheet_a'],
          operations: [{ kind: 'row_upsert', sheetKey: 'sheet_a', rowId: '2', cells: ['2', 'after'] }],
        }],
      }),
      v2Message({
        version: 2,
        perSheetCheckpoints: {
          sheet_b: {
            kind: 'sheet_full',
            createdAt: 3,
            reason: 'schema_change',
            sheetKey: 'sheet_b',
            data: makeSheet('B', [['row_id', 'v'], ['1', 'hidden']]),
            timeline: { kind: 'sheet_hide', activateAtMessageIndex: 2, afterSeq: 0 },
          },
        },
        logEntries: [],
      }),
    ];

    const result = replayFramesToFloor(chat, '', 2);
    expect((result?.sheet_a as TableSheet).content).toEqual([
      ['row_id', 'v'],
      ['1', 'replaced'],
      ['2', 'after'],
    ]);
    expect((result?.sheet_new as TableSheet).content).toEqual([['row_id', 'v'], ['1', 'introduced']]);
    expect(result?.sheet_b).toBeUndefined();
  });

  it('falls back to a replacement anchor when no full checkpoint exists', () => {
    const data = makeDb({ sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'anchor']]) });
    const chat = [
      v2Message({
        version: 2,
        logEntries: [{
          seq: 1,
          entryId: 'anchor',
          createdAt: 1,
          source: 'import',
          targetMessageIndex: 0,
          aiFloor: 1,
          filledSheetKeys: [],
          changedSheetKeys: [],
          operations: [{ kind: 'data_replace', data, reason: 'import' }],
        }],
      }),
      v2Message({
        version: 2,
        logEntries: [{
          seq: 2,
          entryId: 'next',
          createdAt: 2,
          source: 'auto_fill',
          targetMessageIndex: 1,
          aiFloor: 2,
          filledSheetKeys: ['sheet_a'],
          changedSheetKeys: ['sheet_a'],
          operations: [{ kind: 'row_upsert', sheetKey: 'sheet_a', rowId: '2', cells: ['2', 'after'] }],
        }],
      }),
    ];
    const result = replayFramesToFloorDetailed(chat, '', 1);
    expect(result.baseKind).toBe('replacement_anchor');
    expect((result.data?.sheet_a as TableSheet).content).toEqual([
      ['row_id', 'v'],
      ['1', 'anchor'],
      ['2', 'after'],
    ]);
  });

  it('recovers from a damaged operation/frame and keeps prior state', () => {
    const db = makeDb({ sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'ok']]) });
    const chat = [
      v2Message(makeFullCheckpoint(db)),
      v2Message({
        version: 2,
        logEntries: [{
          seq: 1,
          entryId: 'bad-and-good',
          createdAt: 2,
          source: 'auto_fill',
          targetMessageIndex: 1,
          aiFloor: 2,
          filledSheetKeys: [],
          changedSheetKeys: ['sheet_a'],
          operations: [
            // Wrong width: strict replay fails, tolerant replay pads it.
            { kind: 'row_upsert', sheetKey: 'sheet_a', rowId: '2', cells: ['2'] },
            { kind: 'unknown_kind' } as never,
          ],
        }],
      }),
      v2Message({
        version: 2,
        logEntries: 'not-an-array' as never,
      }),
    ];

    const result = replayFramesToFloorDetailed(chat, '', 2);
    expect((result.data?.sheet_a as TableSheet).content).toEqual([
      ['row_id', 'v'],
      ['1', 'ok'],
      ['2', null],
    ]);
    expect(result.repairs.some(repair => repair.kind === 'tolerant_operation')).toBe(true);
    expect(result.repairs.filter(repair => repair.kind === 'tolerant_operation')).toHaveLength(1);
    expect(result.repairs.some(repair => repair.kind === 'damaged_frame')).toBe(true);
  });

  it('ignores v1 deltas that precede a newer full snapshot for the same sheet', () => {
    const oldSnapshot = v1IsolatedMessage({ sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'old']]) });
    const delta = aiMessage({
      TavernDB_ACU_IsolatedData: {
        '': {
          _acu_storage_mode: 'delta',
          independentData: {},
          modifiedKeys: [],
          updateGroupKeys: [],
          incrementalData: {
            sheet_a: {
              sheetUid: 'uid_A',
              rowDeltas: [{ row_id: '1', op: 'upsert', cells: ['1', 'stale'] }],
            },
          },
        },
      },
    });
    const newerSnapshot = v1IsolatedMessage({ sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'newer']]) });

    const result = replayFramesToFloor([oldSnapshot, delta, newerSnapshot], '', 2);
    expect((result?.sheet_a as TableSheet).content).toEqual([['row_id', 'v'], ['1', 'newer']]);
  });

  it('records per-sheet checkpoint schedule summaries and entry floors', () => {
    const chat = [
      v2Message({
        version: 2,
        perSheetCheckpoints: {
          sheet_a: {
            kind: 'sheet_full',
            createdAt: 1,
            reason: 'manual',
            sheetKey: 'sheet_a',
            data: makeSheet('A', [['row_id', 'v'], ['1', 'a']]),
            scheduleSummary: { lastFilledAiFloor: 4, lastChangedAiFloor: 3 },
          },
        },
        logEntries: [],
      }),
      v2Message({
        version: 2,
        logEntries: [{
          seq: 1,
          entryId: 'e1',
          createdAt: 2,
          source: 'auto_fill',
          targetMessageIndex: 1,
          aiFloor: 2,
          filledSheetKeys: ['sheet_b'],
          changedSheetKeys: ['sheet_b'],
          operations: [],
        }],
      }),
    ];

    const result = replayFramesToFloorDetailed(chat, '', 1);
    expect(result.scheduleSummary.sheet_a).toEqual({ lastFilledAiFloor: 4, lastChangedAiFloor: 3 });
    expect(result.scheduleSummary.sheet_b).toEqual({ lastFilledAiFloor: 2, lastChangedAiFloor: 2 });
  });

  it('ignores hidden system and tool messages carrying stale table data', () => {
    const real = v1IsolatedMessage(
      { sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'real']]) },
      { modifiedKeys: ['sheet_a'] },
    );
    const hidden = aiMessage({
      is_system: true,
      TavernDB_ACU_Data: { sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'hidden']]) },
    });
    const tool = aiMessage({
      role: 'tool',
      TavernDB_ACU_Data: { sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'tool']]) },
    });
    const chat = [real, hidden, tool];

    const replayed = replayFramesToFloor(chat, '', 2);
    expect((replayed?.sheet_a as TableSheet).content).toEqual([['row_id', 'v'], ['1', 'real']]);
    expect(listTableHistoryFrames(chat, '')).toHaveLength(1);
    expect(resolveTableHistoryState(chat, { sheetKey: 'sheet_a', isolationKey: '' })).toMatchObject({
      latestDataMessageIndex: 0,
      lastTrackedUpdateMessageIndex: 0,
    });
    expect(getLatestTableAppendMessageIndex(chat, '')).toBe(0);
  });

  it('uses a header-only template baseline for unanchored v2 log frames', () => {
    const template = makeDb({ sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'seed']]) });
    const chat = [
      v2Message({
        version: 2,
        logEntries: [{
          seq: 1,
          entryId: 'orphan',
          createdAt: 1,
          source: 'auto_fill',
          targetMessageIndex: 0,
          aiFloor: 1,
          filledSheetKeys: ['sheet_a'],
          changedSheetKeys: ['sheet_a'],
          operations: [{ kind: 'row_upsert', sheetKey: 'sheet_a', rowId: '1', cells: ['1', 'filled'] }],
        }],
      }),
    ];
    const result = replayFramesToFloorDetailed(chat, '', 0, template);
    expect(result.baseKind).toBe('temporary_template_baseline');
    expect((result.data?.sheet_a as TableSheet).content).toEqual([['row_id', 'v'], ['1', 'filled']]);
  });
});

// ─── Table history ────────────────────────────────────────────────────────

describe('table-history', () => {
  it('resolves per-sheet history state across v1 and v2 storage', () => {
    const chat: ChatMessage[] = [
      aiMessage({
        TavernDB_ACU_Data: { sheet_legacy: makeSheet('旧表', [['row_id'], ['1']]) },
        TavernDB_ACU_ModifiedKeys: ['sheet_legacy'],
      }),
      userMessage(),
      v2Message({
        version: 2,
        checkpoint: {
          kind: 'full',
          createdAt: 2,
          reason: 'init',
          data: makeDb({
            sheet_full: makeSheet('全量表', [['row_id']]),
            sheet_log: makeSheet('日志表', [['row_id']]),
          }),
          event: { filledSheetKeys: [], changedSheetKeys: ['sheet_full'], groupKeys: ['sheet_full'] },
        },
        perSheetCheckpoints: {
          sheet_single: {
            kind: 'sheet_full',
            createdAt: 2,
            reason: 'manual',
            sheetKey: 'sheet_single',
            data: makeSheet('单表', [['row_id']]),
            scheduleSummary: { lastFilledAiFloor: 7 },
          },
        },
        logEntries: [],
      }),
      userMessage(),
      v2Message({
        version: 2,
        logEntries: [{
          seq: 1,
          entryId: 'fill-log',
          createdAt: 3,
          source: 'auto_fill',
          targetMessageIndex: 4,
          aiFloor: 3,
          filledSheetKeys: ['sheet_log'],
          changedSheetKeys: ['sheet_log'],
          groupKeys: [],
          operations: [{ kind: 'row_upsert', sheetKey: 'sheet_log', rowId: '1', cells: ['1'] }],
        }],
      }),
    ];

    const states = resolveTableHistoryStates(chat, [
      { sheetKey: 'sheet_legacy', isolationKey: '' },
      { sheetKey: 'sheet_full', isolationKey: '' },
      { sheetKey: 'sheet_single', isolationKey: '' },
      { sheetKey: 'sheet_log', isolationKey: '' },
      { sheetKey: 'sheet_missing', isolationKey: '' },
    ]);

    expect(states.get('sheet_legacy')).toEqual({
      latestAiMessageIndex: 4,
      latestDataMessageIndex: 0,
      lastTrackedUpdateMessageIndex: 0,
      latestDataAiFloor: 1,
      lastTrackedUpdateAiFloor: 1,
      hasAnyData: true,
      hasTrackedUpdate: true,
    });
    expect(states.get('sheet_full')).toMatchObject({
      latestDataMessageIndex: 2,
      lastTrackedUpdateMessageIndex: 2,
      latestDataAiFloor: 2,
      lastTrackedUpdateAiFloor: 2,
    });
    expect(states.get('sheet_single')).toMatchObject({
      latestDataMessageIndex: 2,
      lastTrackedUpdateMessageIndex: 2,
      latestDataAiFloor: 2,
      lastTrackedUpdateAiFloor: 7,
    });
    expect(states.get('sheet_log')).toMatchObject({
      latestDataMessageIndex: 4,
      lastTrackedUpdateMessageIndex: 4,
      latestDataAiFloor: 3,
      lastTrackedUpdateAiFloor: 3,
    });
    expect(states.get('sheet_missing')).toMatchObject({ hasAnyData: false, hasTrackedUpdate: false });
  });

  it('respects restoreUpToAiFloor declarations on checkpoints and entries', () => {
    const chat: ChatMessage[] = [
      userMessage(),
      v2Message({
        version: 2,
        logEntries: [],
      }),
      userMessage(),
      v2Message({
        version: 2,
        checkpoint: {
          kind: 'full',
          createdAt: 1,
          reason: 'import',
          data: makeDb({ sheet_a: makeSheet('A', [['row_id'], ['1']]) }),
          event: { filledSheetKeys: ['sheet_a'], changedSheetKeys: ['sheet_a'], groupKeys: [] },
          restoreUpToAiFloor: 1,
        },
        logEntries: [],
      }),
    ];

    const state = resolveTableHistoryState(chat, { sheetKey: 'sheet_a', isolationKey: '' });
    expect(state.lastTrackedUpdateAiFloor).toBe(1);

    const clamped = resolveTableHistoryState([
      userMessage(),
      v2Message({
        version: 2,
        checkpoint: {
          kind: 'full',
          createdAt: 1,
          reason: 'import',
          data: makeDb({ sheet_a: makeSheet('A', [['row_id'], ['1']]) }),
          event: { filledSheetKeys: ['sheet_a'], changedSheetKeys: ['sheet_a'], groupKeys: [] },
          restoreUpToAiFloor: 99,
        },
        logEntries: [],
      }),
    ], { sheetKey: 'sheet_a', isolationKey: '' });
    expect(clamped.lastTrackedUpdateAiFloor).toBe(1);
  });

  it('queries checkpoints, append anchors and history frames', () => {
    const chat: ChatMessage[] = [
      userMessage(),
      v1IsolatedMessage({ sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'v1']]) }),
      userMessage(),
      v2Message(makeFullCheckpoint(makeDb({ sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'root']]) }))),
      userMessage(),
      v2Message({
        version: 2,
        perSheetCheckpoints: {
          sheet_a: {
            kind: 'sheet_full',
            createdAt: 3,
            reason: 'manual',
            sheetKey: 'sheet_a',
            data: makeSheet('A', [['row_id', 'v'], ['1', 'sheet']]),
          },
        },
        logEntries: [],
      }),
    ];

    expect(collectCheckpointFloors(chat, '')).toEqual([
      { messageIndex: 3, aiFloor: 2, reason: 'init', createdAt: 1 },
    ]);
    expect(getLatestFullCheckpointMessageIndex(chat, '')).toBe(3);
    expect(getLatestSheetReplayMessageIndex(chat, '', 'sheet_a')).toBe(5);
    expect(getLatestTableAppendMessageIndex(chat, '')).toBe(5);

    const frames = listTableHistoryFrames(chat, '');
    expect(frames.map(frame => [frame.version, frame.kind, frame.messageIndex])).toEqual([
      [1, 'snapshot', 1],
      [2, 'delta_frame', 3],
      [2, 'delta_frame', 5],
    ]);

    const baseline = findLatestBaseline(chat, '');
    expect(baseline.kind).toBe('full_checkpoint');
    expect(baseline.messageIndex).toBe(3);

    const reconstructed = reconstructTableStateAtFloor(chat, '', 5);
    expect((reconstructed?.sheet_a as TableSheet).content).toEqual([['row_id', 'v'], ['1', 'sheet']]);
  });
});

// ─── Table CRUD ───────────────────────────────────────────────────────────

describe('table-crud', () => {
  function baseDb(): TableDatabase {
    return makeDb({
      sheet_a: makeSheet('A', [['row_id', '名称', '数量'], ['1', '剑', '1']]),
    });
  }

  it('inserts rows immutably with stable auto ids and supports record input', () => {
    const db = baseDb();
    const next = insertRow(db, 'sheet_a', { 名称: ' 药水 ', 数量: 2 });
    expect((next.sheet_a as TableSheet).content).toEqual([
      ['row_id', '名称', '数量'],
      ['1', '剑', '1'],
      ['2', '药水', '2'],
    ]);
    // Original unchanged.
    expect((db.sheet_a as TableSheet).content).toHaveLength(2);

    const explicit = insertRow(next, 'sheet_a', ['10', '盾', '1']);
    expect((explicit.sheet_a as TableSheet).content[3]).toEqual(['10', '盾', '1']);
    expect(() => insertRow(explicit, 'sheet_a', ['10', 'dup', '1'])).toThrow(/已存在/);
  });

  it('updates, upserts and deletes rows immutably', () => {
    const db = baseDb();
    const updated = updateRow(db, 'sheet_a', '1', { 数量: 9 });
    expect((updated.sheet_a as TableSheet).content[1]).toEqual(['1', '剑', '9']);
    expect((db.sheet_a as TableSheet).content[1]).toEqual(['1', '剑', '1']);

    const upsertedExisting = upsertRow(updated, 'sheet_a', ['1', '铁剑', '5']);
    expect((upsertedExisting.sheet_a as TableSheet).content).toHaveLength(2);
    expect((upsertedExisting.sheet_a as TableSheet).content[1]).toEqual(['1', '铁剑', '5']);

    const upsertedNew = upsertRow(upsertedExisting, 'sheet_a', { row_id: '7', 名称: '弓', 数量: 1 });
    expect((upsertedNew.sheet_a as TableSheet).content[2]).toEqual(['7', '弓', '1']);

    const deleted = deleteRow(upsertedNew, 'sheet_a', '1');
    expect((deleted.sheet_a as TableSheet).content).toEqual([
      ['row_id', '名称', '数量'],
      ['7', '弓', '1'],
    ]);
    expect(deleteRow(deleted, 'sheet_a', 'missing')).toBe(deleted);
  });

  it('adds, renames and removes sheets', () => {
    const db = baseDb();
    const added = addSheet(db, makeSheet('背包物品表', [['row_id', '物品'], ['1', '钥匙']], { orderNo: 3 }));
    const addedKey = Object.keys(added).find(key => key.startsWith('sheet_') && key !== 'sheet_a')!;
    expect(addedKey).toMatch(/^sheet_/);
    expect((added[addedKey] as TableSheet).orderNo).toBe(3);
    expect(() => addSheet(added, makeSheet('重复', [['row_id']]), { sheetKey: 'sheet_a' })).toThrow(/已存在/);

    const renamed = renameSheet(added, addedKey, ' 背包 ');
    expect((renamed[addedKey] as TableSheet).name).toBe('背包');
    expect((added[addedKey] as TableSheet).name).toBe('背包物品表');

    const removed = removeSheet(renamed, addedKey);
    expect(removed[addedKey]).toBeUndefined();
    expect(() => removeSheet(removed, addedKey)).toThrow(/不存在/);
  });

  it('diffs databases into added/removed/changed sheets and row patches', () => {
    const previous = makeDb({
      sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'a'], ['2', 'b']]),
      sheet_removed: makeSheet('R', [['row_id']]),
      sheet_meta: makeSheet('M', [['row_id', 'v']]),
    });
    const next = makeDb({
      sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'a2'], ['3', 'c']]),
      sheet_added: makeSheet('N', [['row_id']]),
      sheet_meta: makeSheet('M2', [['row_id', 'v']]),
    });

    const diff = diffDatabases(previous, next);
    expect(diff.hasChanges).toBe(true);
    expect(diff.addedSheetKeys).toEqual(['sheet_added']);
    expect(diff.removedSheetKeys).toEqual(['sheet_removed']);
    expect(diff.changedSheetKeys).toEqual(['sheet_a', 'sheet_meta']);

    const sheetA = diff.sheets.find(item => item.sheetKey === 'sheet_a')!;
    expect(sheetA.patches).toEqual([
      { kind: 'row_upsert', sheetKey: 'sheet_a', rowId: '1', cells: ['1', 'a2'] },
      { kind: 'row_upsert', sheetKey: 'sheet_a', rowId: '3', cells: ['3', 'c'] },
      { kind: 'row_delete', sheetKey: 'sheet_a', rowId: '2' },
    ]);

    const metaDiff = diff.sheets.find(item => item.sheetKey === 'sheet_meta')!;
    expect(metaDiff.metaChanged).toMatchObject({ name: 'M2' });
    expect((metaDiff.metaChanged as { exportConfig?: { entryName?: string } }).exportConfig?.entryName).toBe('M2');

    const structural = diffDatabases(
      makeDb({ sheet_a: makeSheet('A', [['row_id', 'v']]) }),
      makeDb({ sheet_a: makeSheet('A', [['row_id', 'v', 'new']]) }),
    );
    expect(structural.sheets[0].structureChanged).toBe(true);
    expect(structural.sheets[0].patches).toEqual([]);
    expect(diffDatabases(next, next).hasChanges).toBe(false);
  });

  it('validates canonical full/sheet checkpoints and raw snapshots', () => {
    const validDb = makeDb({ sheet_a: makeSheet('A', [['row_id', 'v'], ['1', 'x']]) });
    expect(validateCheckpoint({ kind: 'full', createdAt: 1, reason: 'init', data: validDb }).valid).toBe(true);
    expect(validateCheckpoint(validDb).valid).toBe(true);
    expect(validateCheckpoint({
      kind: 'sheet_full',
      createdAt: 1,
      reason: 'manual',
      sheetKey: 'sheet_a',
      data: validDb.sheet_a,
    }).valid).toBe(true);

    const badDb = makeDb({
      sheet_a: makeSheet('A', [
        ['row_id', 'v'],
        ['1', 'x', 'extra'],
        ['1', 'dup'],
        ['', 'empty'],
      ]),
    });
    const result = validateCheckpoint({ kind: 'full', createdAt: 1, reason: 'init', data: badDb });
    expect(result.valid).toBe(false);
    expect(result.issues.map(issue => issue.type)).toEqual(expect.arrayContaining([
      'row_width_mismatch',
      'duplicate_row_id',
      'empty_row_id',
    ]));

    expect(validateCheckpoint(null).issues[0].type).toBe('checkpoint_not_object');
    expect(validateCheckpoint({ kind: 'other', createdAt: 1, data: validDb }).issues[0].type).toBe('invalid_checkpoint_kind');
    expect(validateCheckpoint({ kind: 'full', createdAt: 1, reason: 'init', data: {} }).issues[0].type).toBe('missing_sheet');
    expect(validateCheckpoint({ kind: 'full', createdAt: 1, reason: 'init', data: { sheet_x: { content: [['id']] } } }).issues[0].type)
      .toBe('invalid_header');
  });
});
