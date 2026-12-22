/**
 * Canonical table model and V2 storage-frame contracts.
 *
 * Property names are persisted JSON contracts inherited from legacy
 * `Sheet_ACU` / `TableStorageFrameV2_ACU`; they must not be renamed.
 */

export type TableCellValue = string | null;

/** A content row. `row[0]` is the stable `row_id` for data rows; `content[0]` is the header row. */
export type TableRow = TableCellValue[];

export interface PlacementConfig {
  position: string;
  depth: number;
  order: number;
}

export interface SheetUpdateConfig {
  /** `-1` means "inherit UI/default"; migrated once from the legacy `0` sentinel. */
  uiSentinel: number;
  contextDepth: number;
  updateFrequency: number;
  batchSize: number;
  skipFloors: number;
  sendRowsSqlTemplate?: string;
  /** Legacy template field kept verbatim. */
  sendLatestRows?: number;
  /** Runtime-only grouping hint; never persisted. */
  groupId?: string;
}

export interface SheetExportConfig {
  enabled: boolean;
  splitByRow: boolean;
  entryName: string;
  entryType: string;
  keywords: string;
  preventRecursion: boolean;
  injectionTemplate: string;
  extraIndexEnabled: boolean;
  extraIndexEntryName: string;
  extraIndexColumns: string[];
  extraIndexColumnModes: Record<string, string>;
  extraIndexInjectionTemplate: string;
  sqlInjectionTemplate?: string;
  entryPlacement: PlacementConfig;
  extraIndexPlacement: PlacementConfig;
  fixedEntryPlacement: PlacementConfig;
  fixedIndexPlacement: PlacementConfig;
  injectIntoWorldbook?: boolean;
}

export interface SheetSourceData {
  note: string;
  initNode: string;
  deleteNode: string;
  updateNode: string;
  insertNode: string;
  /** Author DDL; authoritative only when it starts with `row_id INTEGER PRIMARY KEY`. */
  ddl?: string;
  /** Hidden from active projections only; DDL, header, and history keep these columns. */
  hiddenPhysicalColumns?: string[];
  tableAliases?: string[];
  /** Physical column name → historical display names. */
  columnAliases?: Record<string, string[]>;
}

export interface TableSheet {
  uid: string;
  name: string;
  sourceData: SheetSourceData;
  content: TableRow[];
  updateConfig: SheetUpdateConfig;
  exportConfig: SheetExportConfig;
  orderNo: number;
  /** Runtime-only seed rows from the template guide; stripped before persistence. */
  seedRows?: TableRow[];
}

export interface GlobalInjectionConfig {
  readableEntryPlacement: PlacementConfig;
  wrapperPlacement: PlacementConfig;
}

export interface TableMate {
  /** Current templates write `'chatSheets'`; legacy templates may carry `'acu'`. */
  type: string;
  version: number;
  updateConfigUiSentinel: number;
  globalInjectionConfig: GlobalInjectionConfig;
}

export interface TableDatabase {
  mate: TableMate;
  [entryKey: string]: TableSheet | TableMate | unknown;
}

export type TableDataObject = TableDatabase;

/** Pre-isolation flat message containers (`TavernDB_ACU_Data` / `TavernDB_ACU_SummaryData`). */
export interface LegacyTableContainer {
  mate?: { type: string; version: number };
  [sheetKey: string]: TableSheet | { type: string; version: number } | undefined;
}

export interface SheetIdentity {
  sheetKey: string;
  uid: string;
  /** Display name exactly as persisted. */
  name: string;
  /** Comparison-only normalization (NFKC + trimmed + collapsed + lowercase). */
  canonicalName: string;
  /** Deterministic SQLite physical table name derived from the display name. */
  physicalTableName: string;
}

export function isTableSheet(value: unknown): value is TableSheet {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.uid === 'string'
    && typeof candidate.name === 'string'
    && Array.isArray(candidate.content)
    && !!candidate.sourceData && typeof candidate.sourceData === 'object'
    && !!candidate.updateConfig && typeof candidate.updateConfig === 'object'
    && !!candidate.exportConfig && typeof candidate.exportConfig === 'object'
    && typeof candidate.orderNo === 'number';
}

