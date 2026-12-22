import { describe, expect, expectTypeOf, it } from 'vitest';
import type { TableIncrementalUpdate, TableStorageFrameV2 } from '../../../src/core/types/table';
import type { VectorMemoryConfig } from '../../../src/core/types/settings';
import type {
  CacheEntry,
  CompatTransitionCheckpointV1,
  GlobalMetaRecord,
  IsolationContainer,
  IsolationTagData,
  ManualCatchUpProvisionalBridgeV1,
  ManualRefillSession,
  MixedStorageDecisionBackupV1,
  ProfileMetadata,
  Spv79TransitionCheckpointV1,
  StorageBackend,
  StorageMode,
  StoragePersistenceStatus,
  TableMigrationAuditBackupV1,
  TableRecoveryBackup,
  TagStorageMode,
} from '../../../src/core/types/storage';

const frameFixture: TableStorageFrameV2 = {
  version: 2,
  headRevision: '1:init',
  checkpoint: {
    kind: 'full',
    createdAt: 1_700_000_000_000,
    reason: 'init',
    data: {
      mate: {
        type: 'chatSheets',
        version: 1,
        updateConfigUiSentinel: -1,
        globalInjectionConfig: {
          readableEntryPlacement: { position: 'before_char', depth: 2, order: 99981 },
          wrapperPlacement: { position: 'before_char', depth: 2, order: 99980 },
        },
      },
    },
  },
  logEntries: [],
};

const incrementalFixture: TableIncrementalUpdate = {
  sheetUid: 'sheet_alpha',
  rowDeltas: [
    { row_id: '1', op: 'upsert', cells: ['1', '主角'] },
    { row_id: '2', op: 'delete' },
  ],
  metaChanged: { orderNo: 1 },
  structureChanged: false,
};

const recoveryFixture: TableRecoveryBackup = {
  version: 1,
  createdAt: 1_700_000_000_001,
  recoveryKind: 'repaired_full_checkpoint',
  sourceMessageIndex: 3,
  failure: 'repaired',
  storageFrame: frameFixture,
};

const migrationAuditFixture: TableMigrationAuditBackupV1 = {
  version: 1,
  createdAt: 1_700_000_000_002,
  sourceData: { legacy: true },
  dataFingerprintBefore: 'before',
  dataFingerprintAfter: 'after',
  auditStatus: 'repairable',
  issues: [],
  repairPlan: [],
  idRemap: [],
  supersededV2Frames: [{ messageIndex: 2, isolationKey: '', storageFrame: frameFixture }],
};

const mixedDecisionFixture: MixedStorageDecisionBackupV1 = {
  version: 1,
  createdAt: 1_700_000_000_003,
  action: 'commit_merge_candidate',
  legacyData: null,
  legacyFingerprint: null,
  v2Fingerprint: 'fp',
  sourceMessageIndices: [1, 2],
  sourceAiFloors: [1, 2],
  decisionId: 'decision-1',
  decisionKind: 'mixed_storage',
};

const spv79Fixture: Spv79TransitionCheckpointV1 = {
  version: 1,
  kind: 'spv79_duplicate_row_id_transition',
  createdAt: 1_700_000_000_004,
  data: frameFixture.checkpoint!.data,
  cutoff: { messageIndex: 2, seq: 3, operationIndex: 1 },
  scheduleSummary: { sheet_alpha: { lastFilledAiFloor: 2 } },
};

const compatFixture: CompatTransitionCheckpointV1 = {
  version: 1,
  kind: 'compat_replay_transition',
  createdAt: 1_700_000_000_005,
  data: frameFixture.checkpoint!.data,
  cutoff: { messageIndex: 2, seq: 3, operationIndex: 1 },
  tolerances: ['out_of_order_seq'],
};

const provisionalBridgeFixture: ManualCatchUpProvisionalBridgeV1 = {
  version: 1,
  kind: 'manual_catch_up_provisional_bridge',
  runId: 'run-1',
  chatKey: 'chat-a',
  isolationKey: '',
  selectedSheetKeys: ['sheet_alpha'],
  rangeStartMessageIndex: 0,
  originalFullCheckpointIndex: 5,
  phase: 'provisional_active',
  originalFullFrameFingerprint: 'fp',
  provisionalRootIndex: 1,
  lastCommittedTargetIndex: 2,
  createdAt: 1_700_000_000_006,
  updatedAt: 1_700_000_000_007,
  originalFullFrame: frameFixture,
};

