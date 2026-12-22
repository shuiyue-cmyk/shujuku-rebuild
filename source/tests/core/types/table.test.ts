import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  getSheetKeys,
  getTableSheets,
  isTableMate,
  isTableSheet,
  TABLE_FILL_DONE_TOOL_NAME,
  TABLE_FILL_SQL_TOOL_NAME,
} from '../../../src/core/types/table';
import type {
  CheckpointRecord,
  FillToolCall,
  FillToolResult,
  RowPatch,
  SheetExportConfig,
  SheetIdentity,
  SheetUpdateConfig,
  SqlQueryResult,
  TableCheckpointV2,
  TableDatabase,
  TableDiff,
  TableHistoryFrame,
  TableHistoryFrameV1Snapshot,
  TableHistoryFrameV2Delta,
  TableMate,
  TableMutationLogEntryV2,
  TableMutationOperation,
  TableRow,
  TableSheet,
  TableStorageFrameV2,
  TableUpdateFailure,
  TableUpdateRequest,
  TableUpdateResult,
  TableUpdateSuccess,
} from '../../../src/core/types/table';

const placement = { position: 'before_char', depth: 2, order: 99981 };

const exportConfigFixture: SheetExportConfig = {
  enabled: true,
  splitByRow: false,
  entryName: '主角信息表',
  entryType: 'selective',
  keywords: '主角,信息',
  preventRecursion: true,
  injectionTemplate: '{{content}}',
  extraIndexEnabled: false,
  extraIndexEntryName: '',
  extraIndexColumns: [],
  extraIndexColumnModes: {},
  extraIndexInjectionTemplate: '',
  entryPlacement: placement,
  extraIndexPlacement: placement,
  fixedEntryPlacement: placement,
  fixedIndexPlacement: placement,
};

const updateConfigFixture: SheetUpdateConfig = {
  uiSentinel: -1,
  contextDepth: 2,
  updateFrequency: 1,
  batchSize: 3,
  skipFloors: 0,
  sendRowsSqlTemplate: 'SELECT * FROM {{table}}',
};

const makeSheet = (overrides: Partial<TableSheet> = {}): TableSheet => ({
  uid: 'sheet_alpha',
  name: '主角信息表',
  sourceData: {
    note: '主角信息',
    initNode: '',
    deleteNode: '',
    updateNode: '',
    insertNode: '',
    ddl: 'CREATE TABLE protagonist (row_id INTEGER PRIMARY KEY, 姓名 TEXT);',
    hiddenPhysicalColumns: [],
    tableAliases: ['主角'],
    columnAliases: { 姓名: ['名字'] },
  },
  content: [
    ['row_id', '姓名', '备注'],
    ['1', '主角', '初始'],
  ],
  updateConfig: updateConfigFixture,
  exportConfig: exportConfigFixture,
  orderNo: 0,
  ...overrides,
});

const mateFixture: TableMate = {
  type: 'chatSheets',
  version: 1,
  updateConfigUiSentinel: -1,
  globalInjectionConfig: {
    readableEntryPlacement: { position: 'before_char', depth: 2, order: 99981 },
    wrapperPlacement: { position: 'before_char', depth: 2, order: 99980 },
  },
};

const databaseFixture: TableDatabase = {
  mate: mateFixture,
  sheet_alpha: makeSheet(),
  sheet_beta: makeSheet({ uid: 'sheet_beta', name: '纪要表', orderNo: 1, content: [['row_id', '概要']] }),
};

