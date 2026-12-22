/**
 * Durable storage contracts: chat-tag isolation containers, global metadata,
 * profile descriptors, and the key/value backend boundary.
 *
 * Storage key strings and persisted field names are compatibility contracts
 * with existing UnbirthDB installations and must stay verbatim.
 */

import type {
  SummaryVectorIndexFrame,
  TableCheckpointScheduleSummary,
  TableDatabase,
  TableIncrementalUpdate,
  TableSheet,
  TableStorageFrameV2,
} from './table';
import type { VectorMemoryConfig } from './settings';

export type StorageMode = 'native' | 'sqlite';

export type TagStorageMode = 'checkpoint' | 'delta' | 'legacy';

export type StoragePersistenceStatus = 'saved' | 'memory' | 'failed' | 'other';

export interface ProfileMetadata {
  /** Normalized isolation code; `''` is the default profile. */
  code: string;
  /** Storage-key slot: `encodeURIComponent(code)`, or `__default__` for the empty code. */
  slot: string;
  displayName?: string;
  isDefault?: boolean;
  active?: boolean;
  updatedAt?: number;
}

export interface GlobalMetaRecord {
  version: 1;
  activeIsolationCode: string;
  isolationCodeList: string[];
  migratedLegacySingleStore: boolean;
  summaryVectorIndexModeGlobal: boolean;
  plotEnabledGlobal: boolean;
  /** Authoritative home for the global vector-memory config. */
  vectorMemoryConfigGlobal: VectorMemoryConfig | null;
}

export interface StorageBackend {
  /** Whether this backend is the live host settings store (not a mirror/cache). */
  readonly persistent: boolean;
  getItem(key: string): string | null;
  /** `false` means the write was rejected and any optimistic value was rolled back. */
  setItem(key: string, value: string): boolean;
  removeItem(key: string): boolean;
  readonly lastPersistenceStatus?: StoragePersistenceStatus;
}

export interface CacheEntry<T> {
  key?: string;
  value: T;
  /** Epoch milliseconds of the last write. */
  updatedAt?: number;
  /** Epoch milliseconds after which the entry is stale; absent means no expiry. */
  expiresAt?: number;
  chatKey?: string;
  isolationKey?: string;
}

// ─── Isolation tag artifacts (never part of V2 replay) ────────────────────

export interface TableMigrationAuditBackupV1 {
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
    storageFrame: TableStorageFrameV2 | unknown;
    malformed?: boolean;
    storageVersionMarker?: unknown;
  }>;
}

export type TableRecoveryKind =
  | 'repaired_full_checkpoint'
  | 'confirmed_orphan_data_replace'
  | 'temporary_template_baseline_upgrade'
  | 'temporary_sheet_anchor_convergence'
  | 'relocated_checkpoint_discarded_prefix'
  | 'manual_catch_up_provisional_bridge'
  | 'redundant_full_checkpoint_convergence'
  | 'demoted_template_only_root'
  | 'restored_from_recovery_backup';

export interface TableRecoveryBackup {
  version: 1;
  createdAt: number;
  recoveryKind: TableRecoveryKind;
  sourceMessageIndex: number | null;
  failedMessageIndex?: number;
  failedSeq?: number;
  failure?: string;
  storageFrame: TableStorageFrameV2;
  discardedPrefixFrames?: Array<{
    messageIndex: number;
    storageFrame: TableStorageFrameV2;
  }>;
}

export interface MixedStorageDecisionBackupV1 {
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

export interface Spv79TransitionCheckpointV1 {
  version: 1;
  kind: 'spv79_duplicate_row_id_transition';
  createdAt: number;
  data: TableDatabase;
  cutoff: {
    messageIndex: number;
    seq: number;
    operationIndex: number;
  };
  scheduleSummary?: Record<string, TableCheckpointScheduleSummary>;
}

export interface CompatTransitionCheckpointV1 {
  version: 1;
  kind: 'compat_replay_transition';
  createdAt: number;
  data: TableDatabase;
  cutoff: {
    messageIndex: number;
    seq: number;
    operationIndex: number;
  };
  scheduleSummary?: Record<string, TableCheckpointScheduleSummary>;
  tolerances: string[];
}

export type ManualCatchUpProvisionalBridgePhase =
  | 'preparing'
  | 'provisional_active'
  | 'bridging'
  | 'finalized'
  | 'rollback_required';

/** Run-scoped recovery evidence for the one-click catch-up provisional root. */
export interface ManualCatchUpProvisionalBridgeV1 {
  version: 1;
  kind: 'manual_catch_up_provisional_bridge';
  runId: string;
  chatKey: string;
  isolationKey: string;
  selectedSheetKeys: string[];
  rangeStartMessageIndex: number;
  originalFullCheckpointIndex: number;
  phase: ManualCatchUpProvisionalBridgePhase;
  originalFullFrameFingerprint: string;
  provisionalRootIndex: number;
  lastCommittedTargetIndex: number;
  createdAt: number;
  updatedAt: number;
  originalFullFrame: TableStorageFrameV2;
}

export interface ManualRefillRecoveryEntry {
  index: number;
  fingerprint: string;
  before: Omit<IsolationTagData, 'manualRefillSessionV1'> | null;
  afterFingerprint: string;
}

export interface ManualRefillSession {
  version: 1;
  runId: string;
  chatKey: string;
  isolationKey: string;
  rangeStart: number;
  rangeEnd: number;
  sheetKeys: string[];
  batchSize: number;
  /** `v2:` + fingerprint of chat content up to `rangeEnd`. */
  chatFingerprint: string;
  extraHint?: string;
  templateFingerprint: string;
  dataFingerprint?: string;
  recovery?: ManualRefillRecoveryEntry[];
  completedThroughBySheet: Record<string, number>;
  boundarySaved?: boolean;
  complete?: boolean;
  updatedAt: number;
}

// ─── Message-tag slot (`TavernDB_ACU_IsolatedData[key]`) ──────────────────

export interface IsolationTagData {
  independentData: Record<string, TableSheet>;
  modifiedKeys: string[];
  updateGroupKeys: string[];
  manualRefillSessionV1?: ManualRefillSession;
  storageFrame?: TableStorageFrameV2;
  /** Read-side alias of `storageFrame`; writers always persist `storageFrame`. */
  frameV2?: TableStorageFrameV2;
  recoveryBackup?: TableRecoveryBackup;
  migrationAuditBackup?: TableMigrationAuditBackupV1;
  mixedStorageDecisionBackup?: MixedStorageDecisionBackupV1;
  spv79TransitionCheckpoint?: Spv79TransitionCheckpointV1;
  compatTransitionCheckpoint?: CompatTransitionCheckpointV1;
  manualCatchUpProvisionalBridge?: ManualCatchUpProvisionalBridgeV1;
  vectorMemoryState?: unknown;
  /** Legacy detection slot only; new writes live in `storageFrame.summaryVectorIndexFrame`. */
  summaryVectorIndexState?: Record<string, unknown> | null;
  summaryVectorIndexManifest?: Record<string, unknown> | null;
  /** Read-side alias for the active summary vector frame. */
  summary?: SummaryVectorIndexFrame | null;
  _acu_base_state?: string;
  incrementalData?: Record<string, TableIncrementalUpdate>;
  _acu_storage_mode?: TagStorageMode;
  _acu_storage_version?: number;
}

/** Parsed `TavernDB_ACU_IsolatedData` object keyed by raw isolation key (`''` for default slot). */
export interface IsolationContainer {
  [isolationKey: string]: IsolationTagData;
}