export function isTableMate(value: unknown): value is TableMate {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.type === 'string'
    && typeof candidate.version === 'number'
    && !!candidate.globalInjectionConfig && typeof candidate.globalInjectionConfig === 'object';
}

export interface TableSheetEntry {
  sheetKey: string;
  sheet: TableSheet;
}

/** Returns `sheet_*` entries ordered by `orderNo`, then `sheetKey`. */
export function getTableSheets(database: TableDatabase | Record<string, unknown> | null | undefined): TableSheetEntry[] {
  if (!database || typeof database !== 'object' || Array.isArray(database)) return [];
  const record = database as Record<string, unknown>;
  const entries: TableSheetEntry[] = [];
  for (const sheetKey of Object.keys(record)) {
    if (!sheetKey.startsWith('sheet_')) continue;
    const sheet = record[sheetKey];
    if (isTableSheet(sheet)) entries.push({ sheetKey, sheet });
  }
  return entries.sort((left, right) => {
    const leftOrder = Number.isFinite(left.sheet.orderNo) ? left.sheet.orderNo : Number.POSITIVE_INFINITY;
    const rightOrder = Number.isFinite(right.sheet.orderNo) ? right.sheet.orderNo : Number.POSITIVE_INFINITY;
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;
    return left.sheetKey.localeCompare(right.sheetKey);
  });
}

export function getSheetKeys(database: TableDatabase | Record<string, unknown> | null | undefined): string[] {
  return getTableSheets(database).map(entry => entry.sheetKey);
}

// ─── V1 legacy tag storage model (`_acu_storage_mode`) ────────────────────

export type TableTagStorageMode = 'checkpoint' | 'delta' | 'legacy';

export interface TableRowDelta {
  row_id: string;
  op: 'upsert' | 'delete';
  cells?: TableRow;
}

export interface TableIncrementalUpdate {
  sheetUid: string;
  rowDeltas: TableRowDelta[];
  metaChanged?: Partial<Pick<TableSheet, 'name' | 'orderNo' | 'updateConfig' | 'exportConfig' | 'sourceData'>>;
  /** Forces the sheet back to a checkpoint because row identity/structure is no longer stable. */
  structureChanged?: boolean;
}

// ─── V2 mutation model ────────────────────────────────────────────────────

export type TableMutationSource =
  | 'auto_fill'
  | 'manual_fill'
  | 'group_fill'
  | 'manual_crud'
  | 'raw_sql_mutation'
  | 'raw_sql_batch'
  | 'import'
  | 'merge_summary'
  | 'template_assistant'
  | 'system'
  | 'system_cleanup'
  | 'system_reload'
  | 'vector_mirror';

export type TableSqlBindValue = string | number | null;

export interface TableSqlBatchOperation {
  kind: 'sql_batch';
  statements: string[];
  /** Parameter lists aligned with `statements`; missing entries mean no params. */
  params?: TableSqlBindValue[][];
}

export interface TableSqlSheetBatchOperation {
  kind: 'sql_sheet_batch';
  sheetKey: string;
  statements: string[];
  params?: TableSqlBindValue[][];
  tableName?: string;
  reason?: 'manual_crud' | 'import' | 'system';
}

export interface TableEditDslOperation {
  kind: 'table_edit_dsl';
  text: string;
  updateMode?: string;
}

export interface TableRowUpsertPatch {
  kind: 'row_upsert';
  sheetKey: string;
  rowId: string;
  cells: TableRow;
}

export interface TableRowDeletePatch {
  kind: 'row_delete';
  sheetKey: string;
  rowId: string;
}

export type RowPatch = TableRowUpsertPatch | TableRowDeletePatch;

export interface TableMetaPatch {
  kind: 'meta_update';
  sheetKey: string;
  /** Non-structural metadata only; `content`, `uid`, and `sourceData.ddl` are not mutable here. */
  meta: Partial<Pick<TableSheet, 'name' | 'orderNo' | 'updateConfig' | 'exportConfig'>>
    & { sourceData?: Partial<Omit<SheetSourceData, 'ddl'>> };
}

