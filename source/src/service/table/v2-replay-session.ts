import type { TableReplayBaseKindV2_ACU, TableReplayCompatibilityRepairV2_ACU, TableReplayResultV2_ACU } from './storage-frame-v2-replay';

// 复用证据只活在本轮流程内。聊天数组可原地变化，读取时须同时核对修订号、模板结构和回放选项。
export interface V2ReplayEvidence_ACU {
  chatIdentity: unknown[];
  isolationKey: string;
  maxMessageIndex?: number;
  baseKind: TableReplayBaseKindV2_ACU;
  compatibilityRepairs: readonly TableReplayCompatibilityRepairV2_ACU[] | null;
  requiresCheckpointConvergence?: boolean;
  data: TableReplayResultV2_ACU['data'];
  headRevisionDigest: string;
  structureMappingDigest: string;
  replayOptionsFingerprint: string;
  createdAt: number;
}

export function buildReplayOptionsFingerprint_ACU(options: {
  allowTemporaryTemplateBaseline?: boolean;
  compatibilityMode?: 'apply' | 'disabled';
  enableAliasContext?: boolean;
}): string {
  return [
    'tpl', options.allowTemporaryTemplateBaseline ? 1 : 0,
    'compat', options.compatibilityMode ?? 'default',
    'alias', options.enableAliasContext === false ? 0 : 1,
  ].join('|');
}

export function validateV2ReplayEvidenceFresh_ACU(
  evidence: V2ReplayEvidence_ACU | null | undefined,
  chat: unknown[],
  isolationKey: string,
  options: { maxMessageIndex?: number } = {},
  currentHeadRevisionDigest?: string,
  currentStructureMappingDigest?: string,
  currentReplayOptionsFingerprint?: string,
): boolean {
  if (!evidence) return false;
  if (evidence.chatIdentity !== chat) return false;
  if (evidence.isolationKey !== isolationKey) return false;
  if (evidence.headRevisionDigest !== currentHeadRevisionDigest) return false;
  if (evidence.structureMappingDigest !== currentStructureMappingDigest) return false;
  if (evidence.replayOptionsFingerprint !== currentReplayOptionsFingerprint) return false;
  if (evidence.maxMessageIndex !== options.maxMessageIndex) return false;
  if (evidence.baseKind !== 'full_checkpoint') return false;
  if (evidence.compatibilityRepairs && evidence.compatibilityRepairs.length > 0) return false;
  if (evidence.requiresCheckpointConvergence) return false;
  return true;
}

export function computeReplayHeadRevisionDigest_ACU(
  chat: unknown[],
  isolationKey: string,
): string {
  let digest = '';
  if (!Array.isArray(chat)) return digest;
  for (const message of chat) {
    const isolated = (message as Record<string, any> | null | undefined)?.TavernDB_ACU_IsolatedData;
    const frame = isolated?.[isolationKey]?.storageFrame;
    const revision = frame?.headRevision;
    if (typeof revision === 'string' && revision) {
      digest += `${revision}\u0000`;
    }
  }
  return digest;
}
