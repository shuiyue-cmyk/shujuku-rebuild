import type { IsolationTagData_ACU } from '../../data/models/chat-message-data';
import type { SummaryVectorIndexCanonicalScope_ACU } from '../../shared/summary-vector-index-scope';
import type {
    SummaryVectorChunkRef_ACU,
    SummaryVectorIndexMirrorCheckpointV2_ACU,
    SummaryVectorPackRef_ACU,
} from '../table/storage-frame-v2-types';

export type SummaryVectorIndexBackend_ACU = 'embedded' | 'st-files';

export type SummaryVectorIndexManifestStatus_ACU =
    | 'building'
    | 'uploading'
    | 'ready'
    | 'missing'
    | 'corrupt'
    | 'incompatible'
    | 'upload_failed'
    | 'rebuild_required'
    | 'delete_pending'
    | 'delete_failed'
    | 'superseded';

export type SummaryVectorIndexExternalFileRole_ACU =
    | 'manifest'
    | 'row_index'
    | 'tombstone'
    | 'base_shard'
    | 'delta_shard'
    | 'vector_chunk'
    | 'vector_pack'
    | 'registry';

export interface ChatSummaryVectorIndexChunk_ACU {
    chunkId: string;
    rowKey: string;
    rowOrder: number;
    text: string;
    vector: Float32Array | number[];
    sequence: number;
    sourceFingerprint?: string;
    textHash?: string;
    shardId?: string;
    shardRole?: 'base' | 'delta';
    chunkKeys?: string[];
}

export interface SummaryVectorIndexChunkRef_ACU {
    chunkKey: string;
    chunkId: string;
    rowKey: string;
    path: string;
    checksum: string;
    byteSize: number;
    embeddingModel: string;
    dimension: number;
    sourceFingerprint?: string;
    textHash?: string;
    packKey?: string;
    packPath?: string;
    createdAt: string;
    updatedAt: string;
    status: SummaryVectorIndexManifestStatus_ACU;
}

export interface SummaryVectorIndexPackRef_ACU {
    packKey: string;
    packScope?: string;
    schemaVersion?: number;
    path: string;
    checksum: string;
    byteSize: number;
    chunkKeys: string[];
    chunkCount: number;
    rowCount: number;
    embeddingModel: string;
    dimension: number;
    createdAt: string;
    updatedAt: string;
    status: SummaryVectorIndexManifestStatus_ACU;
}

export interface SummaryVectorIndexContentAddressedInfo_ACU {
    version: number;
    mode: 'content_addressed_chunks' | 'content_addressed_packs';
    chunkRefs: SummaryVectorIndexChunkRef_ACU[];
    activeChunkKeys: string[];
    packRefs?: SummaryVectorIndexPackRef_ACU[];
}

export interface SummaryVectorIndexCheckpoint_ACU {
    version: number;
    checkpointId: string;
    manifestKey: string;
    sourceTableKey: string;
    snapshotMessageId: string;
    rowCount: number;
    chunkCount: number;
    activeRowKeys: string[];
    createdAt: string;
}


export const SUMMARY_VECTOR_INDEX_CONTENT_PACK_SCHEMA_ACU = 'content_addressed_vector_pack';
export const SUMMARY_VECTOR_INDEX_CONTENT_PACK_VERSION_ACU = 1;

export interface SummaryVectorIndexContentPackChunk_ACU {
    chunkKey: string;
    chunkId: string;
    rowKey: string;
    text: string;
    vector: string;
    vectorEncoding: 'f32b64';
    sourceFingerprint?: string;
    textHash?: string;
}

export interface SummaryVectorIndexContentPackBlob_ACU {
    version: number;
    schema: typeof SUMMARY_VECTOR_INDEX_CONTENT_PACK_SCHEMA_ACU;
    packKey: string;
    packScope: string;
    embeddingModel: string;
    dimension: number;
    chunks: SummaryVectorIndexContentPackChunk_ACU[];
}

export interface ChatSummaryVectorIndexRow_ACU {
    rowKey: string;
    rowId: string;
    rowOrder: number;
    timeSpan: string;
    location: string;
    summary: string;
    indexCode: string;
    vectorSourceText: string;
    vectorSourceHash?: string;
    chunkIds: string[];
    sourceFingerprint?: string;
    shardIds?: string[];
    chunkKeys?: string[];
    status?: 'active' | 'removed' | 'replaced';
    updatedAt?: string;
}