export type TableSchemaColumnChange =
  | { kind: 'rename_display'; physicalName: string; fromHeader: string; toHeader: string }
  | { kind: 'add'; physicalName: string; header: string; index: number }
  | { kind: 'drop'; physicalName: string; header: string; index: number };

export interface TableSchemaColumnDescriptor {
  index: number;
  physicalName: string;
  displayHeader: string;
  normalizedDefinition: string;
  defaultExpression?: string | null;
}

export interface TableSheetSchemaDescriptor {
  descriptorVersion: 1 | 2;
  uid: string;
  tableName: string;
  headers: (string | null)[];
  ddl: string;
  normalizedSql: string;
  columns: TableSchemaColumnDescriptor[];
  tableConstraints: string[];
  tableSuffix: string;
}

export type TableSchemaDefaultLiteral =
  | { kind: 'null'; sql: 'NULL'; value: null }
  | { kind: 'integer'; sql: string; value: number }
  | { kind: 'real'; sql: string; value: number }
  | { kind: 'string'; sql: string; value: string }
  | { kind: 'blob'; sql: string; value: string }
  | { kind: 'boolean'; sql: 'TRUE' | 'FALSE'; value: boolean };

export type TableSchemaFillStrategy =
  | { kind: 'literal'; literal: TableSchemaDefaultLiteral }
  | { kind: 'ddl_literal_default'; literal: TableSchemaDefaultLiteral };

export interface TableSchemaPhysicalColumnMapping {
  fromPhysicalName: string;
  toPhysicalName: string;
}

export type TableSchemaConversionPolicy =
  | { kind: 'identity' }
  | { kind: 'stringify' }
  | { kind: 'integer_strict' }
  | { kind: 'real_strict' };

export interface TableSchemaColumnConversion {
  fromPhysicalName: string;
  toPhysicalName: string;
  policy: TableSchemaConversionPolicy;
}

export interface TableSchemaDryRunSummary {
  convertedRowCount: number;
  failedRowCount: number;
  lossyRowCount: number;
}

export interface TableSchemaMigrationPolicy {
  destructiveChangeConfirmed: boolean;
  lossyConversionConfirmed?: boolean;
}

export interface TableSheetSchemaMigrateOperation {
  kind: 'sheet_schema_migrate';
  contractVersion: 1 | 2;
  sheetKey: string;
  beforeSchemaDigest: string;
  targetSchemaDigest: string;
  beforeSchema: TableSheetSchemaDescriptor;
  targetSchema: TableSheetSchemaDescriptor;
  /** V1 contract field. */
  columnChanges?: TableSchemaColumnChange[];
  /** V2 contract fields. */
  physicalColumnMappings?: TableSchemaPhysicalColumnMapping[];
  fills?: Record<string, TableSchemaFillStrategy>;
  conversions?: TableSchemaColumnConversion[];
  dryRun?: TableSchemaDryRunSummary;
  migrationPolicy: TableSchemaMigrationPolicy;
}

export interface TableSheetReplaceOperation {
  kind: 'sheet_replace';
  sheetKey: string;
  sheet: TableSheet;
  reason: 'manual_crud' | 'import' | 'system';
}

export interface TableDataReplaceOperation {
  kind: 'data_replace';
  data: TableDatabase;
  reason: 'checkpoint_fallback' | 'manual_crud' | 'import' | 'system';
}

export type TableMutationOperation =
  | TableSqlBatchOperation
  | TableSqlSheetBatchOperation
  | TableEditDslOperation
  | TableRowUpsertPatch
  | TableRowDeletePatch
  | TableMetaPatch
  | TableSheetSchemaMigrateOperation
  | TableSheetReplaceOperation
  | TableDataReplaceOperation;

/** Legacy derived patch log; new writes emit `operations` only. */
export type TablePatch =
  | TableRowUpsertPatch
  | TableRowDeletePatch
  | TableSheetReplaceOperation
  | TableMetaPatch;