describe('core/types/table — legacy shape contracts', () => {
  it('models sheet and mate with persisted field names', () => {
    expect(databaseFixture.mate.type).toBe('chatSheets');
    expect(databaseFixture.sheet_alpha.orderNo).toBe(0);
    expect(databaseFixture.sheet_alpha.sourceData.ddl).toContain('row_id INTEGER PRIMARY KEY');
    expectTypeOf(databaseFixture.mate).toEqualTypeOf<TableMate>();
    expectTypeOf(databaseFixture.sheet_alpha).toEqualTypeOf<TableSheet>();
    expectTypeOf<TableSheet['content']>().toEqualTypeOf<TableRow[]>();
    expectTypeOf<TableRow>().toEqualTypeOf<(string | null)[]>();
  });

  it('identifies sheets and mates at runtime', () => {
    expect(isTableSheet(databaseFixture.sheet_alpha)).toBe(true);
    expect(isTableSheet(mateFixture)).toBe(false);
    expect(isTableSheet(null)).toBe(false);
    expect(isTableSheet([])).toBe(false);
    expect(isTableSheet({ ...databaseFixture.sheet_alpha, content: 'broken' })).toBe(false);

    expect(isTableMate(databaseFixture.mate)).toBe(true);
    expect(isTableMate(databaseFixture.sheet_alpha)).toBe(false);
    expect(isTableMate(undefined)).toBe(false);
    expect(isTableMate({ ...mateFixture, globalInjectionConfig: null })).toBe(false);
  });

  it('returns sheet entries sorted by orderNo then sheetKey and skips malformed entries', () => {
    const noisy = {
      mate: mateFixture,
      sheet_beta: makeSheet({ uid: 'sheet_beta', name: 'Beta', orderNo: 2 }),
      sheet_alpha: makeSheet({ uid: 'sheet_alpha', name: 'Alpha', orderNo: 0 }),
      sheet_tie: makeSheet({ uid: 'sheet_tie', name: 'Tie', orderNo: 2 }),
      sheet_broken: { uid: 'x' },
      other: 42,
    };
    const entries = getTableSheets(noisy);
    expect(entries.map(entry => entry.sheetKey)).toEqual(['sheet_alpha', 'sheet_beta', 'sheet_tie']);
    expect(getSheetKeys(noisy)).toEqual(['sheet_alpha', 'sheet_beta', 'sheet_tie']);
    expect(getTableSheets(null)).toEqual([]);
    expect(getSheetKeys({ notASheet: {} })).toEqual([]);
  });

  it('keeps sheet identity fields strongly typed', () => {
    const identity: SheetIdentity = {
      sheetKey: 'sheet_alpha',
      uid: 'sheet_alpha',
      name: '主角信息表',
      canonicalName: '主角信息表',
      physicalTableName: 'zhujiaoxinxibiao',
    };
    expect(identity.physicalTableName).toBe('zhujiaoxinxibiao');
    expectTypeOf<SheetIdentity['sheetKey']>().toEqualTypeOf<string>();
  });
});

