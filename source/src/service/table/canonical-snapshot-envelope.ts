
import type { TableDataObject_ACU } from '../../shared/models/table-data';
import { getTableDataFingerprint_ACU } from './table-data-upgrade-audit';

export type CanonicalSnapshotSource_ACU =
  | 'merged_refresh'
  | 'post_save_replay'
  | 'system_reload_replay'
  | 'boundary_commit_head'
  | 'failed_commit_rollback';

export interface CanonicalSnapshotEnvelope_ACU {
  readonly data: TableDataObject_ACU;
  readonly chatIdentity: string;
  readonly isolationKey: string;
  readonly storageMode: 'native' | 'sqlite';
  readonly lifecycleEpoch: number;
  readonly headRevision?: string;
  readonly source: CanonicalSnapshotSource_ACU;
  readonly fingerprint: string;
  readonly createdAt: number;
}

export interface CreateCanonicalSnapshotEnvelopeParams_ACU {
  data: TableDataObject_ACU | Record<string, any> | null | undefined;
  chatIdentity: string;
  isolationKey: string;
  storageMode: 'native' | 'sqlite';
  lifecycleEpoch: number;
  source: CanonicalSnapshotSource_ACU;
  headRevision?: string | null;
}

export function createCanonicalSnapshotEnvelope_ACU(
  params: CreateCanonicalSnapshotEnvelopeParams_ACU,
): CanonicalSnapshotEnvelope_ACU | null {
  if (!params.data || typeof params.data !== 'object') return null;
  const data = JSON.parse(JSON.stringify(params.data)) as TableDataObject_ACU;
  return {
    data,
    chatIdentity: String(params.chatIdentity || ''),
    isolationKey: String(params.isolationKey || ''),
    storageMode: params.storageMode,
    lifecycleEpoch: params.lifecycleEpoch,
    ...(params.headRevision ? { headRevision: String(params.headRevision) } : {}),
    source: params.source,
    fingerprint: getTableDataFingerprint_ACU(data),
    createdAt: Date.now(),
  };
}

export function isCanonicalSnapshotEnvelope_ACU(
  value: unknown,
): value is CanonicalSnapshotEnvelope_ACU {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<CanonicalSnapshotEnvelope_ACU>;
  return typeof candidate.data === 'object'
    && candidate.data !== null
    && typeof candidate.chatIdentity === 'string'
    && typeof candidate.isolationKey === 'string'
    && (candidate.storageMode === 'native' || candidate.storageMode === 'sqlite')
    && typeof candidate.lifecycleEpoch === 'number'
    && (candidate.source === 'merged_refresh'
      || candidate.source === 'post_save_replay'
      || candidate.source === 'system_reload_replay'
      || candidate.source === 'failed_commit_rollback'
      || candidate.source === 'boundary_commit_head')
    && typeof candidate.fingerprint === 'string'
    && typeof candidate.createdAt === 'number';
}