export type TableWriteConflictUnit =
  | { kind: 'sheet'; sheetKey: string }
  | { kind: 'row'; sheetKey: string; rowId: string }
  | { kind: 'cell'; sheetKey: string; rowId: string; columnKey: string }
  | { kind: 'schema'; sheetKey: string }
  | { kind: 'all' };

export type TableWriteSet = TableWriteConflictUnit[];

// ─── V2 storage frame ─────────────────────────────────────────────────────

export interface TableMutationEvent {
  filledSheetKeys: string[];
  changedSheetKeys: string[];
  groupKeys?: string[];
  requestId?: string;
  batchId?: string;
  error?: string;
}

export interface TableCheckpointScheduleSummary {
  lastFilledAiFloor?: number;
  lastChangedAiFloor?: number;
}

export type ManualRefillProgressStatus =
  | 'in_progress'
  | 'complete'
  | 'planned'
  | 'collecting'
  | 'committing'
  | 'committed'
  | 'stopped'
  | 'failed'
  | 'sync_pending';

export interface ManualRefillProgressV2 {
  kind: 'manual_refill';
  version?: 2;
  status: ManualRefillProgressStatus;
  selectedSheetKeys: string[];
  contextMessageIndices: number[];
  originalStartMessageIndex: number;
  targetMessageIndex: number;
  batchSize: number;
  completedUntilMessageIndex: number;
  completedSheetMessageIndexByKey?: Record<string, number>;
  runId?: string;
  mode?: 'refill' | 'catch_up';
  targetAiFloor?: number;
  planSignature?: string;
  waveIndex?: number;
  bucketIndex?: number;
  totalWaves?: number;
  totalBuckets?: number;
  lastError?: string;
  updatedAt: number;
}

export type TableCheckpointReason =
  | 'init'
  | 'periodic'
  | 'manual'
  | 'schema_change'
  | 'compaction'
  | 'import'
  | 'migration'
  | 'integrity_repair';

export interface TableCompactionProvenance {
  version: 1;
  triggeredAtAiCount: number;
  retainCount: number;
  bufferLayers: number;
}

/** Declarative audit evidence written by the one-shot legacy-V1 migration. */
export interface TableMigrationProvenance {
  version: 1;
  legacyDataFingerprint: string;
  legacySourceMessageIndices: number[];
  legacySourceAiFloors: number[];
  legacyLastChangedAiFloorBySheet: Record<string, number>;
  targetMessageIndex: number;
  targetAiFloor: number;
  isolationKey: string;
  migratedAt: number;
}

/** Upgradeable temporary full root written when a manual refill has no real root. */
export interface ManualRefillTemplateRootProvenance {
  version: 1;
  kind: 'manual_refill_template_root';
  runId: string;
  isolationKey: string;
  targetSheetKeys: string[];
  rangeStartMessageIndex: number;
  rangeEndMessageIndex: number;
  templateFingerprint: string;
  createdAt: number;
}

export interface TableCheckpointV2 {
  kind: 'full';
  createdAt: number;
  reason: TableCheckpointReason;
  data: TableDatabase;
  compactionProvenance?: TableCompactionProvenance;
  scheduleSummary?: Record<string, TableCheckpointScheduleSummary>;
  event?: TableMutationEvent;
  manualRefillProgress?: ManualRefillProgressV2;
  migrationProvenance?: TableMigrationProvenance;
  fallbackProvenance?: ManualRefillTemplateRootProvenance;
  /** Declared coverage floor carried by checkpoint-import restore. */
  restoreUpToAiFloor?: number;
}

export interface TableSheetIntroductionTimelineV2 {
  kind: 'sheet_introduction';
  activateAtMessageIndex: number;
  afterSeq: number;
}

export interface TableSheetRebaseTimelineV2 {
  kind: 'sheet_rebase';
  activateAtMessageIndex: number;
  afterSeq: number;
}

export interface TableSheetRevealTimelineV2 {
  kind: 'sheet_reveal';
  activateAtMessageIndex: number;
  afterSeq: number;
}

