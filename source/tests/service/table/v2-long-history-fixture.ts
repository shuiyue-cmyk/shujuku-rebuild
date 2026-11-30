
import type { TableStorageFrameV2_ACU } from '../../../../src/service/table/storage-frame-v2-types';

const SHEET_COUNT = 17;
const FRAME_COUNT = 62;
const OPERATIONS_PER_FRAME = 11;

function sheetKey(index: number): string {
  return `sheet_${index}`;
}

function physicalTableName(index: number): string {
  return `tbl_${index}`;
}

function makeSheet(index: number): any {
  return {
    uid: `uid_${index}`,
    name: `表${index}`,
    content: [
      ['row_id', 'name', 'value'],
      ['1', `初始行${index}`, index],
    ],
    sourceData: {
      ddl: `CREATE TABLE ${physicalTableName(index)} (row_id INTEGER PRIMARY KEY, name TEXT, value INTEGER);`,
    },
    updateConfig: {},
    exportConfig: {},
    orderNo: index,
  };
}

function makeCheckpointData(): any {
  const data: any = { mate: { type: 'acu', version: 1 } };
  for (let i = 0; i < SHEET_COUNT; i += 1) {
    data[sheetKey(i)] = makeSheet(i);
  }
  return data;
}

function makeFrame(index: number): TableStorageFrameV2_ACU {
  if (index === 0) {
    return {
      version: 2,
      checkpoint: {
        kind: 'full',
        createdAt: 1,
        reason: 'init',
        data: makeCheckpointData(),
      },
      logEntries: [],
    };
  }

  const operations: any[] = [];
  const frameBase = index * 1000;
  for (let op = 0; op < OPERATIONS_PER_FRAME; op += 1) {
    const target = (index + op) % SHEET_COUNT;
    if (op === 10) {
      operations.push({ kind: 'data_replace', data: makeCheckpointData(), reason: 'frame_rollup' });
    } else if (op % 5 === 4) {
      operations.push({ kind: 'row_upsert', sheetKey: sheetKey(target), rowId: String(op + 1), cells: [String(op + 1), `行${frameBase + op}`, op] });
    } else {
      operations.push({
        kind: 'sql_sheet_batch',
        sheetKey: sheetKey(target),
        tableName: physicalTableName(target),
        statements: [`INSERT INTO ${physicalTableName(target)} (row_id, name, value) VALUES (?, ?, ?)`],
        params: [[frameBase + op, `sql${frameBase + op}`, op]],
        reason: 'system',
      });
    }
  }

  return {
    version: 2,
    logEntries: [{
      seq: index,
      entryId: `frame-${index}`,
      createdAt: index + 1,
      source: 'auto_fill',
      targetMessageIndex: index,
      aiFloor: 1,
      filledSheetKeys: [],
      changedSheetKeys: [],
      groupKeys: [],
      operations,
    }],
  };
}

export interface LongHistoryFixture_ACU {
  chat: any[];
  sqlBatchPerFrame: number;
  rowUpsertPerFrame: number;
  dataReplacePerFrame: number;
  frameCount: number;
  sheetCount: number;
  totalOperations: number;
  totalSqlOperations: number;
}

export function buildLongHistoryFixture_ACU(): LongHistoryFixture_ACU {
  const chat: any[] = [];
  for (let i = 0; i < FRAME_COUNT; i += 1) {
    chat.push({
      is_user: false,
      mes: `消息 ${i}`,
      TavernDB_ACU_IsolatedData: {
        '': {
          _acu_storage_version: 2,
          storageFrame: makeFrame(i),
        },
      },
    });
  }

  const sqlBatchPerFrame = OPERATIONS_PER_FRAME - 3;
  const rowUpsertPerFrame = 2;
  const dataReplacePerFrame = 1;
  const totalOperations = (FRAME_COUNT - 1) * OPERATIONS_PER_FRAME;
  const totalSqlOperations = (FRAME_COUNT - 1) * sqlBatchPerFrame;

  return {
    chat,
    sqlBatchPerFrame,
    rowUpsertPerFrame,
    dataReplacePerFrame,
    frameCount: FRAME_COUNT,
    sheetCount: SHEET_COUNT,
    totalOperations,
    totalSqlOperations,
  };
}