describe('core/types/table — V2 frame, operations and history', () => {
  const fullCheckpoint: TableCheckpointV2 = {
    kind: 'full',
    createdAt: 1_700_000_000_000,
    reason: 'init',
    data: databaseFixture,
    scheduleSummary: { sheet_alpha: { lastFilledAiFloor: 1, lastChangedAiFloor: 1 } },
    event: { filledSheetKeys: ['sheet_alpha'], changedSheetKeys: ['sheet_alpha'], groupKeys: ['g1'] },
    manualRefillProgress: {
      kind: 'manual_refill',
      status: 'in_progress',
      selectedSheetKeys: ['sheet_alpha'],
      contextMessageIndices: [0, 1],
      originalStartMessageIndex: 0,
      targetMessageIndex: 1,
      batchSize: 3,
      completedUntilMessageIndex: 0,
      updatedAt: 1_700_000_000_001,
    },
    restoreUpToAiFloor: 1,
  };

  const operations: TableMutationOperation[] = [
    {
      kind: 'sql_sheet_batch',
      sheetKey: 'sheet_alpha',
      statements: ['UPDATE protagonist SET 备注 = ? WHERE row_id = ?'],
      params: [['更新', '1']],
      tableName: 'zhujiaoxinxibiao',
      reason: 'system',
    },
    { kind: 'row_upsert', sheetKey: 'sheet_alpha', rowId: '2', cells: ['2', '新角色', ''] },
    { kind: 'row_delete', sheetKey: 'sheet_alpha', rowId: '3' },
    {
      kind: 'meta_update',
      sheetKey: 'sheet_alpha',
      meta: { name: '主角信息', orderNo: 1, sourceData: { note: '备注' } },
    },
    {
      kind: 'sheet_schema_migrate',
      contractVersion: 2,
      sheetKey: 'sheet_alpha',
      beforeSchemaDigest: 'before',
      targetSchemaDigest: 'after',
      beforeSchema: {
        descriptorVersion: 2,
        uid: 'sheet_alpha',
        tableName: 'zhujiaoxinxibiao',
        headers: ['row_id', '姓名'],
        ddl: 'CREATE TABLE protagonist (row_id INTEGER PRIMARY KEY, 姓名 TEXT);',
        normalizedSql: '...',
        columns: [{ index: 0, physicalName: 'row_id', displayHeader: 'row_id', normalizedDefinition: 'INTEGER PRIMARY KEY' }],
        tableConstraints: [],
        tableSuffix: '',
      },
      targetSchema: {
        descriptorVersion: 2,
        uid: 'sheet_alpha',
        tableName: 'zhujiaoxinxibiao',
        headers: ['row_id', '姓名', '年龄'],
        ddl: 'CREATE TABLE protagonist (row_id INTEGER PRIMARY KEY, 姓名 TEXT, 年龄 INTEGER);',
        normalizedSql: '...',
        columns: [{ index: 0, physicalName: 'row_id', displayHeader: 'row_id', normalizedDefinition: 'INTEGER PRIMARY KEY' }],
        tableConstraints: [],
        tableSuffix: '',
      },
      physicalColumnMappings: [{ fromPhysicalName: '姓名', toPhysicalName: '姓名' }],
      fills: { 年龄: { kind: 'literal', literal: { kind: 'integer', sql: '0', value: 0 } } },
      conversions: [{ fromPhysicalName: '姓名', toPhysicalName: '姓名', policy: { kind: 'identity' } }],
      dryRun: { convertedRowCount: 1, failedRowCount: 0, lossyRowCount: 0 },
      migrationPolicy: { destructiveChangeConfirmed: false, lossyConversionConfirmed: false },
    },
  ];

  const logEntry: TableMutationLogEntryV2 = {
    seq: 2,
    entryId: 'entry-2',
    createdAt: 1_700_000_000_002,
    source: 'auto_fill',
    targetMessageIndex: 3,
    aiFloor: 2,
    filledSheetKeys: ['sheet_alpha'],
    changedSheetKeys: ['sheet_alpha'],
    operations,
    baseRevision: '1:init',
    parentRevision: '1:init',
    commitRevision: '2:entry-2',
    writeSet: [{ kind: 'row', sheetKey: 'sheet_alpha', rowId: '2' }, { kind: 'sheet', sheetKey: 'sheet_alpha' }],
  };

  const frameFixture: TableStorageFrameV2 = {
    version: 2,
    headRevision: '2:entry-2',
    checkpoint: fullCheckpoint,
    perSheetCheckpoints: {
      sheet_alpha: {
        kind: 'sheet_full',
        createdAt: 1_700_000_000_003,
        reason: 'schema_change',
        sheetKey: 'sheet_alpha',
        data: makeSheet(),
        baseRevision: '2:entry-2',
        timeline: { kind: 'sheet_rebase', activateAtMessageIndex: 3, afterSeq: 2 },
      },
    },
    logEntries: [logEntry],
    summaryVectorIndexFrame: {
      version: 3,
      sourceTableKey: 'sheet_beta',
      checkpoint: {
        kind: 'vector_full',
        createdAt: 1_700_000_000_004,
        reason: 'initial',
        sourceTableKey: 'sheet_beta',
        tableCheckpointFingerprint: 'fp',
        embedding: { endpointFingerprint: 'ep', model: 'emb', dimension: 1536, sourceTextVersion: 1 },
        rowCount: 0,
        vectorRevision: 'rev',
        manifestRef: { manifestHash: 'm', path: 'm.json', byteLength: 10 },
        packRefs: [],
      },
      logEntries: [
        {
          seq: 1,
          entryId: 'vec-1',
          createdAt: 1_700_000_000_005,
          sourceTableEntry: { entryId: 'entry-2', commitRevision: '2:entry-2', messageIndex: 3 },
          embedding: { endpointFingerprint: 'ep', model: 'emb', dimension: 1536, sourceTextVersion: 1 },
          packRefs: [],
          operations: [{ kind: 'row_remove', rowId: '1' }],
        },
      ],
    },
  };

  it('round-trips a full V2 frame with its persisted field names', () => {
    const cloned = JSON.parse(JSON.stringify(frameFixture)) as TableStorageFrameV2;
    expect(cloned).toEqual(frameFixture);
    expect(cloned.version).toBe(2);
    expect(cloned.checkpoint?.kind).toBe('full');
    expect(cloned.checkpoint?.data.mate.updateConfigUiSentinel).toBe(-1);
    expect(cloned.perSheetCheckpoints?.sheet_alpha.timeline?.kind).toBe('sheet_rebase');
    expect(cloned.perSheetCheckpoints?.sheet_alpha.timeline?.afterSeq).toBe(2);
    expect(cloned.logEntries[0].commitRevision).toBe('2:entry-2');
    expect(cloned.summaryVectorIndexFrame?.version).toBe(3);
  });

  it('discriminates V2 operations by kind', () => {
    const kinds = operations.map(operation => operation.kind);
    expect(kinds).toEqual(['sql_sheet_batch', 'row_upsert', 'row_delete', 'meta_update', 'sheet_schema_migrate']);
    expect(JSON.parse(JSON.stringify(operations))).toEqual(operations);
  });

  it('narrows history frames between V1 snapshots and V2 delta frames', () => {
    const v1: TableHistoryFrameV1Snapshot = {
      version: 1,
      kind: 'snapshot',
      messageIndex: 2,
      aiFloor: 2,
      data: databaseFixture,
      modifiedKeys: ['sheet_alpha'],
      updateGroupKeys: [],
    };
    const v2: TableHistoryFrameV2Delta = {
      version: 2,
      kind: 'delta_frame',
      messageIndex: 3,
      aiFloor: 2,
      frame: frameFixture,
    };
    const describe = (frame: TableHistoryFrame): string => (
      frame.version === 1 ? `v1:${frame.kind}:${Object.keys(frame.data).length}` : `v2:${frame.frame.version}:${frame.frame.logEntries.length}`
    );
    expect(describe(v1)).toBe('v1:snapshot:3');
    expect(describe(v2)).toBe('v2:2:1');
    expectTypeOf<Extract<TableHistoryFrame, { version: 1 }>>().toEqualTypeOf<TableHistoryFrameV1Snapshot>();
    expectTypeOf<Extract<TableHistoryFrame, { version: 2 }>>().toEqualTypeOf<TableHistoryFrameV2Delta>();
  });
});