export interface TableSheetHideTimelineV2 {
  kind: 'sheet_hide';
  activateAtMessageIndex: number;
  afterSeq: number;
}

export type TableSheetTimelineV2 =
  | TableSheetIntroductionTimelineV2
  | TableSheetRebaseTimelineV2
  | TableSheetRevealTimelineV2
  | TableSheetHideTimelineV2;

export interface TableSheetCheckpointV2 {
  kind: 'sheet_full';
  createdAt: number;
  reason: TableCheckpointReason;
  sheetKey: string;
  data: TableSheet;
  scheduleSummary?: TableCheckpointScheduleSummary;
  event?: TableMutationEvent;
  manualRefillProgress?: ManualRefillProgressV2;
  baseRevision?: string | null;
  hideSourcePresetName?: string;
  timeline?: TableSheetTimelineV2;
}

export interface TableMutationLogEntryV2 extends TableMutationEvent {
  seq: number;
  entryId: string;
  createdAt: number;
  source: TableMutationSource;
  targetMessageIndex: number;
  aiFloor: number;
  restoreUpToAiFloor?: number;
  operations: TableMutationOperation[];
  /** Legacy derived patch log; new writes emit `operations` only. */
  patches?: TablePatch[];
  baseRevision?: string | null;
  parentRevision?: string | null;
  /** Revision token: `<seq|checkpoint>:<entryId>`. */
  commitRevision?: string;
  writeSet?: TableWriteSet;
}

export interface SummaryVectorPackRef {
  packHash: string;
  path: string;
  chunkCount: number;
  byteLength: number;
}

export interface SummaryVectorChunkRef {
  packHash: string;
  chunkIndex: number;
}

export interface SummaryVectorEmbeddingIdentity {
  endpointFingerprint: string;
  model: string;
  dimension: number;
  sourceTextVersion: number;
}

export interface SummaryVectorManifestRef {
  manifestHash: string;
  path: string;
  byteLength: number;
}

export type SummaryVectorMirrorCheckpointReason = 'initial' | 'fold' | 'rebuild_user' | 'rebuild_repair';

export interface SummaryVectorIndexMirrorCheckpoint {
  kind: 'vector_full';
  createdAt: number;
  reason: SummaryVectorMirrorCheckpointReason;
  sourceTableKey: string;
  tableCheckpointFingerprint: string;
  embedding: SummaryVectorEmbeddingIdentity;
  rowCount: number;
  vectorRevision: string;
  manifestRef: SummaryVectorManifestRef;
  packRefs: SummaryVectorPackRef[];
}

export type SummaryVectorIndexMirrorOperation =
  | { kind: 'row_add'; rowId: string; chunks: SummaryVectorChunkRef[]; vectorSourceHash: string }
  | { kind: 'row_remove'; rowId: string };

export interface SummaryVectorIndexMirrorLogEntry {
  seq: number;
  entryId: string;
  createdAt: number;
  sourceTableEntry: {
    entryId: string;
    commitRevision: string | null;
    messageIndex: number;
  };
  embedding: SummaryVectorEmbeddingIdentity;
  packRefs: SummaryVectorPackRef[];
  operations: SummaryVectorIndexMirrorOperation[];
  skippedRowCount?: number;
}

export interface SummaryVectorIndexFrame {
  version: 3;
  sourceTableKey: string;
  /** Only present on the frame holding the table full checkpoint. */
  checkpoint?: SummaryVectorIndexMirrorCheckpoint;
  logEntries: SummaryVectorIndexMirrorLogEntry[];
}

export interface TableStorageFrameV2 {
  version: 2;
  headRevision?: string | null;
  checkpoint?: TableCheckpointV2;
  perSheetCheckpoints?: Record<string, TableSheetCheckpointV2>;
  manualRefillProgress?: ManualRefillProgressV2;
  logEntries: TableMutationLogEntryV2[];
  summaryVectorIndexFrame?: SummaryVectorIndexFrame;
}

export type TableFrameV2 = TableStorageFrameV2;

// ─── History / diff / update / tool / checkpoint transfer ─────────────────