export interface ChatSummaryVectorIndexState_ACU {
    version?: number;
    backend?: SummaryVectorIndexBackend_ACU;
    status?: SummaryVectorIndexManifestStatus_ACU;
    indexId?: string;
    snapshotMessageId: string;
    sourceTableKey: string;
    sourceTableName: string;
    indexedAt: string;
    rowCount: number;
    chunkCount: number;
    skippedRowCount: number;
    rows: ChatSummaryVectorIndexRow_ACU[];
    chunks?: ChatSummaryVectorIndexChunk_ACU[];
    manifest?: ChatSummaryVectorIndexManifest_ACU;
}

export interface SummaryVectorIndexExternalFileRef_ACU {
    role: SummaryVectorIndexExternalFileRole_ACU;
    path: string;
    publicationState?: 'prepared' | 'published';
    scope?: SummaryVectorIndexCanonicalScope_ACU;
    shardId?: string;
    byteSize: number;
    checksum: string;
    chunkCount?: number;
    rowCount?: number;
    createdAt: string;
    updatedAt: string;
    status: SummaryVectorIndexManifestStatus_ACU;
}

export interface SummaryVectorIndexBatchRef_ACU {
    batchId: string;
    indexId: string;
    role?: 'base' | 'delta';
    baseChunkIds?: string[];
    createdAt: string;
    updatedAt: string;
    rowKeys: string[];
    chunkIds: string[];
    files: SummaryVectorIndexExternalFileRef_ACU[];
    rowCount: number;
    chunkCount: number;
    sourceMessageIndex?: number;
    sourceSnapshotMessageId?: string;
    status: SummaryVectorIndexManifestStatus_ACU;
}

export interface SummaryVectorIndexSnapshotInfo_ACU {
    revision: number;
    mode: 'snapshot' | 'single_file_snapshot' | 'base_rolling_delta';
    parentIndexIds: string[];
    activeRowKeys: string[];
    activeChunkIds?: string[];
    removedRowKeys: string[];
    replacedRowKeys: string[];
    batchIds: string[];
}

export interface SummaryVectorIndexStorageIdentity_ACU {
    layoutVersion: 2;
    scopeFingerprint: string;
    writeGeneration: string;
    revision: number;
}

export interface SummaryVectorIndexExpectedFileIdentity_ACU {
    chatKey: string;
    isolationKey: string;
    sourceTableKey: string;
    indexId: string;
    snapshotRevision?: number;
    storageIdentity?: SummaryVectorIndexStorageIdentity_ACU;
    embeddingModel: string;
    dimension: number;
}

export interface ChatSummaryVectorIndexManifest_ACU {
    version: number;
    backend: 'st-files';
    status: SummaryVectorIndexManifestStatus_ACU;
    indexId: string;
    chatKey: string;
    isolationKey: string;
    snapshotMessageId: string;
    sourceTableKey: string;
    sourceTableName: string;
    indexedAt: string;
    updatedAt: string;
    rowCount: number;
    chunkCount: number;
    skippedRowCount: number;
    embeddingModel: string;
    dimension: number;
    rowsFile: string;
    tombstoneFile: string;
    manifestFile: string;
    files: SummaryVectorIndexExternalFileRef_ACU[];
    baseShardCount: number;
    deltaShardCount: number;
    tombstoneRowCount: number;
    tombstoneChunkCount: number;
    externalTotalBytes: number;
    cacheTotalBytes?: number;
    lastCompactAt?: string;
    error?: string;
    snapshot?: SummaryVectorIndexSnapshotInfo_ACU;
    storageIdentity?: SummaryVectorIndexStorageIdentity_ACU;
    batchRefs?: SummaryVectorIndexBatchRef_ACU[];
    checkpoint?: SummaryVectorIndexCheckpoint_ACU;
    contentAddressed?: SummaryVectorIndexContentAddressedInfo_ACU;
}

export interface SummaryVectorIndexRowIndexEntry_ACU {
    rowKey: string;
    rowId: string;
    rowOrder: number;
    summaryKey: string;
    sourceFingerprint: string;
    indexCode: string;
    chunkIds: string[];
    shardIds: string[];
    chunkKeys?: string[];
    status: 'active' | 'removed' | 'replaced';
    updatedAt: string;
}

