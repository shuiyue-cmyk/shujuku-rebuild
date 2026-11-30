
import type { ManualRefillSession_ACU } from '../../service/table/manual-refill-session';
import type { Sheet_ACU } from '../../shared/models/table-data';
import type { CompatTransitionCheckpointV1_ACU, MixedStorageDecisionBackupV1_ACU, Spv79TransitionCheckpointV1_ACU, TableMigrationAuditBackupV1_ACU, TableStorageFrameV2_ACU, TableV2RecoveryBackup_ACU } from '../../service/table/storage-frame-v2-types';
import type {
    ChatSummaryVectorIndexManifest_ACU,
    ChatSummaryVectorIndexState_ACU,
} from '../../service/vector/summary-vector-index-types';


export interface IsolationTagData_ACU {
    manualRefillSessionV1?: ManualRefillSession_ACU;
    independentData: Record<string, Sheet_ACU>;
    modifiedKeys: string[];
    updateGroupKeys: string[];
    storageFrame?: TableStorageFrameV2_ACU;
    recoveryBackup?: TableV2RecoveryBackup_ACU;
    migrationAuditBackup?: TableMigrationAuditBackupV1_ACU;
    mixedStorageDecisionBackup?: MixedStorageDecisionBackupV1_ACU;
    spv79TransitionCheckpoint?: Spv79TransitionCheckpointV1_ACU;
    compatTransitionCheckpoint?: CompatTransitionCheckpointV1_ACU;
    vectorMemoryState?: any;
    summaryVectorIndexState?: ChatSummaryVectorIndexState_ACU | null;
    summaryVectorIndexManifest?: ChatSummaryVectorIndexManifest_ACU | null;
    _acu_base_state?: string;
    incrementalData?: Record<string, TableIncrementalUpdate_ACU>;
    _acu_storage_mode?: TableStorageMode_ACU;
    _acu_storage_version?: number;
}


export type TableStorageMode_ACU = 'checkpoint' | 'delta' | 'legacy';

export interface TableRowDelta_ACU {
    row_id: string;
    op: 'upsert' | 'delete';
    cells?: (string | null)[];
}

export interface TableIncrementalUpdate_ACU {
    sheetUid: string;
    rowDeltas: TableRowDelta_ACU[];
    metaChanged?: Partial<Pick<Sheet_ACU, 'name' | 'orderNo' | 'updateConfig' | 'exportConfig' | 'sourceData'>>;
    structureChanged?: boolean;
}

export type {
    ChatSummaryVectorIndexChunk_ACU,
    ChatSummaryVectorIndexManifest_ACU,
    ChatSummaryVectorIndexRow_ACU,
    ChatSummaryVectorIndexState_ACU,
} from '../../service/vector/summary-vector-index-types';

export interface IsolatedDataContainer_ACU {
    [isolationKey: string]: IsolationTagData_ACU;
}


export interface LegacyTableContainer_ACU {
    mate?: { type: string; version: number };
    [sheetKey: string]: Sheet_ACU | { type: string; version: number } | undefined;
}


export interface MessageTableFields_ACU {
    TavernDB_ACU_IsolatedData?: IsolatedDataContainer_ACU | string;
    TavernDB_ACU_IndependentData?: Record<string, Sheet_ACU>;
    TavernDB_ACU_Data?: LegacyTableContainer_ACU;
    TavernDB_ACU_SummaryData?: LegacyTableContainer_ACU;
    TavernDB_ACU_Identity?: string;
    TavernDB_ACU_ModifiedKeys?: string[];
    TavernDB_ACU_UpdateGroupKeys?: string[];
    _acu_local_template_base_state_seeded?: string;
}


export interface IsolationConfig_ACU {
    enabled: boolean;
    code: string;
}
