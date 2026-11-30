import type { AgentWorldbookControlSnapshotEntry_ACU } from '../../shared/models/agent-worldbook-model';
import { hashUserInput_ACU } from '../../shared/utils';
import { createAgentTakeoverMetaPattern_ACU, stripAgentTakeoverMetaBlockLoose_ACU, stripAgentTakeoverMetaBlockStrict_ACU } from '../../shared/agent-worldbook-comment';
import { stripWorldbookSkillMetaBlock_ACU } from './agent-worldbook-skill-meta';

export type AgentWorldbookMissingCommentHashPolicy_ACU = 'skip' | 'restore';
export type AgentWorldbookTakeoverMetaStripMode_ACU = 'strict' | 'loose';

export interface AgentWorldbookRestorePolicy_ACU {
  missingCommentHash: AgentWorldbookMissingCommentHashPolicy_ACU;
  metaStripMode: AgentWorldbookTakeoverMetaStripMode_ACU;
}

function stripTakeoverMeta_ACU(comment: unknown, mode: AgentWorldbookTakeoverMetaStripMode_ACU): string {
  return mode === 'loose' ? stripAgentTakeoverMetaBlockLoose_ACU(comment) : stripAgentTakeoverMetaBlockStrict_ACU(comment);
}

export interface AgentWorldbookRestorePatch_ACU {
  uid: string | number;
  comment: string;
  enabled: boolean;
  keys: unknown[];
  type: unknown;
}

export type AgentWorldbookRestoreDecision_ACU =
  | { kind: 'invalid_uid' }
  | { kind: 'missing'; uid: string | number }
  | { kind: 'skip'; uid: string | number; reason: 'unsupported_meta' | 'missing_comment_hash' | 'comment_changed' }
  | { kind: 'restore'; uid: string | number; patch: AgentWorldbookRestorePatch_ACU; preImage: Record<string, any> };

function commentText_ACU(comment: unknown): string {
  return typeof comment === 'string' ? comment : '';
}

export function hasValidAgentWorldbookUid_ACU(uid: unknown): uid is string | number {
  return uid !== null && uid !== undefined && String(uid).trim() !== '';
}

export function hasAgentTakeoverMetaBlock_ACU(comment: unknown): boolean {
  return new RegExp(createAgentTakeoverMetaPattern_ACU().source).test(commentText_ACU(comment));
}

export function hasUnsupportedAgentTakeoverMetaBlock_ACU(comment: unknown): boolean {
  const text = commentText_ACU(comment);
  const pattern = createAgentTakeoverMetaPattern_ACU();
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    try {
      const meta = JSON.parse(match[1].trim()) as Record<string, unknown>;
      if (meta.version !== 1 || meta.kind !== 'agent_worldbook_takeover') return true;
    } catch {
      return true;
    }
  }
  return false;
}

export function doesAgentTakeoverCommentHashMatch_ACU(
  snapshotCommentHash: string | undefined,
  currentComment: unknown,
  mode: AgentWorldbookTakeoverMetaStripMode_ACU = 'strict',
): boolean {
  if (!snapshotCommentHash) return true;
  const strippedComment = stripTakeoverMeta_ACU(currentComment, mode);
  const comparableComment = stripWorldbookSkillMetaBlock_ACU(strippedComment);
  return hashUserInput_ACU(comparableComment) === snapshotCommentHash
    || hashUserInput_ACU(strippedComment) === snapshotCommentHash;
}

export function selectRestorableSnapshotEntries_ACU(
  entries: readonly AgentWorldbookControlSnapshotEntry_ACU[] | null | undefined,
): AgentWorldbookControlSnapshotEntry_ACU[] {
  return Array.isArray(entries) ? entries.filter(entry => entry?.takeoverStatus !== 'pending') : [];
}

export function decideAgentWorldbookEntryRestore_ACU(
  snapshotEntry: AgentWorldbookControlSnapshotEntry_ACU,
  currentEntry: any,
  policy: AgentWorldbookRestorePolicy_ACU,
): AgentWorldbookRestoreDecision_ACU {
  if (!hasValidAgentWorldbookUid_ACU(snapshotEntry?.uid)) return { kind: 'invalid_uid' };
  const uid = snapshotEntry.uid;
  if (!currentEntry) return { kind: 'missing', uid };
  const currentComment = commentText_ACU(currentEntry.comment);
  if (policy.metaStripMode === 'strict' && hasUnsupportedAgentTakeoverMetaBlock_ACU(currentComment)) return { kind: 'skip', uid, reason: 'unsupported_meta' };
  if (!snapshotEntry.commentHash && policy.missingCommentHash === 'skip') return { kind: 'skip', uid, reason: 'missing_comment_hash' };
  if (!doesAgentTakeoverCommentHashMatch_ACU(snapshotEntry.commentHash, currentComment, policy.metaStripMode)) return { kind: 'skip', uid, reason: 'comment_changed' };
  return {
    kind: 'restore',
    uid,
    patch: {
      uid,
      comment: stripTakeoverMeta_ACU(currentComment, policy.metaStripMode),
      enabled: snapshotEntry.previousEnabled !== false,
      keys: Array.isArray(snapshotEntry.previousKeys) ? snapshotEntry.previousKeys : [],
      type: snapshotEntry.previousType,
    },
    preImage: {
      uid,
      comment: currentEntry.comment,
      enabled: currentEntry.enabled,
      keys: currentEntry.keys,
      type: currentEntry.type,
    },
  };
}

export function isAgentWorldbookEntryRestored_ACU(entry: any, patch: AgentWorldbookRestorePatch_ACU): boolean {
  if (!entry || String(entry.uid) !== String(patch.uid)) return false;
  const patchKeys = Array.isArray(patch.keys) ? patch.keys.map(key => String(key)) : [];
  const currentKeys = Array.isArray(entry.keys) ? (entry.keys as unknown[]).map(key => String(key)) : [];
  const keysMatch = currentKeys.length === patchKeys.length && patchKeys.every(key => currentKeys.includes(key));
  return entry.enabled === patch.enabled
    && entry.type === patch.type
    && keysMatch
    && !hasAgentTakeoverMetaBlock_ACU(entry.comment);
}