export interface SummaryVectorIndexRowIndex_ACU {
    version: number;
    indexId: string;
    updatedAt: string;
    rows: Record<string, SummaryVectorIndexRowIndexEntry_ACU>;
}

export interface SummaryVectorIndexTombstoneEntry_ACU {
    rowKey: string;
    chunkIds: string[];
    reason: 'row_deleted' | 'row_replaced' | 'index_deleted' | 'compact';
    removedAt: string;
}

export interface SummaryVectorIndexTombstone_ACU {
    version: number;
    indexId: string;
    updatedAt: string;
    removedRows: Record<string, SummaryVectorIndexTombstoneEntry_ACU>;
    removedChunks: Record<string, { rowKey: string; removedAt: string }>;
}

export interface SummaryVectorIndexShard_ACU {
    version: number;
    indexId: string;
    shardId: string;
    role: 'base' | 'delta';
    createdAt: string;
    updatedAt: string;
    chunks: ChatSummaryVectorIndexChunk_ACU[];
}

export interface SummaryVectorIndexRegistryFile_ACU {
    version: number;
    updatedAt: string;
    files: SummaryVectorIndexExternalFileRef_ACU[];
}

export interface SummaryVectorIndexSnapshotLayer_ACU {
    messageIndex: number;
    isolationKey: string;
    summaryVectorIndexState: ChatSummaryVectorIndexState_ACU | null;
    tagData: IsolationTagData_ACU | null;
}

export interface SummaryVectorIndexAggregatedSnapshot_ACU {
    summaryVectorIndexState: ChatSummaryVectorIndexState_ACU | null;
    layers: SummaryVectorIndexSnapshotLayer_ACU[];
    rowOwners: Map<string, { messageIndex: number; row: ChatSummaryVectorIndexRow_ACU }>;
}

export interface SummaryVectorIndexStats_ACU {
    status: SummaryVectorIndexManifestStatus_ACU | 'none';
    indexId: string;
    backend: SummaryVectorIndexBackend_ACU | 'none';
    rowCount: number;
    chunkCount: number;
    baseShardCount: number;
    deltaShardCount: number;
    tombstoneRowCount: number;
    tombstoneChunkCount: number;
    externalTotalBytes: number;
    cacheTotalBytes: number;
    tempCacheBytes?: number;
    tempCacheCount?: number;
    hotCacheBytes?: number;
    hotCacheCount?: number;
    flushTaskTotalCount?: number;
    flushTaskDirtyCount?: number;
    flushTaskQueuedCount?: number;
    flushTaskFlushingCount?: number;
    flushTaskFailedCount?: number;
    flushTaskLastError?: string;
    updatedAt: string;
    error?: string;
}

export interface SummaryVectorIndexReachableFile_ACU {
    path: string;
    role?: SummaryVectorIndexExternalFileRole_ACU;
    references?: Array<{ messageIndex: number; isolationKey: string }>;
    expectedIdentity?: SummaryVectorIndexExpectedFileIdentity_ACU;
    manifest?: ChatSummaryVectorIndexManifest_ACU;
    indexId?: string;
    messageIndex: number;
    isolationKey: string;
    sourceTableKey: string;
    manifestKey: string;
    checksum?: string;
    chunkKey?: string;
    chunkId?: string;
    rowKey?: string;
}

export interface SummaryVectorIndexReachabilityReport_ACU {
    chatKey: string;
    isolationKey?: string;
    sourceTableKey?: string;
    reachablePaths: string[];
    reachableFiles: SummaryVectorIndexReachableFile_ACU[];
    manifestCount: number;
}

export interface SummaryVectorIndexHealthIssue_ACU {
    severity: 'warning' | 'error';
    code: 'missing_file' | 'checksum_mismatch' | 'identity_mismatch' | 'path_identity_collision' | 'legacy_manifest' | 'unreachable_registered_file' | 'read_error' | 'pack_chunk_missing' | 'pack_chunk_duplicated' | 'pack_chunk_unexpected';
    path: string;
    role?: SummaryVectorIndexExternalFileRole_ACU;
    rowKey?: string;
    chunkId?: string;
    chunkKey?: string;
    messageIndex?: number;
    isolationKey?: string;
    expected?: string;
    actual?: string;
    message: string;
}

