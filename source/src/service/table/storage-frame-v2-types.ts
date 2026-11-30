import type { Sheet_ACU, TableDataObject_ACU } from '../../shared/models/table-data';

export type TableMutationSourceV2_ACU =
  | 'auto_fill'
  | 'manual_fill'
  | 'group_fill'
  | 'manual_crud'
  | 'raw_sql_mutation'
  | 'raw_sql_batch'
  | 'import'
  | 'merge_summary'
  | 'template_assistant'
  | 'system';

export interface TableMutationEventV2_ACU {
  filledSheetKeys: string[];
  changedSheetKeys: string[];
  groupKeys?: string[];
  requestId?: string;
  batchId?: string;
  error?: string;
}

export interface TableCheckpointScheduleSummaryV2_ACU {
  lastFilledAiFloor?: number;
  lastChangedAiFloor?: number;
}

export type ManualRefillProgressStatusV2_ACU =
  | 'in_progress'
  | 'complete'
  | 'planned'
  | 'collecting'
  | 'committing'
  | 'committed'
  | 'stopped'
  | 'failed'
  | 'sync_pending';

export interface ManualRefillProgressV2_ACU {
  kind: 'manual_refill';
  version?: 2;
  status: ManualRefillProgressStatusV2_ACU;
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

export interface ManualCatchUpProvisionalBridgeV1_ACU {
  version: 1;
  kind: 'manual_catch_up_provisional_bridge';
  runId: string;
  chatKey: string;
  isolationKey: string;
  selectedSheetKeys: string[];
  rangeStartMessageIndex: number;
  originalFullCheckpointIndex: number;
  phase:
    | 'preparing'
    | 'provisional_active'
    | 'bridging'
    | 'finalized'
    | 'rollback_required';
  originalFullFrameFingerprint: string;
  provisionalRootIndex: number;
  lastCommittedTargetIndex: number;
  createdAt: number;
  updatedAt: number;
  originalFullFrame: TableStorageFrameV2_ACU;
}

export type ManualCatchUpProvisionalBridgePhase_ACU =
  ManualCatchUpProvisionalBridgeV1_ACU['phase'];

export interface TableMigrationProvenanceV1_ACU {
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

export interface ManualRefillTemplateRootProvenanceV1_ACU {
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

export interface Spv79TransitionCheckpointV1_ACU {
  version: 1;
  kind: 'spv79_duplicate_row_id_transition';
  createdAt: number;
  data: TableDataObject_ACU;
  cutoff: {
    messageIndex: number;
    seq: number;
    operationIndex: number;
  };
  scheduleSummary?: Record<string, TableCheckpointScheduleSummaryV2_ACU>;
}

export interface CompatTransitionCheckpointV1_ACU {
  version: 1;
  kind: 'compat_replay_transition';
  createdAt: number;
  data: TableDataObject_ACU;
  cutoff: {
    messageIndex: number;
    seq: number;
    operationIndex: number;
  };
  scheduleSummary?: Record<string, TableCheckpointScheduleSummaryV2_ACU>;
  tolerances: string[];
}

export interface TableCheckpointV2_ACU {
  kind: 'full';
  createdAt: number;
  reason: 'init' | 'periodic' | 'manual' | 'schema_change' | 'compaction' | 'import' | 'migration' | 'integrity_repair';
  data: TableDataObject_ACU;
  compactionProvenance?: {
    version: 1;
    triggeredAtAiCount: number;
    retainCount: number;
    bufferLayers: number;
  };
  scheduleSummary?: Record<string, TableCheckpointScheduleSummaryV2_ACU>;
  event?: TableMutationEventV2_ACU;
  manualRefillProgress?: ManualRefillProgressV2_ACU;
  migrationProvenance?: TableMigrationProvenanceV1_ACU;
  fallbackProvenance?: ManualRefillTemplateRootProvenanceV1_ACU;
  restoreUpToAiFloor?: number;
}

export interface TableSheetIntroductionTimelineV2_ACU {
  kind: 'sheet_introduction';
  activateAtMessageIndex: number;
  afterSeq: number;
}

export interface TableSheetRebaseTimelineV2_ACU {
  kind: 'sheet_rebase';
  activateAtMessageIndex: number;
  afterSeq: number;
}

export interface TableSheetRevealTimelineV2_ACU {
  kind: 'sheet_reveal';
  activateAtMessageIndex: number;
  afterSeq: number;
}

export interface TableSheetHideTimelineV2_ACU {
  kind: 'sheet_hide';
  activateAtMessageIndex: number;
  afterSeq: number;
}

export interface TableSheetCheckpointV2_ACU {
  kind: 'sheet_full';
  createdAt: number;
  reason: TableCheckpointV2_ACU['reason'];
  sheetKey: string;
  data: Sheet_ACU;
  scheduleSummary?: TableCheckpointScheduleSummaryV2_ACU;
  event?: TableMutationEventV2_ACU;
  manualRefillProgress?: ManualRefillProgressV2_ACU;
  baseRevision?: string | null;
  hideSourcePresetName?: string;
  timeline?: TableSheetIntroductionTimelineV2_ACU | TableSheetRebaseTimelineV2_ACU | TableSheetRevealTimelineV2_ACU | TableSheetHideTimelineV2_ACU;
}

export type TableMutationOperationV2_ACU =
  | TableSqlBatchOperationV2_ACU
  | TableSqlSheetBatchOperationV2_ACU
  | TableEditDslOperationV2_ACU
  | TableRowUpsertPatchV2_ACU
  | TableRowDeletePatchV2_ACU
  | TableMetaPatchV2_ACU
  | TableSheetSchemaMigrateOperation_ACU
  | TableSheetReplaceOperationV2_ACU
  | TableDataReplaceOperationV2_ACU;

export type TableSqlBindValueV2_ACU = string | number | null;

export interface TableSqlBatchOperationV2_ACU {
  kind: 'sql_batch';
  statements: string[];
  params?: TableSqlBindValueV2_ACU[][];
}

export interface TableSqlSheetBatchOperationV2_ACU {
  kind: 'sql_sheet_batch';
  sheetKey: string;
  statements: string[];
  params?: TableSqlBindValueV2_ACU[][];
  tableName?: string;
  reason?: 'manual_crud' | 'import' | 'system';
}

export interface TableEditDslOperationV2_ACU {
  kind: 'table_edit_dsl';
  text: string;
  updateMode?: string;
}

export interface TableSheetReplaceOperationV2_ACU {
  kind: 'sheet_replace';
  sheetKey: string;
  sheet: Sheet_ACU;
  reason: 'manual_crud' | 'import' | 'system';
}

export interface TableDataReplaceOperationV2_ACU {
  kind: 'data_replace';
  data: TableDataObject_ACU;
  reason: 'checkpoint_fallback' | 'manual_crud' | 'import' | 'system';
}

export type TablePatchV2_ACU =
  | TableRowUpsertPatchV2_ACU
  | TableRowDeletePatchV2_ACU
  | TableSheetReplacePatchV2_ACU
  | TableMetaPatchV2_ACU;

export interface TableRowUpsertPatchV2_ACU {
  kind: 'row_upsert';
  sheetKey: string;
  rowId: string;
  cells: (string | null)[];
}

export interface TableRowDeletePatchV2_ACU {
  kind: 'row_delete';
  sheetKey: string;
  rowId: string;
}

export interface TableSheetReplacePatchV2_ACU {
  kind: 'sheet_replace';
  sheetKey: string;
  sheet: Sheet_ACU;
  reason: 'schema_change' | 'unstable_row_id' | 'raw_sql_export' | 'import' | 'fallback';
}

export interface TableMetaPatchV2_ACU {
  kind: 'meta_update';
  sheetKey: string;
  meta: Partial<Pick<Sheet_ACU, 'name' | 'orderNo' | 'updateConfig' | 'exportConfig'>>
    & { sourceData?: Partial<Omit<Sheet_ACU['sourceData'], 'ddl'>> };
}

export type TableSchemaColumnChangeV2_ACU =
  | { kind: 'rename_display'; physicalName: string; fromHeader: string; toHeader: string }
  | { kind: 'add'; physicalName: string; header: string; index: number }
  | { kind: 'drop'; physicalName: string; header: string; index: number };

export interface TableSchemaColumnDescriptorV2_ACU {
  index: number;
  physicalName: string;
  displayHeader: string;
  normalizedDefinition: string;
}

export interface TableSheetSchemaDescriptorV2_ACU {
  descriptorVersion: 1;
  uid: string;
  tableName: string;
  headers: (string | null)[];
  ddl: string;
  normalizedSql: string;
  columns: TableSchemaColumnDescriptorV2_ACU[];
  tableConstraints: string[];
  tableSuffix: string;
}

export interface TableSchemaColumnDescriptorV2Contract_ACU {
  index: number;
  physicalName: string;
  displayHeader: string;
  normalizedDefinition: string;
  defaultExpression: string | null;
}

export interface TableSheetSchemaDescriptorV2Contract_ACU {
  descriptorVersion: 2;
  uid: string;
  tableName: string;
  headers: (string | null)[];
  ddl: string;
  normalizedSql: string;
  columns: TableSchemaColumnDescriptorV2Contract_ACU[];
  tableConstraints: string[];
  tableSuffix: string;
}

export type TableSchemaDefaultLiteralV2_ACU =
  | { kind: 'null'; sql: 'NULL'; value: null }
  | { kind: 'integer'; sql: string; value: number }
  | { kind: 'real'; sql: string; value: number }
  | { kind: 'string'; sql: string; value: string }
  | { kind: 'blob'; sql: string; value: string }
  | { kind: 'boolean'; sql: 'TRUE' | 'FALSE'; value: boolean };

export type TableSchemaFillStrategyV2_ACU =
  | { kind: 'literal'; literal: TableSchemaDefaultLiteralV2_ACU }
  | { kind: 'ddl_literal_default'; literal: TableSchemaDefaultLiteralV2_ACU };

export interface TableSchemaPhysicalColumnMappingV2_ACU {
  fromPhysicalName: string;
  toPhysicalName: string;
}

export type TableSchemaConversionPolicyV2_ACU =
  | { kind: 'identity' }
  | { kind: 'stringify' }
  | { kind: 'integer_strict' }
  | { kind: 'real_strict' };

export interface TableSchemaColumnConversionV2_ACU {
  fromPhysicalName: string;
  toPhysicalName: string;
  policy: TableSchemaConversionPolicyV2_ACU;
}

export interface TableSchemaDryRunSummaryV2_ACU {
  convertedRowCount: number;
  failedRowCount: number;
  lossyRowCount: number;
}

export interface TableSchemaMigrationPolicyV2Contract_ACU {
  destructiveChangeConfirmed: boolean;
  lossyConversionConfirmed: boolean;
}

export interface TableSchemaMigrationPolicyV2_ACU {
  destructiveChangeConfirmed: boolean;
}

export interface TableSheetSchemaMigrateOperationV1_ACU {
  kind: 'sheet_schema_migrate';
  contractVersion: 1;
  sheetKey: string;
  beforeSchemaDigest: string;
  targetSchemaDigest: string;
  beforeSchema: TableSheetSchemaDescriptorV2_ACU;
  targetSchema: TableSheetSchemaDescriptorV2_ACU;
  columnChanges: TableSchemaColumnChangeV2_ACU[];
  migrationPolicy: TableSchemaMigrationPolicyV2_ACU;
}

export interface TableSheetSchemaMigrateOperationV2Contract_ACU {
  kind: 'sheet_schema_migrate';
  contractVersion: 2;
  sheetKey: string;
  beforeSchemaDigest: string;
  targetSchemaDigest: string;
  beforeSchema: TableSheetSchemaDescriptorV2Contract_ACU;
  targetSchema: TableSheetSchemaDescriptorV2Contract_ACU;
  physicalColumnMappings: TableSchemaPhysicalColumnMappingV2_ACU[];
  fills: Record<string, TableSchemaFillStrategyV2_ACU>;
  conversions: TableSchemaColumnConversionV2_ACU[];
  dryRun: TableSchemaDryRunSummaryV2_ACU;
  migrationPolicy: TableSchemaMigrationPolicyV2Contract_ACU;
}

export type TableSheetSchemaMigrateOperationV2_ACU = TableSheetSchemaMigrateOperationV1_ACU;

export type TableSheetSchemaMigrateOperation_ACU =
  | TableSheetSchemaMigrateOperationV1_ACU
  | TableSheetSchemaMigrateOperationV2Contract_ACU;

export type TableWriteConflictUnitV2_ACU =
  | { kind: 'sheet'; sheetKey: string }
  | { kind: 'row'; sheetKey: string; rowId: string }
  | { kind: 'cell'; sheetKey: string; rowId: string; columnKey: string }
  | { kind: 'schema'; sheetKey: string }
  | { kind: 'all' };

export type TableMutationWriteSetV2_ACU = TableWriteConflictUnitV2_ACU[];

export interface TableMutationLogEntryV2_ACU extends TableMutationEventV2_ACU {
  seq: number;
  entryId: string;
  createdAt: number;
  source: TableMutationSourceV2_ACU;
  targetMessageIndex: number;
  aiFloor: number;
  restoreUpToAiFloor?: number;
  operations: TableMutationOperationV2_ACU[];
  patches?: TablePatchV2_ACU[];
  baseRevision?: string | null;
  parentRevision?: string | null;
  commitRevision?: string;
  writeSet?: TableMutationWriteSetV2_ACU;
}

export interface TableMigrationAuditBackupV1_ACU {
  version: 1;
  createdAt: number;
  sourceData: unknown;
  dataFingerprintBefore: string;
  dataFingerprintAfter: string;
  auditStatus: 'clean' | 'repairable';
  issues: unknown[];
  repairPlan: unknown[];
  idRemap: unknown[];
  supersededV2Frames?: Array<{
    messageIndex: number;
    isolationKey: string;
    storageFrame: TableStorageFrameV2_ACU | unknown;
    malformed?: boolean;
    storageVersionMarker?: unknown;
  }>;
}

export interface TableV2RecoveryBackup_ACU {
  version: 1;
  createdAt: number;
  recoveryKind: 'repaired_full_checkpoint' | 'confirmed_orphan_data_replace' | 'temporary_template_baseline_upgrade' | 'temporary_sheet_anchor_convergence' | 'relocated_checkpoint_discarded_prefix' | 'manual_catch_up_provisional_bridge' | 'redundant_full_checkpoint_convergence' | 'demoted_template_only_root' | 'restored_from_recovery_backup';
  sourceMessageIndex: number | null;
  failedMessageIndex?: number;
  failedSeq?: number;
  failure?: string;
  storageFrame: TableStorageFrameV2_ACU;
  discardedPrefixFrames?: Array<{
    messageIndex: number;
    storageFrame: TableStorageFrameV2_ACU;
  }>;
}

export interface MixedStorageDecisionBackupV1_ACU {
  version: 1;
  createdAt: number;
  action: 'keep_v2' | 'commit_merge_candidate';
  legacyData: unknown;
  legacyFingerprint: string | null;
  v2Fingerprint: string | null;
  sourceMessageIndices: number[];
  sourceAiFloors: number[];
  decisionId: string;
  decisionKind: string;
}


export interface SummaryVectorPackRef_ACU {
  packHash: string;
  path: string;
  chunkCount: number;
  byteLength: number;
}

export interface SummaryVectorChunkRef_ACU {
  packHash: string;
  chunkIndex: number;
}

export interface SummaryVectorEmbeddingIdentity_ACU {
  endpointFingerprint: string;
  model: string;
  dimension: number;
  sourceTextVersion: number;
}

export interface SummaryVectorManifestRef_ACU {
  manifestHash: string;
  path: string;
  byteLength: number;
}

export type SummaryVectorMirrorCheckpointReason_ACU = 'initial' | 'fold' | 'rebuild_user' | 'rebuild_repair';

export interface SummaryVectorIndexMirrorCheckpointV2_ACU {
  kind: 'vector_full';
  createdAt: number;
  reason: SummaryVectorMirrorCheckpointReason_ACU;
  sourceTableKey: string;
  tableCheckpointFingerprint: string;
  embedding: SummaryVectorEmbeddingIdentity_ACU;
  rowCount: number;
  vectorRevision: string;
  manifestRef: SummaryVectorManifestRef_ACU;
  packRefs: SummaryVectorPackRef_ACU[];
}

export type SummaryVectorIndexMirrorOperationV2_ACU =
  | {
    kind: 'row_add';
    rowId: string;
    chunks: SummaryVectorChunkRef_ACU[];
    vectorSourceHash: string;
  }
  | { kind: 'row_remove'; rowId: string };

export interface SummaryVectorIndexMirrorLogEntryV2_ACU {
  seq: number;
  entryId: string;
  createdAt: number;
  sourceTableEntry: {
    entryId: string;
    commitRevision: string | null;
    messageIndex: number;
  };
  embedding: SummaryVectorEmbeddingIdentity_ACU;
  packRefs: SummaryVectorPackRef_ACU[];
  operations: SummaryVectorIndexMirrorOperationV2_ACU[];
  skippedRowCount?: number;
}

export interface SummaryVectorIndexMirrorFrameV2_ACU {
  version: 3;
  sourceTableKey: string;
  checkpoint?: SummaryVectorIndexMirrorCheckpointV2_ACU;
  logEntries: SummaryVectorIndexMirrorLogEntryV2_ACU[];
}

export interface TableStorageFrameV2_ACU {
  version: 2;
  headRevision?: string | null;
  checkpoint?: TableCheckpointV2_ACU;
  perSheetCheckpoints?: Record<string, TableSheetCheckpointV2_ACU>;
  manualRefillProgress?: ManualRefillProgressV2_ACU;
  logEntries: TableMutationLogEntryV2_ACU[];
  summaryVectorIndexFrame?: SummaryVectorIndexMirrorFrameV2_ACU;
}

export type TableSheetLifecycleStatusV2_ACU =
  | 'active'
  | 'hidden'
  | 'never_seen'
  | 'indeterminate';

export interface TableSheetLifecycleEntryV2_ACU {
  status: TableSheetLifecycleStatusV2_ACU;
  lastTimelineKind?: 'sheet_introduction' | 'sheet_rebase' | 'sheet_reveal' | 'sheet_hide';
  lastTimelineMessageIndex?: number;
  lastTimelineAfterSeq?: number;
  lastTimelineCreatedAt?: number;
  hideSourcePresetName?: string;
  restoreSourceData?: Sheet_ACU;
}

export interface TableSheetLifecycleProjectionV2_ACU {
  statusBySheetKey: Record<string, TableSheetLifecycleEntryV2_ACU>;
  activeSheetKeys: string[];
  hiddenSheetKeys: string[];
  indeterminateSheetKeys: string[];
  neverSeenSheetKeys: string[];
}
