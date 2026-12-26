import { describe, expect, it } from 'vitest';
import {
  createEmptySheet,
  type TableCatalog,
  type TableSheet,
} from '@core/table-model';
import {
  applySummaryIndexSequence,
  enforceLocksOnCatalogDiff,
  formatSummaryIndexCode,
  getLockScopeKey,
  getSummaryIndexColumnIndex,
  isSummaryOrChronicleSheet,
  makeCellLockKey,
  normalizeLockBucket,
  repairCatalogIntegrity,
  resolveLockStateForSheet,
} from '@domain/table';
import type { TableLockBucket } from '@domain/contracts';

function makeMate(): TableCatalog['mate'] {
  return {
    type: 'chatSheets',
    version: 1,
    updateConfigUiSentinel: -1,
    globalInjectionConfig: {
      readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
    },
  };
}

function makeCharsSheet(): TableSheet {
  const sheet = createEmptySheet({
    uid: 'sheet_chars',
    name: '角色表',
    headers: ['row_id', '姓名', '境界', '门派'],
    orderNo: 0,
  });
  sheet.content.push([1, '林风', '筑基', '青云宗']);
  sheet.content.push([2, '苏璃', '金丹', '玄冰阁']);
  sheet.content.push([3, '陈默', '练气', '散修']);
  return sheet;
}

function makeSummarySheet(): TableSheet {
  const sheet = createEmptySheet({
    uid: 'sheet_summary',
    name: '纪要表',
    headers: ['row_id', '编码索引', '事件', '地点'],
    orderNo: 1,
  });
  sheet.content.push([1, 'AM0001', '初入宗门', '青云山']);
  sheet.content.push([2, 'AM0002', '秘境试炼', '幽影谷']);
  return sheet;
}