describe('core/types/table — diffs, update results, fill tools and checkpoints', () => {
  it('supports row patches, table diffs and update results', () => {
    const patches: RowPatch[] = [
      { kind: 'row_upsert', sheetKey: 'sheet_alpha', rowId: '2', cells: ['2', '新角色', ''] },
      { kind: 'row_delete', sheetKey: 'sheet_alpha', rowId: '1' },
    ];
    const diff: TableDiff = {
      sheets: [{ sheetKey: 'sheet_alpha', status: 'changed', patches }],
      changedSheetKeys: ['sheet_alpha'],
      addedSheetKeys: [],
      removedSheetKeys: [],
      hasChanges: true,
    };
    expect(diff.hasChanges).toBe(true);

    const request: TableUpdateRequest = {
      source: 'auto_fill',
      operations: patches,
      targetMessageIndex: 3,
      aiFloor: 2,
      updateMode: 'auto_standard',
      writeSet: [{ kind: 'sheet', sheetKey: 'sheet_alpha' }],
      requestId: 'req-1',
      filledSheetKeys: ['sheet_alpha'],
      changedSheetKeys: ['sheet_alpha'],
      groupKeys: ['g1'],
    };
    expect(request.operations).toHaveLength(2);

    const success: TableUpdateSuccess = {
      ok: true,
      changedSheetKeys: ['sheet_alpha'],
      filledSheetKeys: ['sheet_alpha'],
      targetMessageIndex: 3,
      aiFloor: 2,
      revision: '2:entry-2',
      checkpointWritten: false,
    };
    const failure: TableUpdateFailure = {
      ok: false,
      error: 'target floor changed',
      errorCategory: 'precondition',
      targetMessageIndex: 3,
    };
    const describeResult = (result: TableUpdateResult): string => (
      result.ok ? `ok:${result.changedSheetKeys.join(',')}` : `fail:${result.errorCategory}:${result.error}`
    );
    expect(describeResult(success)).toBe('ok:sheet_alpha');
    expect(describeResult(failure)).toBe('fail:precondition:target floor changed');
    expectTypeOf<Extract<TableUpdateResult, { ok: true }>>().toEqualTypeOf<TableUpdateSuccess>();
    expectTypeOf<Extract<TableUpdateResult, { ok: false }>>().toEqualTypeOf<TableUpdateFailure>();
  });

  it('exposes SQL results and fill tool contracts', () => {
    const sqlResult: SqlQueryResult = {
      columns: ['row_id', '姓名'],
      values: [['1', '主角'], [2, null]],
      rowCount: 2,
    };
    expect(sqlResult.rowCount).toBe(2);
    expectTypeOf<SqlQueryResult['values'][number][number]>().toEqualTypeOf<string | number | Uint8Array | null>();

    const calls: FillToolCall[] = [
      { id: 'call_1', name: TABLE_FILL_SQL_TOOL_NAME, arguments: '{"sql":"DELETE FROM t WHERE row_id = 1;"}' },
      { id: 'call_2', name: TABLE_FILL_DONE_TOOL_NAME, arguments: { confirmed: true } },
    ];
    expect(calls.map(call => call.name)).toEqual(['table_sql', 'table_fill_done']);

    const resolved: FillToolResult = { ok: true, text: '<tableEdit>DELETE FROM t WHERE row_id = 1;</tableEdit>', viaTool: true };
    const rejected: FillToolResult = { ok: false, error: 'bad arguments' };
    expect(resolved.ok && resolved.viaTool).toBe(true);
    expect(!rejected.ok && rejected.error).toBe('bad arguments');
  });

  it('models the portable checkpoint record exactly', () => {
    const record: CheckpointRecord = {
      format: 'acu-table-checkpoint',
      version: 1,
      createdAt: 1_700_000_000_000,
      source: { storageMode: 'sqlite' },
      tableSnapshot: databaseFixture,
      templateSnapshot: { data: databaseFixture, presetName: '时间召回' },
      guideSnapshot: { data: { tags: {} } },
      integrity: { algorithm: 'fnv1a', payloadHash: 'abc123' },
    };
    expect(JSON.parse(JSON.stringify(record))).toEqual(record);
    expect(record.format).toBe('acu-table-checkpoint');
  });
});