const manualRefillSessionFixture: ManualRefillSession = {
  version: 1,
  runId: 'refill-1',
  chatKey: 'chat-a',
  isolationKey: '',
  rangeStart: 0,
  rangeEnd: 4,
  sheetKeys: ['sheet_alpha'],
  batchSize: 3,
  chatFingerprint: 'v2:abc',
  extraHint: 'hint',
  templateFingerprint: 'tpl',
  recovery: [{ index: 1, fingerprint: 'fp1', before: null, afterFingerprint: 'fp2' }],
  completedThroughBySheet: { sheet_alpha: 1 },
  boundarySaved: true,
  complete: false,
  updatedAt: 1_700_000_000_008,
};

const tagFixture: IsolationTagData = {
  independentData: {},
  modifiedKeys: ['sheet_alpha'],
  updateGroupKeys: [],
  manualRefillSessionV1: manualRefillSessionFixture,
  storageFrame: frameFixture,
  frameV2: frameFixture,
  recoveryBackup: recoveryFixture,
  migrationAuditBackup: migrationAuditFixture,
  mixedStorageDecisionBackup: mixedDecisionFixture,
  spv79TransitionCheckpoint: spv79Fixture,
  compatTransitionCheckpoint: compatFixture,
  manualCatchUpProvisionalBridge: provisionalBridgeFixture,
  vectorMemoryState: { legacy: true },
  summaryVectorIndexState: { rows: [] },
  summaryVectorIndexManifest: { status: 'ready' },
  summary: null,
  _acu_base_state: 'base',
  incrementalData: { sheet_alpha: incrementalFixture },
  _acu_storage_mode: 'delta',
  _acu_storage_version: 2,
};

const containerFixture: IsolationContainer = {
  '': tagFixture,
  '隔离 A': {
    independentData: {},
    modifiedKeys: [],
    updateGroupKeys: [],
    storageFrame: frameFixture,
  },
};

const globalMetaFixture: GlobalMetaRecord = {
  version: 1,
  activeIsolationCode: '隔离 A',
  isolationCodeList: ['隔离 A', '隔离 B'],
  migratedLegacySingleStore: false,
  summaryVectorIndexModeGlobal: false,
  plotEnabledGlobal: true,
  vectorMemoryConfigGlobal: null,
};

const profileFixture: ProfileMetadata = {
  code: '隔离 A',
  slot: encodeURIComponent('隔离 A'),
  displayName: '隔离 A',
  isDefault: false,
  active: true,
  updatedAt: 1_700_000_000_009,
};