export interface SummaryVectorIndexHealthReport_ACU {
    status: 'healthy' | 'degraded' | 'missing' | 'empty';
    checkedAt: string;
    manifestCount: number;
    reachableFileCount: number;
    registeredFileCount: number;
    missingFileCount: number;
    checksumMismatchCount: number;
    identityMismatchCount: number;
    pathIdentityCollisionCount: number;
    legacyManifestCount: number;
    unreachableRegisteredFileCount: number;
    flushTaskTotalCount?: number;
    flushTaskDirtyCount?: number;
    flushTaskQueuedCount?: number;
    flushTaskFlushingCount?: number;
    flushTaskFailedCount?: number;
    flushTaskLastError?: string;
    repairableRowKeys: string[];
    issues: SummaryVectorIndexHealthIssue_ACU[];
}

export interface SummaryVectorIndexSafeGcScopeHint_ACU {
    chatKey?: string;
    isolationKey: string;
    sourceTableKey: string;
}

export interface SummaryVectorIndexSafeGcOptions_ACU {
    scopeHints?: SummaryVectorIndexSafeGcScopeHint_ACU[];
}

export interface SummaryVectorIndexSafeGcResult_ACU {
    scannedRegisteredFileCount: number;
    reachableFileCount: number;
    deletedPaths: string[];
    retainedPaths: string[];
    blockedByReachability: string[];
    failedDeletes: Array<{ path: string; error: string }>;
}

export const SUMMARY_VECTOR_INDEX_MANIFEST_VERSION_ACU = 1;
export const SUMMARY_VECTOR_INDEX_REGISTRY_PATH_ACU = 'TavernDB_ACU_vector_registry';


export type {
    SummaryVectorChunkRef_ACU,
    SummaryVectorEmbeddingIdentity_ACU,
    SummaryVectorIndexMirrorCheckpointV2_ACU,
    SummaryVectorIndexMirrorFrameV2_ACU,
    SummaryVectorIndexMirrorLogEntryV2_ACU,
    SummaryVectorIndexMirrorOperationV2_ACU,
    SummaryVectorManifestRef_ACU,
    SummaryVectorMirrorCheckpointReason_ACU,
    SummaryVectorPackRef_ACU,
} from '../table/storage-frame-v2-types';

export interface SummaryVectorMirrorManifestRow_ACU {
    rowId: string;
    chunks: SummaryVectorChunkRef_ACU[];
    vectorSourceHash?: string;
}

export interface SummaryVectorMirrorManifestRows_ACU {
    schema: 'summary_vector_mirror_manifest';
    version: 1;
    sourceTableKey: string;
    rows: SummaryVectorMirrorManifestRow_ACU[];
}

export type SummaryVectorMirrorHeadStatus_ACU =
    | 'ok'
    | 'no_mirror'
    | 'unsupported_replay_base'
    | 'source_table_changed'
    | 'checkpoint_mismatch'
    | 'embedding_identity_changed'
    | 'manifest_unavailable';

export type SummaryVectorMirrorDiagnosticCode_ACU =
    | 'orphan_delta'
    | 'chain_conflict'
    | 'invalid_delta'
    | 'delta_embedding_mismatch'
    | 'duplicate_delta_seq'
    | 'misplaced_checkpoint'
    | 'manifest_duplicate_row_id'
    | 'manifest_load_failed';

export interface SummaryVectorMirrorDiagnostic_ACU {
    code: SummaryVectorMirrorDiagnosticCode_ACU;
    messageIndex?: number;
    entryId?: string;
    rowId?: string;
    detail: string;
}

export interface SummaryVectorMirrorHeadResult_ACU {
    status: SummaryVectorMirrorHeadStatus_ACU;
    sourceTableKey: string;
    checkpointMessageIndex: number | null;
    checkpoint: SummaryVectorIndexMirrorCheckpointV2_ACU | null;
    head: Map<string, SummaryVectorChunkRef_ACU[]>;
    vectorRevision: string;
    packRefs: SummaryVectorPackRef_ACU[];
    rowSourceHashes?: Map<string, string>;
    appliedDeltaEntryIds: string[];
    appliedTableEntryIds: string[];
    stale: boolean;
    chainConflict: boolean;
    diagnostics: SummaryVectorMirrorDiagnostic_ACU[];
}