export interface TableHistoryFrameV1Snapshot {
  version: 1;
  kind: 'snapshot';
  messageIndex: number;
  aiFloor: number;
  data: TableDatabase;
  modifiedKeys?: string[];
  updateGroupKeys?: string[];
}

export interface TableHistoryFrameV2Delta {
  version: 2;
  kind: 'delta_frame';
  messageIndex: number;
  aiFloor: number;
  frame: TableStorageFrameV2;
}

export type TableHistoryFrame = TableHistoryFrameV1Snapshot | TableHistoryFrameV2Delta;

export interface TableSheetDiff {
  sheetKey: string;
  status: 'added' | 'removed' | 'changed';
  patches: RowPatch[];
  metaChanged?: Partial<Pick<TableSheet, 'name' | 'orderNo' | 'updateConfig' | 'exportConfig' | 'sourceData'>>;
  structureChanged?: boolean;
}

export interface TableDiff {
  /** Changed sheets only; unchanged sheets are omitted. */
  sheets: TableSheetDiff[];
  changedSheetKeys: string[];
  addedSheetKeys: string[];
  removedSheetKeys: string[];
  hasChanges: boolean;
}

export type TableUpdateMode =
  | 'standard'
  | 'summary'
  | 'full'
  | 'auto_standard'
  | 'auto_summary'
  | 'auto_summary_silent'
  | 'auto_unified'
  | 'auto_independent'
  | 'manual_standard'
  | 'manual_summary'
  | 'manual_unified'
  | 'manual_independent';

export interface TableUpdateRequest {
  source: TableMutationSource;
  operations: TableMutationOperation[];
  targetMessageIndex?: number;
  aiFloor?: number;
  updateMode?: TableUpdateMode;
  writeSet?: TableWriteSet;
  requestId?: string;
  batchId?: string;
  filledSheetKeys?: string[];
  changedSheetKeys?: string[];
  groupKeys?: string[];
  restoreUpToAiFloor?: number;
  forceCheckpoint?: boolean;
  stageOnly?: boolean;
}

export type TableUpdateErrorCategory = 'model' | 'precondition' | 'infrastructure';

export interface TableUpdateSuccess {
  ok: true;
  changedSheetKeys: string[];
  filledSheetKeys: string[];
  targetMessageIndex: number;
  aiFloor: number;
  revision?: string;
  checkpointWritten?: boolean;
  warnings?: string[];
}

export interface TableUpdateFailure {
  ok: false;
  error: string;
  errorCategory: TableUpdateErrorCategory;
  targetMessageIndex?: number;
  changedSheetKeys?: string[];
}

export type TableUpdateResult = TableUpdateSuccess | TableUpdateFailure;

export type SqlValue = string | number | Uint8Array | null;

export interface SqlQueryResult {
  columns: string[];
  values: SqlValue[][];
  rowCount: number;
}

export interface SqlMutationResult {
  changes: number;
  errors: string[];
}

export const TABLE_FILL_SQL_TOOL_NAME = 'table_sql';
export const TABLE_FILL_DONE_TOOL_NAME = 'table_fill_done';

export interface FillToolCall {
  id?: string;
  name: string;
  arguments?: string | Record<string, unknown>;
}

export type FillToolResult =
  | { ok: true; text: string; viaTool: boolean }
  | { ok: false; error: string };

export interface CheckpointTemplateSnapshot {
  data: TableDatabase;
  presetName: string;
}

export interface CheckpointGuideSnapshot {
  data: Record<string, unknown>;
}

export interface CheckpointIntegrity {
  algorithm: 'fnv1a';
  payloadHash: string;
}

/** Portable single-file checkpoint (`acu-table-checkpoint` v1). */
export interface CheckpointRecord {
  format: 'acu-table-checkpoint';
  version: 1;
  createdAt: number;
  source: { storageMode: 'native' | 'sqlite' };
  tableSnapshot: TableDatabase;
  templateSnapshot: CheckpointTemplateSnapshot;
  guideSnapshot: CheckpointGuideSnapshot;
  integrity: CheckpointIntegrity;
}