describe('table-lock-manager', () => {
  it('computes deterministic lock scope keys', () => {
    expect(getLockScopeKey(null, '')).toBe('default::');
    expect(getLockScopeKey('  ', 'branch_a')).toBe('default::branch_a');
    expect(getLockScopeKey('chat_001', 'main')).toBe('chat_001::main');
  });

  it('migrates legacy positional index buckets to v2 identity locks using sheet.content', () => {
    const sheet = makeCharsSheet();
    const migrated = normalizeLockBucket(
      {
        rows: [0, 2, 99, -1, 0],
        cols: [1, 10, 1],
        cells: ['1:0', '1:2', 'bad', '99:0', '1:0'],
      },
      sheet,
    );

    expect(migrated).toEqual({
      v: 2,
      rowIds: ['1', '3'],
      colNames: ['境界'],
      cells: [
        ['2', '姓名'],
        ['2', '门派'],
      ],
    });
  });

  it('drops unmigratable legacy buckets when sheet content is absent and normalizes v2 buckets', () => {
    expect(normalizeLockBucket({ rows: [0], cols: [1], cells: ['0:1'] })).toEqual({
      v: 2,
      rowIds: [],
      colNames: [],
      cells: [],
    });

    const normalizedV2 = normalizeLockBucket({
      v: 2,
      rowIds: [' 1 ', '1', '', null, '2'],
      colNames: ['姓名', '姓名', ''],
      cells: [
        ['1', '境界'],
        ['1', '境界'],
        ['', '门派'],
      ],
    });

    expect(normalizedV2).toEqual({
      v: 2,
      rowIds: ['1', '2'],
      colNames: ['姓名'],
      cells: [['1', '境界']],
    });
  });

  it('resolves v2 identity locks into both identity sets and current index views after row reorder', () => {
    const sheet = makeCharsSheet();
    // Simulate inserting a new row at the top so row_id=2 shifts from index 1 -> 2
    sheet.content = [
      ['row_id', '姓名', '境界', '门派'],
      [99, '新角色', '化神', '天道宗'],
      [1, '林风', '筑基', '青云宗'],
      [2, '苏璃', '金丹', '玄冰阁'],
    ];

    const bucket: TableLockBucket = {
      v: 2,
      rowIds: ['2'],
      colNames: ['境界'],
      cells: [['1', '门派']],
    };

    const state = resolveLockStateForSheet(bucket, sheet);
    expect(state.hasAny).toBe(true);
    expect(state.rowIds.has('2')).toBe(true);
    expect(state.colNames.has('境界')).toBe(true);
    expect(state.cellKeys.has(makeCellLockKey('1', '门派'))).toBe(true);
    // Current indices reflect shifted positions
    expect(Array.from(state.rows)).toEqual([2]);
    expect(Array.from(state.cols)).toEqual([1]);
    expect(Array.from(state.cellIndices)).toEqual(['1:2']);
  });

  it('enforces row, column, cell, and special summary index locks on catalog diff', () => {
    const previous: TableCatalog = {
      mate: makeMate(),
      sheet_chars: makeCharsSheet(),
      sheet_summary: makeSummarySheet(),
    };

    const candidate: TableCatalog = {
      mate: makeMate(),
      sheet_chars: {
        ...makeCharsSheet(),
        content: [
          ['row_id', '姓名', '境界', '门派'],
          // Row 1 deleted (locked row!)
          // Row 2 modified in locked col 境界 and unlocked col 姓名
          [2, '苏璃·改', '元婴', '玄冰阁'],
          // Row 3 modified in locked col 境界, locked cell [3, 门派], and unlocked col 姓名
          [3, '陈默·改', '筑基', '篡改门派'],
          // New row 4 inserted (must be allowed!)
          [4, '陆雪', '筑基', '青云宗'],
        ],
      },
      sheet_summary: {
        ...makeSummarySheet(),
        content: [
          ['row_id', '编码索引', '事件', '地点'],
          // Attempt to tamper with special locked summary index AM0001
          [1, 'AM9999', '初入宗门（补充）', '青云山'],
          [2, 'AM0002', '秘境试炼', '幽影谷'],
        ],
      },
    };

    const locks: Record<string, TableLockBucket> = {
      sheet_chars: {
        v: 2,
        rowIds: ['1'],
        colNames: ['境界'],
        cells: [['3', '门派']],
      },
    };

    const enforced = enforceLocksOnCatalogDiff(previous, candidate, locks, {
      sheet_summary: true,
    });

    // 1 deleted locked row + 2 locked col cells (row 2 & row 3 境界) + 1 locked cell ([3, 门派]) + 1 special summary index
    expect(enforced.violationsBlocked).toBe(5);
    const chars = enforced.catalog.sheet_chars as TableSheet;
    // Locked row 1 was restored
    expect(chars.content.find(r => r[0] === 1)).toEqual([1, '林风', '筑基', '青云宗']);
    // Row 2 kept unlocked name update but restored locked col 境界
    expect(chars.content.find(r => r[0] === 2)).toEqual([2, '苏璃·改', '金丹', '玄冰阁']);
    // Row 3 kept unlocked 姓名 update but restored locked col 境界 and locked cell 门派
    expect(chars.content.find(r => r[0] === 3)).toEqual([3, '陈默·改', '练气', '散修']);
    // New row 4 preserved
    expect(chars.content.find(r => r[0] === 4)).toEqual([4, '陆雪', '筑基', '青云宗']);

    const summary = enforced.catalog.sheet_summary as TableSheet;
    // Special summary index restored, unlocked event update preserved
    expect(summary.content[1]).toEqual([1, 'AM0001', '初入宗门（补充）', '青云山']);
  });

  it('defaults specialIndexLocks to locked when unset and unlocks only when explicitly false', () => {
    const previous: TableCatalog = {
      mate: makeMate(),
      sheet_summary: makeSummarySheet(),
    };
    const candidate: TableCatalog = {
      mate: makeMate(),
      sheet_summary: {
        ...makeSummarySheet(),
        content: [
          ['row_id', '编码索引', '事件', '地点'],
          [1, 'AM9999', '初入宗门', '青云山'],
          [2, 'AM0002', '秘境试炼', '幽影谷'],
        ],
      },
    };

    const lockedByDefault = enforceLocksOnCatalogDiff(previous, candidate, {});
    expect(lockedByDefault.violationsBlocked).toBe(1);
    expect((lockedByDefault.catalog.sheet_summary as TableSheet).content[1]?.[1]).toBe('AM0001');

    const explicitlyUnlocked = enforceLocksOnCatalogDiff(previous, candidate, {}, {
      sheet_summary: false,
    });
    expect(explicitlyUnlocked.violationsBlocked).toBe(0);
    expect((explicitlyUnlocked.catalog.sheet_summary as TableSheet).content[1]?.[1]).toBe('AM9999');
  });

  it('lazily migrates v2 buckets carrying preserved legacy positional fields', () => {
    const withLegacy = {
      v: 2 as const,
      rowIds: ['3'],
      colNames: [],
      cells: [],
      legacy: { rows: [0], cols: [1], cells: ['1:2'] },
    };

    // Without sheet: preserves legacy payload
    expect(normalizeLockBucket(withLegacy)).toEqual(withLegacy);

    // With sheet: merges legacy identities into v2 bucket
    const sheet = makeCharsSheet();
    expect(normalizeLockBucket(withLegacy, sheet)).toEqual({
      v: 2,
      rowIds: ['3', '1'],
      colNames: ['境界'],
      cells: [['2', '门派']],
    });
  });
});