describe('core/types/storage — isolation container compatibility', () => {
  it('preserves every legacy TavernDB_ACU_IsolatedData tag field', () => {
    const keys = Object.keys(tagFixture);
    expect(keys).toEqual(expect.arrayContaining([
      'independentData',
      'modifiedKeys',
      'updateGroupKeys',
      'manualRefillSessionV1',
      'storageFrame',
      'frameV2',
      'recoveryBackup',
      'migrationAuditBackup',
      'mixedStorageDecisionBackup',
      'spv79TransitionCheckpoint',
      'compatTransitionCheckpoint',
      'manualCatchUpProvisionalBridge',
      'vectorMemoryState',
      'summaryVectorIndexState',
      'summaryVectorIndexManifest',
      'summary',
      '_acu_base_state',
      'incrementalData',
      '_acu_storage_mode',
      '_acu_storage_version',
    ]));
    expect(JSON.parse(JSON.stringify(containerFixture))).toEqual(containerFixture);
    expect(containerFixture[''].storageFrame?.version).toBe(2);
    expect(containerFixture[''].incrementalData?.sheet_alpha.rowDeltas[0].op).toBe('upsert');
    expect(containerFixture['']._acu_storage_version).toBe(2);
  });

  it('keeps legacy artifact discriminators exact', () => {
    expect(recoveryFixture.recoveryKind).toBe('repaired_full_checkpoint');
    expect(migrationAuditFixture.auditStatus).toBe('repairable');
    expect(mixedDecisionFixture.action).toBe('commit_merge_candidate');
    expect(spv79Fixture.kind).toBe('spv79_duplicate_row_id_transition');
    expect(compatFixture.kind).toBe('compat_replay_transition');
    expect(provisionalBridgeFixture.kind).toBe('manual_catch_up_provisional_bridge');
    expect(provisionalBridgeFixture.phase).toBe('provisional_active');
    expect(manualRefillSessionFixture.chatFingerprint.startsWith('v2:')).toBe(true);
  });

  it('types the tag fields through the shared contracts', () => {
    expectTypeOf<StorageMode>().toEqualTypeOf<'native' | 'sqlite'>();
    expectTypeOf<TagStorageMode>().toEqualTypeOf<'checkpoint' | 'delta' | 'legacy'>();
    expectTypeOf<IsolationContainer[string]>().toEqualTypeOf<IsolationTagData>();
    expectTypeOf<IsolationTagData['_acu_storage_mode']>().toEqualTypeOf<TagStorageMode | undefined>();
    expectTypeOf<IsolationTagData['storageFrame']>().toEqualTypeOf<TableStorageFrameV2 | undefined>();
    expectTypeOf<IsolationTagData['modifiedKeys']>().toEqualTypeOf<string[]>();
    expectTypeOf<GlobalMetaRecord['version']>().toEqualTypeOf<1>();
    expectTypeOf<GlobalMetaRecord['vectorMemoryConfigGlobal']>().toEqualTypeOf<VectorMemoryConfig | null>();
    expectTypeOf<ProfileMetadata['code']>().toEqualTypeOf<string>();
    expectTypeOf<CacheEntry<number>['value']>().toEqualTypeOf<number>();
    expectTypeOf<IsolationTagData>().toHaveProperty('independentData');
    expectTypeOf<IsolationTagData>().toHaveProperty('storageFrame');
    expectTypeOf<IsolationTagData>().toHaveProperty('frameV2');
    expectTypeOf<IsolationTagData>().toHaveProperty('summary');
    expectTypeOf<IsolationTagData>().toHaveProperty('_acu_storage_version');
  });

  it('keeps global metadata and profile descriptors strongly typed', () => {
    expect(globalMetaFixture.version).toBe(1);
    expect(globalMetaFixture.isolationCodeList).toEqual(['隔离 A', '隔离 B']);
    expect(profileFixture.slot).toBe('%E9%9A%94%E7%A6%BB%20A');
    expect(JSON.parse(JSON.stringify(globalMetaFixture))).toEqual(globalMetaFixture);
  });
});

describe('core/types/storage — backend and cache contracts', () => {
  it('supports a synchronous key/value backend implementation', () => {
    const store = new Map<string, string>();
    let lastStatus: StoragePersistenceStatus = 'saved';
    const backend: StorageBackend = {
      persistent: true,
      getItem: key => store.get(key) ?? null,
      setItem: (key, value) => {
        store.set(key, value);
        lastStatus = 'saved';
        return true;
      },
      removeItem: key => store.delete(key),
      get lastPersistenceStatus() {
        return lastStatus;
      },
    };
    expect(backend.persistent).toBe(true);
    expect(backend.getItem('missing')).toBeNull();
    expect(backend.setItem('shujuku_v120_globalMeta_v1', '{"version":1}')).toBe(true);
    expect(backend.getItem('shujuku_v120_globalMeta_v1')).toBe('{"version":1}');
    expect(backend.lastPersistenceStatus).toBe('saved');
    expect(backend.removeItem('shujuku_v120_globalMeta_v1')).toBe(true);
    expect(backend.getItem('shujuku_v120_globalMeta_v1')).toBeNull();
    expectTypeOf<StorageBackend['getItem']>().toEqualTypeOf<(key: string) => string | null>();
  });

  it('models cache entries with optional expiry metadata', () => {
    const entry: CacheEntry<string[]> = {
      key: 'TavernDB_ACU_VectorHotCache::index::chunk',
      value: ['chunk-a'],
      updatedAt: 1_700_000_000_010,
      expiresAt: 1_700_000_060_010,
      chatKey: 'chat-a',
      isolationKey: '',
    };
    expect(entry.value).toEqual(['chunk-a']);
    expect(entry.expiresAt! > entry.updatedAt!).toBe(true);
  });
});
