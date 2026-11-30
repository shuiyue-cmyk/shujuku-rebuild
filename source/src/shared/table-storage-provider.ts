
import type { TableDataObject_ACU } from './models/table-data';

export type StorageMode = 'native' | 'sqlite';

export interface SqlQueryResult {
  columns: string[];
  values: (string | number | Uint8Array | null)[][];
  rowCount: number;
}

export interface SqlQueryExecutionOptions_ACU {
  suppressErrorLog?: boolean;
}

export interface SqlMutationResult {
  changes: number;
  errors: string[];
}

export interface SqlMutationResultWithView_ACU extends SqlMutationResult {
  syncedView?: TableDataObject_ACU | null;
}

export interface ApplyEditsResult {
  success: boolean;
  modifiedKeys: string[];
  appliedEdits: number;
  error?: string;
}

export interface ApplyEditsWithRowIdMaterializationResult_ACU extends ApplyEditsResult {
  materializedSqlTexts: string[];
  tableData: TableDataObject_ACU;
}

export interface SqlTableApplyScope_ACU {
  readonly isolationKey: string;
  readonly templateData: TableDataObject_ACU;
  readonly templateDataWithRows: TableDataObject_ACU;
  readonly activeSheetKeys?: readonly string[];
  readonly skippedSheets?: ReadonlyArray<{
    sheetKey: string;
    name: string;
    emptyHeaderIndexes: readonly number[];
  }>;
  readonly runtimeSchema?: RuntimeSchemaFreeze_ACU;
  readonly runtimeData?: TableDataObject_ACU;
  readonly runtimeSchemaFailure?: { code: 'SQL_RUNTIME_SCHEMA_INVALID_ACU' | 'provider_unavailable'; message: string };
}

export interface SqlTableApplyScopeRuntimeSchemaFailure_ACU {
  code: 'SQL_RUNTIME_SCHEMA_INVALID_ACU' | 'provider_unavailable';
  message: string;
}

export interface RuntimeSchemaFreeze_ACU {
  readonly bySheetKey: ReadonlyMap<string, FrozenSheetRuntimeSchema_ACU>;
  readonly sheetKeys: readonly string[];
  readonly digest: string;
}

export interface FrozenSheetRuntimeSchema_ACU {
  readonly sheetKey: string;
  readonly physicalTableName: string;
  readonly effectiveDDL: string;
  readonly columnMap: unknown;
  readonly source: string;
  readonly diagnostics: readonly string[];
}

export interface ITableStorageProvider {
  readonly mode: StorageMode;

  loadFromChat(): Promise<{
    loaded: boolean;
    source: 'merged' | 'initialized' | 'empty';
    error?: string;
  }>;

  loadFromData?(data: TableDataObject_ACU | null): Promise<{
    loaded: boolean;
    source: 'merged' | 'initialized' | 'empty';
    error?: string;
  }>;

  isReady(): boolean;

  saveToChat(
    targetSheetKeys?: string[] | null,
    updateGroupKeys?: string[] | null,
    trackingSheetKeys?: string[] | null,
    options?: { source?: string; requestId?: string; batchId?: string; operations?: unknown[]; transactionContext?: unknown },
  ): Promise<{ saved: boolean; messageIndex?: number; error?: string }>;

  getCurrentData(): TableDataObject_ACU | null;

  exportLiveRuntimeDataStrict_ACU?(): TableDataObject_ACU | null;

  replaceAllData?(data: TableDataObject_ACU): Promise<ApplyEditsResult> | ApplyEditsResult;

  applyEdits(edits: string, updateMode?: string): ApplyEditsResult;

  applyEditsBatch?(editsList: string[], updateMode?: string, paramsList?: (string | number | null)[][]): ApplyEditsResult;

  applyEditsWithSystemRowIds?(
    editsList: string[],
    updateMode?: string,
    scope?: SqlTableApplyScope_ACU,
  ): ApplyEditsWithRowIdMaterializationResult_ACU;

  syncAutoNumberedColumns_ACU?(before: TableDataObject_ACU, after: TableDataObject_ACU, sheetKeys: readonly string[]): void;

  createRuntimeSnapshot?(): unknown;

  restoreRuntimeSnapshot?(snapshot: unknown): Promise<void>;

  refreshNameMapperForData_ACU?(data: TableDataObject_ACU): boolean;

  clearRuntimeData(): void;

  executeQuery(
    sql: string,
    params?: (string | number | null)[],
    options?: SqlQueryExecutionOptions_ACU,
  ): SqlQueryResult;

  executeMutation(sql: string, params?: (string | number | null)[]): SqlMutationResultWithView_ACU;

  dispose(): void;
}