describe('summary-timeline', () => {
  it('detects summary/chronicle sheets and renumbers the whole index column when lock-enabled (P0-09)', () => {
    const summary = makeSummarySheet();
    expect(isSummaryOrChronicleSheet(summary)).toBe(true);
    expect(getSummaryIndexColumnIndex(summary)).toBe(1);
    expect(formatSummaryIndexCode(7)).toBe('AM0007');
    expect(formatSummaryIndexCode(12, 'ev')).toBe('EV0012');

    const withMissing = {
      ...summary,
      content: [
        ...summary.content,
        [3, null, '下山历练', '南疆'],
        [4, 'CUSTOM-TAG', '特殊条目', '北冥'],
      ],
    };

    const lockedResult = applySummaryIndexSequence(withMissing, { locked: true });
    // Enabled: entire column renumbered by position (missing + garbled alike).
    expect(lockedResult.reassignedCount).toBe(2);
    expect(lockedResult.sheet.content[1]![1]).toBe('AM0001');
    expect(lockedResult.sheet.content[2]![1]).toBe('AM0002');
    expect(lockedResult.sheet.content[3]![1]).toBe('AM0003');
    expect(lockedResult.sheet.content[4]![1]).toBe('AM0004');

    // Disabled: codes left completely intact.
    const unlockedResult = applySummaryIndexSequence(withMissing, { locked: false });
    expect(unlockedResult.reassignedCount).toBe(0);
    expect(unlockedResult.sheet.content[3]![1]).toBeNull();
    expect(unlockedResult.sheet.content[4]![1]).toBe('CUSTOM-TAG');
  });

  it('repairs missing/duplicate row_ids, row lengths, orderNo, and mate', () => {
    const broken: TableCatalog = {
      mate: {
        type: '',
        version: Number.NaN,
        updateConfigUiSentinel: -1,
        globalInjectionConfig: {
          readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
          wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        },
      },
      sheet_broken: {
        ...createEmptySheet({
          uid: 'sheet_broken',
          name: '测试表',
          headers: ['row_id', 'A', 'B'],
          orderNo: -5,
        }),
        content: [
          ['row_id', 'A', 'B'],
          [1, 'x'],
          [1, 'y', 'z', 'extra'],
          [null, 'p', 'q'],
        ],
      },
    };

    const { catalog, repairs } = repairCatalogIntegrity(broken);
    expect(repairs.length).toBeGreaterThanOrEqual(4);
    expect(catalog.mate.type).toBe('chatSheets');
    expect(catalog.mate.version).toBe(1);
    const sheet = catalog.sheet_broken as TableSheet;
    expect(sheet.orderNo).toBe(0);
    // Overflow cells are preserved by extending the header (width 4), never
    // silently truncated.
    expect(sheet.content[0]).toHaveLength(4);
    expect(sheet.content.slice(1).map(r => r.length)).toEqual([4, 4, 4]);
    expect(sheet.content[2]?.[3]).toBe('extra');
    expect(repairs.some(r => r.includes('extended header'))).toBe(true);
    const ids = sheet.content.slice(1).map(r => r[0]);
    expect(new Set(ids).size).toBe(3);
  });

  it('returns structured revertedLockItems for blocked row/col/cell/special_index violations', () => {
    const prevSheet = createEmptySheet({
      uid: 'sheet_summary',
      name: '总结表',
      headers: ['row_id', '编码索引', '内容', '备注'],
      orderNo: 0,
    });
    prevSheet.content.push([1, 'AM0001', '原内容', '原备注']);
    prevSheet.content.push([2, 'AM0002', '第二行', '备注二']);
    const previous: TableCatalog = {
      mate: {
        type: 'chatSheets',
        version: 1,
        updateConfigUiSentinel: -1,
        globalInjectionConfig: {
          readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
          wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        },
      },
      sheet_summary: prevSheet,
    };

    const candSheet = createEmptySheet({
      uid: 'sheet_summary',
      name: '总结表',
      headers: ['row_id', '编码索引', '内容', '备注'],
      orderNo: 0,
    });
    candSheet.content.push([1, 'AM0001', '改动内容', '改动备注']);
    candSheet.content.push([2, 'AM9999', '第二行', '备注二']);
    const candidate: TableCatalog = {
      ...previous,
      sheet_summary: candSheet,
    };

    const enforced = enforceLocksOnCatalogDiff(
      previous,
      candidate,
      {
        sheet_summary: { v: 2, rowIds: ['1'], colNames: [], cells: [] },
      },
      { sheet_summary: true },
    );

    expect(enforced.violationsBlocked).toBeGreaterThanOrEqual(3);
    expect(enforced.revertedLockItems.some(i => i.kind === 'row' && i.target === '1')).toBe(true);
    expect(enforced.revertedLockItems.some(i => i.kind === 'special_index' && i.target === '2:编码索引')).toBe(true);
  });
});
