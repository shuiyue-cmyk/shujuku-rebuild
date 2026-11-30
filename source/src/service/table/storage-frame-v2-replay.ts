import { getChatArray_ACU, saveChatToHostStrict_ACU } from '../../data/gateways/chat-gateway';
import { getCurrentIsolationKey_ACU, independentTableStates_ACU, settings_ACU } from '../runtime/state-manager';
import type { TableDataObject_ACU, Sheet_ACU, Mate_ACU } from '../../shared/models/table-data';
import { deepClone_ACU, logDebug_ACU, logError_ACU, logWarn_ACU, stripSeedRowsFromTemplate_ACU } from '../../shared/utils';
import { startRuntimePerformanceSpan_ACU } from '../../shared/runtime-performance';
import { SqliteEngine } from '../../data/sqlite/sqlite-engine';
import { SyncBridge } from '../../data/sqlite/sync-bridge';
import { normalizeSqlStructure, normalizeStatementValues } from '../../data/sqlite/sql-normalizer';
import { stripHtmlCommentMarkersOutsideSqlLiterals_ACU } from './sql-protocol-markers';
import type { TableCheckpointV2_ACU, TableMutationLogEntryV2_ACU, TableMutationOperationV2_ACU, TablePatchV2_ACU, TableSheetCheckpointV2_ACU, TableSheetLifecycleEntryV2_ACU, TableSheetLifecycleProjectionV2_ACU, TableStorageFrameV2_ACU } from './storage-frame-v2-types';
import { isV2TagData_ACU } from './storage-strategy-resolver';
import { writeMessageIdentity_ACU } from '../../data/repositories/chat-message-data-repo';
import { readIsolatedTagData_ACU } from '../../data/repositories/chat-message-data-repo';
import { ensureStableRowIdsForSeedRows_ACU, getCurrentChatTemplateScopeState_ACU, getEffectiveSeedRowsForSheet_ACU, getGlobalTemplateSnapshotForCurrentProfile_ACU, getSortedSheetKeys_ACU, sanitizeTemplateSnapshotForChat_ACU } from '../template/chat-scope';
import { formatCanonicalRowIssues_ACU, isEmptyCanonicalRowId_ACU, normalizeCanonicalTableRows_ACU, restoreLegacyRowIdentity_ACU } from '../../shared/canonical-row-normalizer';
import { allocateStableRowId_ACU, createStableRowIdReservation_ACU } from '../../shared/stable-row-id-allocator';
import { applySheetSchemaMigrationOperation_ACU } from './table-schema-migration';
import { canonicalizeDisplayName_ACU, getPhysicalTableNameFromResolvedMap_ACU, getPhysicalTableNameForSheet_ACU, resolvePhysicalTableNames_ACU } from '../../shared/sheet-identity';
import { parseDDLTableName } from '../../shared/ddl-utils';
import { isSqlActiveTemplateSheet_ACU } from '../../shared/sql-active-template';
import { decodeSqlIdentifier_ACU, rebindSqlMutationColumnReferences_ACU, rebindSqlMutationTableReferences_ACU } from '../../shared/sql-mutation-table-rebind';
import { buildSheetColumnAliasMap_ACU, buildSheetTableAliasMap_ACU, type SheetAliasMapResult_ACU, type SheetColumnAliasMapResult_ACU } from '../../shared/sql-read-resolver';
import { auditTableDataForUpgrade_ACU, getTableDataFingerprint_ACU } from './table-data-upgrade-audit';
import { repairTableDataFromAudit_ACU } from './table-data-repair';
import { cloneSpv79TransitionData_ACU, compareTransitionCutoffs_ACU, dedupeCompatTransitionRowIdentities_ACU, findLatestTransitionCheckpoint_ACU, isAfterSpv79TransitionCutoff_ACU, isEntryAfterSpv79TransitionCutoff_ACU, isFrameArtifactAfterSpv79TransitionCutoff_ACU } from './compat-transition-checkpoint';
import { collectSheetIdentityCanonicals_ACU, mergeLegacySheetIdentities_ACU, type SheetIdentityRemap_ACU } from '../../shared/sheet-identity-merge';
import { runTableWriteTransaction_ACU } from './table-write-transaction';
import { getUiSurface_ACU, showUiSurfaceToast_ACU } from '../../shared/ui-surface-registry';
import { buildReplayOptionsFingerprint_ACU, computeReplayHeadRevisionDigest_ACU, validateV2ReplayEvidenceFresh_ACU } from './v2-replay-session';
import { isAiFloor_ACU } from '../../shared/ai-floor';
import { splitSqlStatements_ACU } from '../../shared/sql-statement-splitter';

interface V2FrameRef_ACU {
  messageIndex: number;
  aiFloor: number;
  frame: TableStorageFrameV2_ACU;
}


// 在途共享只合并同时发生的只读请求。带观察回调、取消信号或调度预算的调用各自回放。
const inflightV2Replays_ACU = new Map<string, Promise<TableReplayResultV2_ACU | null>>();

const chatIdentityTokens_ACU = new WeakMap<object, number>();
let chatIdentitySeq_ACU = 0;

function chatIdentityToken_ACU(target: object): string {
    const existing = chatIdentityTokens_ACU.get(target);
    if (existing !== undefined) return String(existing);
    chatIdentitySeq_ACU += 1;
    chatIdentityTokens_ACU.set(target, chatIdentitySeq_ACU);
    return String(chatIdentitySeq_ACU);
}

function buildInflightReplayKey_ACU(
  chat: any[],
  isolationKey: string,
  options: LoadTableStateFromFramesV2Options_ACU,
): string | null {
  if (options.updateRuntimeState !== false) return null;
  if (Array.isArray(options.captureBoundaries) && options.captureBoundaries.length > 0) return null;
  if (typeof options.onEntryApplied === 'function') return null;
  if (options.replayEvidence) return null;
  if (options.signal) return null;
  if (Number(options.yieldBudgetMs) > 0) return null;
  const template = resolveHeaderOnlyTemplateSnapshot_ACU(chat, isolationKey);
  return [
    'chat-ref',
    chatIdentityToken_ACU(chat),
    // 宿主可能复用聊天数组。首尾消息对象的身份也进入键，隔开切换前后的请求。
    'head', chat.length > 0 && chat[0] && typeof chat[0] === 'object' ? chatIdentityToken_ACU(chat[0]) : 'none',
    'tail', chat.length > 0 && chat[chat.length - 1] && typeof chat[chat.length - 1] === 'object' ? chatIdentityToken_ACU(chat[chat.length - 1]) : 'none',
    'len', chat.length,
    'iso', isolationKey,
    'max', options.maxMessageIndex ?? 'latest',
    'struct', template ? getTableDataFingerprint_ACU(template) : '',
    buildReplayOptionsFingerprint_ACU(options),
  ].join('|');
}

export type TableScheduleSummaryV2_ACU = NonNullable<TableCheckpointV2_ACU['scheduleSummary']>;

export const COLD_REPLAY_YIELD_BUDGET_MS_ACU = 12;

export type TableReplayBaseKindV2_ACU =
  | 'full_checkpoint'
  | 'replacement_anchor'
  | 'temporary_template_baseline'
  | 'spv79_transition_checkpoint'
  | 'compat_transition_checkpoint'
  | 'compat_tolerant_replay';

export interface TableReplayCompatibilityRepairV2_ACU {
  kind: 'temporary_sheet_anchor';
  severity?: 'provisional' | 'structural';
  sheetKey: string;
  messageIndex: number;
  seq: number;
  operationIndex: number;
  templateFingerprint: string;
  reason: 'missing_at_operation';
}

export function hasStructuralReplayCompatibilityRepairs_ACU(
  repairs: readonly TableReplayCompatibilityRepairV2_ACU[] | null | undefined,
): boolean {
  return Boolean(repairs?.some(repair => repair.severity !== 'provisional'));
}

export interface LegacyToleranceDiagnosis_ACU {
  tolerances: string[];
  strictError: string;
  identityRemaps: SheetIdentityRemap_ACU[];
}

export interface TableReplayResultV2_ACU {
  data: TableDataObject_ACU;
  baseKind: TableReplayBaseKindV2_ACU;
  compatibilityRepairs?: TableReplayCompatibilityRepairV2_ACU[];
  requiresCheckpointConvergence?: boolean;
  metrics?: TableReplayMetricsV2_ACU;
  legacyToleranceDiagnosis?: LegacyToleranceDiagnosis_ACU;
  identityMerges?: SheetIdentityRemap_ACU[];
  capturedBoundary?: number;
}

export interface LegacyToleranceReport_ACU {
  outOfOrderSeqSorted: number;
  legacyMetaUpdateDdlApplied: number;
  unknownOperationKindsSkipped: string[];
  lenientRowUpserts: number;
  legacyDslRowIdAllocations: number;
  identityRemaps: SheetIdentityRemap_ACU[];
}

export function createLegacyToleranceReport_ACU(): LegacyToleranceReport_ACU {
  return {
    outOfOrderSeqSorted: 0,
    legacyMetaUpdateDdlApplied: 0,
    unknownOperationKindsSkipped: [],
    lenientRowUpserts: 0,
    legacyDslRowIdAllocations: 0,
    identityRemaps: [],
  };
}

export const V2_COMPAT_READONLY_MARKER_ACU = '仅可经兼容宽容回放读出';

export function buildCompatReadonlyGuidance_ACU(diagnosis?: LegacyToleranceDiagnosis_ACU | null): string {
  return (diagnosis?.identityRemaps?.length || 0) > 0
    ? '该历史含 sheetKey 身份归并，不会自动固化，当前版本无法自助修复：请到「数据管理」→「备份与恢复」→「历史恢复诊断」点「诊断」查看，并导出日志与原始 frame 备份反馈。'
    : '不含身份归并的兼容结果会在重新加载聊天时由后台自动固化为过渡根（没有手动固化按钮），请重载聊天或稍候再重试写入。';
}

export function buildCompatReadonlyWriteRejectionMessage_ACU(
  scope: string,
  replay: { legacyToleranceDiagnosis?: LegacyToleranceDiagnosis_ACU } | null | undefined,
  extra?: string,
): string {
  const strictError = replay?.legacyToleranceDiagnosis?.strictError || '未知错误';
  const suffix = extra ? `；${extra}` : '';
  return `${scope}检测到聊天历史${V2_COMPAT_READONLY_MARKER_ACU}（严格回放失败：${strictError}），不能继续写入${suffix}；${buildCompatReadonlyGuidance_ACU(replay?.legacyToleranceDiagnosis)}`;
}

export function isCompatReadonlyWriteRejection_ACU(error: unknown): boolean {
  const message = error instanceof Error ? error.message : (typeof error === 'string' ? error : '');
  return message.includes(V2_COMPAT_READONLY_MARKER_ACU);
}

export const V2_WRITE_GUARD_MARKER_ACU = '写入时基底与回放基底不一致';

export function buildAppendedOperationsWriteRejectionMessage_ACU(detail: string): string {
  return `V2 写入被拒绝：本次增量与聊天历史回放状态不一致（${V2_WRITE_GUARD_MARKER_ACU}），已阻止写出不可严格回放的历史：${detail}`;
}

export function isAppendedOperationsWriteRejection_ACU(error: unknown): boolean {
  const message = error instanceof Error ? error.message : (typeof error === 'string' ? error : '');
  return message.includes(V2_WRITE_GUARD_MARKER_ACU);
}

export function summarizeLegacyToleranceReport_ACU(report: LegacyToleranceReport_ACU): string[] {
  const codes: string[] = [];
  if (report.outOfOrderSeqSorted > 0) codes.push(`out_of_order_seq:${report.outOfOrderSeqSorted}`);
  if (report.legacyMetaUpdateDdlApplied > 0) codes.push(`legacy_meta_update_ddl:${report.legacyMetaUpdateDdlApplied}`);
  if (report.unknownOperationKindsSkipped.length > 0) {
    codes.push(`unknown_operation_kind_skipped:${report.unknownOperationKindsSkipped.length}`);
  }
  if (report.lenientRowUpserts > 0) codes.push(`lenient_row_upsert:${report.lenientRowUpserts}`);
  if (report.legacyDslRowIdAllocations > 0) codes.push(`legacy_dsl_row_id:${report.legacyDslRowIdAllocations}`);
  if (report.identityRemaps.length > 0) codes.push(`sheet_identity_remap:${report.identityRemaps.length}`);
  codes.push('legacy_duplicate_row_ids');
  return codes;
}

export interface LoadTableStateFromFramesV2Options_ACU {
  maxMessageIndex?: number;
  updateRuntimeState?: boolean;
  throwOnRecoveryRequired?: boolean;
  allowTemporaryTemplateBaseline?: boolean;
  compatibilityMode?: 'apply' | 'disabled';
  backgroundFixation?: 'schedule' | 'skip';
  performanceRunId?: string;
  performanceParentSpanId?: string;
  enableAliasContext?: boolean;
  replayEvidence?: import('./v2-replay-session').V2ReplayEvidence_ACU | null;
  signal?: AbortSignal;
  yieldBudgetMs?: number;
  captureBoundaries?: number[];
  captureSink?: Map<number, TableReplayResultV2_ACU>;
  onEntryApplied?: (context: V2ReplayEntryAppliedContext_ACU) => void | Promise<void>;
}

export interface V2ReplayEntryAppliedContext_ACU {
  messageIndex: number;
  aiFloor: number;
  entry: TableMutationLogEntryV2_ACU;
  readSheet: (sheetKey: string) => Promise<Sheet_ACU | null>;
}

export class V2ReplayAbortedError_ACU extends Error {
  readonly code = 'v2_replay_aborted';
  constructor(message = '[V2 Replay] 回放已取消。') {
    super(message);
    this.name = 'V2ReplayAbortedError_ACU';
  }
}

export interface TableReplayMetricsV2_ACU {
  frameCount: number;
  logEntryCount: number;
  operationCount: number;
  sqlOperationCount: number;
  columnRebindCount: number;
  tableAliasBuildCount: number;
  columnAliasBuildCount: number;
  aliasInvalidateCount: number;
  aliasCacheHitCount: number;
  sqliteHydrateCount: number;
  sqliteMaterializeCount: number;
  replayReuseCount: number;
  replayReuseFallbackCount: number;
  replayShareCount: number;
  yieldCount: number;
}

export function createReplayMetrics_ACU(): TableReplayMetricsV2_ACU {
  return {
    frameCount: 0,
    logEntryCount: 0,
    operationCount: 0,
    sqlOperationCount: 0,
    columnRebindCount: 0,
    tableAliasBuildCount: 0,
    columnAliasBuildCount: 0,
    aliasInvalidateCount: 0,
    aliasCacheHitCount: 0,
    sqliteHydrateCount: 0,
    sqliteMaterializeCount: 0,
    replayReuseCount: 0,
    replayReuseFallbackCount: 0,
    replayShareCount: 0,
    yieldCount: 0,
  };
}

interface ReplayAliasContext_ACU {
  stateEpoch: number;
  tableAliasRegistry: Map<string, string> | null;
  tableConflictRegistry: Set<string> | null;
  columnAliasRegistry: Map<string, import('../../shared/sql-read-resolver').SheetColumnAliasMapResult_ACU> | null;
  metrics: TableReplayMetricsV2_ACU;
  enabled: boolean;
}

function createReplayAliasContext_ACU(metrics: TableReplayMetricsV2_ACU): ReplayAliasContext_ACU {
  return {
    stateEpoch: 0,
    tableAliasRegistry: null,
    tableConflictRegistry: null,
    columnAliasRegistry: null,
    metrics,
    enabled: false,
  };
}

function invalidateReplayAliasContext_ACU(context: ReplayAliasContext_ACU): void {
  context.stateEpoch += 1;
  context.tableAliasRegistry = null;
  context.tableConflictRegistry = null;
  context.columnAliasRegistry = null;
  if (context.metrics) context.metrics.aliasInvalidateCount += 1;
}

function operationInvalidatesReplayAliasContext_ACU(
  operation: Pick<TableMutationOperationV2_ACU, 'kind'>,
): boolean {
  switch (operation.kind) {
    case 'data_replace':
    case 'sheet_schema_migrate':
    case 'sheet_replace':
    case 'meta_update':
    case 'table_edit_dsl':
      return true;
    case 'row_upsert':
    case 'row_delete':
    case 'sql_batch':
    case 'sql_sheet_batch':
      return false;
    default:
      return true;
  }
}

function patchInvalidatesReplayAliasContext_ACU(patch: Pick<TablePatchV2_ACU, 'kind'>): boolean {
  return patch.kind === 'sheet_replace' || patch.kind === 'meta_update';
}

function isReplayableV2TagData_ACU(tagData: unknown): tagData is { storageFrame: TableStorageFrameV2_ACU } {
  if (isV2TagData_ACU(tagData)) return true;
  if (!tagData || typeof tagData !== 'object' || Array.isArray(tagData)) return false;
  const frame = (tagData as { storageFrame?: unknown }).storageFrame;
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return false;
  const rawFrame = frame as Record<string, unknown>;
  return rawFrame.version === 2
    && rawFrame.logEntries !== null
    && typeof rawFrame.logEntries === 'object'
    && !Array.isArray(rawFrame.logEntries);
}

function getV2FrameRefs_ACU(chat: any[], isolationKey: string, maxMessageIndex = Infinity): V2FrameRef_ACU[] {
  const refs: V2FrameRef_ACU[] = [];
  let aiFloor = 0;

  for (let i = 0; i < chat.length && i <= maxMessageIndex; i += 1) {
    const message = chat[i];
    if (!message || message.is_user) continue;
    if (isAiFloor_ACU(message)) aiFloor += 1;

    const tagData = readIsolatedTagData_ACU(message, isolationKey) as any;
    if (isReplayableV2TagData_ACU(tagData)) {
      refs.push({ messageIndex: i, aiFloor, frame: tagData.storageFrame });
    }
  }

  return refs;
}



export function deriveSheetLifecycleFromFramesV2_ACU(
  chatArg: any[] | null | undefined,
  isolationKey: string,
  options: { maxMessageIndex?: number } = {},
): TableSheetLifecycleProjectionV2_ACU {
  const chat = Array.isArray(chatArg) ? chatArg : [];
  const frameRefs = getV2FrameRefs_ACU(chat, isolationKey, options.maxMessageIndex);
  const statusBySheetKey: Record<string, TableSheetLifecycleEntryV2_ACU> = {};
  let sawIndeterminateFrame = false;
  const lifecycleFullCheckpoint = [...frameRefs].reverse().find(ref => ref.frame.checkpoint?.kind === 'full');
  const lifecycleTransitionCandidate = findLatestTransitionCheckpoint_ACU(chat, isolationKey, options.maxMessageIndex);
  const transitionRef = lifecycleTransitionCandidate && (!lifecycleFullCheckpoint || lifecycleFullCheckpoint.messageIndex <= lifecycleTransitionCandidate.checkpoint.cutoff.messageIndex)
    ? lifecycleTransitionCandidate : null;

  if (transitionRef) {
    for (const sheetKey of Object.keys(transitionRef.checkpoint.data)) {
      if (!sheetKey.startsWith('sheet_')) continue;
      statusBySheetKey[sheetKey] = {
        status: 'active',
        lastTimelineKind: 'sheet_introduction',
        lastTimelineMessageIndex: transitionRef.messageIndex,
      };
    }
  }

  const fullCheckpointBaseIndex = findLastFullCheckpointFrameIndex_ACU(frameRefs);
  const transitionBaseIndex = transitionRef
    ? frameRefs.findIndex(ref => ref.messageIndex === transitionRef.messageIndex)
    : -1;
  const baseFrameIndex = transitionBaseIndex >= 0 ? transitionBaseIndex : fullCheckpointBaseIndex;
  if (!transitionRef && baseFrameIndex > 0) {
    collectHiddenLifecycleEntriesBeforeBase_ACU(frameRefs, baseFrameIndex, statusBySheetKey);
  }

  for (let frameIndex = Math.max(0, baseFrameIndex); frameIndex < frameRefs.length; frameIndex += 1) {
    const ref = frameRefs[frameIndex];
    const frame = ref.frame;
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
      sawIndeterminateFrame = true;
      continue;
    }
    if (transitionRef && !isFrameArtifactAfterSpv79TransitionCutoff_ACU(ref.messageIndex, transitionRef.checkpoint)) continue;

    const frameCheckpoint = frame.checkpoint as any;
    const checkpointData = frameCheckpoint?.data;
    if (checkpointData && typeof checkpointData === 'object' && !Array.isArray(checkpointData)) {
      if (frameCheckpoint.kind === 'full') {
        for (const [sheetKey, entry] of Object.entries(statusBySheetKey)) {
          if (entry.status !== 'active') continue;
          if (Object.prototype.hasOwnProperty.call(checkpointData, sheetKey)) continue;
          delete statusBySheetKey[sheetKey];
        }
      }
      for (const sheetKey of Object.keys(checkpointData)) {
        if (!sheetKey.startsWith('sheet_')) continue;
        statusBySheetKey[sheetKey] = {
          status: 'active',
          lastTimelineKind: 'sheet_introduction',
          lastTimelineMessageIndex: ref.messageIndex,
        };
      }
    }

    let validatedCheckpoints: TableSheetCheckpointV2_ACU[];
    try {
      validatedCheckpoints = getValidatedSheetCheckpoints_ACU(frame, ref.messageIndex);
    } catch (error) {
      const perSheetCheckpoints = (frame as any).perSheetCheckpoints;
      if (perSheetCheckpoints !== undefined && perSheetCheckpoints !== null
        && typeof perSheetCheckpoints === 'object' && !Array.isArray(perSheetCheckpoints)) {
        for (const sheetKey of Object.keys(perSheetCheckpoints)) {
          if (sheetKey.startsWith('sheet_')) {
            statusBySheetKey[sheetKey] = { status: 'indeterminate' };
          }
        }
      }
      sawIndeterminateFrame = true;
      continue;
    }

    for (const checkpoint of validatedCheckpoints) {
      const { sheetKey } = checkpoint;
      if (!sheetKey.startsWith('sheet_')) continue;
      if (checkpoint.timeline !== undefined) continue;
      statusBySheetKey[sheetKey] = {
        status: 'active',
        lastTimelineKind: 'sheet_introduction',
        lastTimelineMessageIndex: ref.messageIndex,
      };
    }

    const timelineCheckpoints = getValidatedTimelineCheckpointsForFrame_ACU(validatedCheckpoints);
    for (const checkpoint of timelineCheckpoints) {
      const { sheetKey } = checkpoint;
      if (!sheetKey.startsWith('sheet_')) continue;
      const timeline = checkpoint.timeline!;
      if (timeline.afterSeq === undefined || !Number.isInteger(timeline.afterSeq) || timeline.afterSeq < 0) {
        statusBySheetKey[sheetKey] = { status: 'indeterminate' };
        sawIndeterminateFrame = true;
        continue;
      }
      const kind = timeline.kind;
      const entry: TableSheetLifecycleEntryV2_ACU = {
        status: kind === 'sheet_hide' ? 'hidden' : 'active',
        lastTimelineKind: kind,
        lastTimelineMessageIndex: ref.messageIndex,
        lastTimelineAfterSeq: timeline.afterSeq,
      };
      if (kind === 'sheet_hide' && checkpoint.data && typeof checkpoint.data === 'object' && !Array.isArray(checkpoint.data)) {
        entry.restoreSourceData = deepClone_ACU(checkpoint.data);
        attachHideProvenance_ACU(entry, checkpoint);
      }
      statusBySheetKey[sheetKey] = entry;
    }
  }

  const activeSheetKeys: string[] = [];
  const hiddenSheetKeys: string[] = [];
  const indeterminateSheetKeys: string[] = [];
  const neverSeenSheetKeys: string[] = [];
  for (const [sheetKey, entry] of Object.entries(statusBySheetKey)) {
    if (entry.status === 'active') activeSheetKeys.push(sheetKey);
    else if (entry.status === 'hidden') hiddenSheetKeys.push(sheetKey);
    else if (entry.status === 'indeterminate') indeterminateSheetKeys.push(sheetKey);
    else neverSeenSheetKeys.push(sheetKey);
  }
  activeSheetKeys.sort();
  hiddenSheetKeys.sort();
  indeterminateSheetKeys.sort();
  neverSeenSheetKeys.sort();

  return { statusBySheetKey, activeSheetKeys, hiddenSheetKeys, indeterminateSheetKeys, neverSeenSheetKeys };
}


function attachHideProvenance_ACU(
  entry: TableSheetLifecycleEntryV2_ACU,
  checkpoint: TableSheetCheckpointV2_ACU,
): void {
  const createdAt = (checkpoint as any).createdAt;
  if (typeof createdAt === 'number' && Number.isFinite(createdAt)) {
    entry.lastTimelineCreatedAt = createdAt;
  }
  const sourcePresetName = (checkpoint as any).hideSourcePresetName;
  if (typeof sourcePresetName === 'string' && sourcePresetName.trim().length > 0) {
    entry.hideSourcePresetName = sourcePresetName;
  }
}

function findLastFullCheckpointFrameIndex_ACU(frameRefs: V2FrameRef_ACU[]): number {
  for (let index = frameRefs.length - 1; index >= 0; index -= 1) {
    if ((frameRefs[index].frame as any)?.checkpoint?.kind === 'full') return index;
  }
  return -1;
}

function collectHiddenLifecycleEntriesBeforeBase_ACU(
  frameRefs: V2FrameRef_ACU[],
  baseFrameIndex: number,
  statusBySheetKey: Record<string, TableSheetLifecycleEntryV2_ACU>,
): void {
  for (let index = 0; index < baseFrameIndex; index += 1) {
    const ref = frameRefs[index];
    const frame = ref.frame;
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) continue;
    let validatedCheckpoints: TableSheetCheckpointV2_ACU[];
    try {
      validatedCheckpoints = getValidatedSheetCheckpoints_ACU(frame, ref.messageIndex);
    } catch {
      continue;
    }
    for (const checkpoint of getValidatedTimelineCheckpointsForFrame_ACU(validatedCheckpoints)) {
      const { sheetKey } = checkpoint;
      if (!sheetKey.startsWith('sheet_')) continue;
      const timeline = checkpoint.timeline!;
      if (timeline.kind !== 'sheet_hide') {
        delete statusBySheetKey[sheetKey];
        continue;
      }
      if (timeline.afterSeq === undefined || !Number.isInteger(timeline.afterSeq) || timeline.afterSeq < 0) continue;
      const entry: TableSheetLifecycleEntryV2_ACU = {
        status: 'hidden',
        lastTimelineKind: 'sheet_hide',
        lastTimelineMessageIndex: ref.messageIndex,
        lastTimelineAfterSeq: timeline.afterSeq,
      };
      if (checkpoint.data && typeof checkpoint.data === 'object' && !Array.isArray(checkpoint.data)) {
        entry.restoreSourceData = deepClone_ACU(checkpoint.data);
        attachHideProvenance_ACU(entry, checkpoint);
      }
      statusBySheetKey[sheetKey] = entry;
    }
  }
}


function hasUnanchoredReplayArtifacts_ACU(frameRefs: V2FrameRef_ACU[]): boolean {
  return frameRefs.some(({ frame }) => {
    const persistedFrame = frame as unknown as Record<string, unknown>;
    const perSheetCheckpoints = persistedFrame.perSheetCheckpoints;
    const hasPerSheetCheckpointArtifact = perSheetCheckpoints !== undefined
      && (perSheetCheckpoints === null
        || typeof perSheetCheckpoints !== 'object'
        || Array.isArray(perSheetCheckpoints)
        || Object.keys(perSheetCheckpoints).length > 0);
    const headRevision = persistedFrame.headRevision;
    const hasHeadRevisionArtifact = headRevision !== undefined
      && headRevision !== null
      && (typeof headRevision !== 'string' || headRevision.length > 0);

    const rawLogEntries = persistedFrame.logEntries;
    const hasLogEntryArtifact = Array.isArray(rawLogEntries)
      ? rawLogEntries.length > 0
      : rawLogEntries !== undefined && rawLogEntries !== null;
    return hasLogEntryArtifact
      || hasPerSheetCheckpointArtifact
      || persistedFrame.manualRefillProgress !== undefined
      || hasHeadRevisionArtifact;
  });
}

export function hasUnanchoredReplayArtifactsForChatV2_ACU(
  chatArg: any[] | null | undefined,
  isolationKey: string,
  options: { maxMessageIndex?: number } = {},
): boolean {
  const chat = Array.isArray(chatArg) ? chatArg : [];
  return hasUnanchoredReplayArtifacts_ACU(getV2FrameRefs_ACU(chat, isolationKey, options.maxMessageIndex));
}

interface ReplacementAnchor_ACU {
  messageIndex: number;
  seq: number;
  operationIndex: number;
  data: TableDataObject_ACU;
}

function findLastUsableReplacementAnchor_ACU(frameRefs: V2FrameRef_ACU[]): ReplacementAnchor_ACU | null {
  let anchor: ReplacementAnchor_ACU | null = null;
  for (const { messageIndex, frame } of frameRefs) {
    let entries: TableMutationLogEntryV2_ACU[];
    try {
      entries = getReplayOrderedFrameLogEntries_ACU(frame, { warnOnRepair: false });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!Array.isArray(entry.operations)) continue;
      for (const [operationIndex, operation] of entry.operations.entries()) {
        if (operation?.kind !== 'data_replace') continue;
        const data = (operation as { data?: unknown }).data;
        if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
        const sheetKeys = Object.keys(data as Record<string, unknown>).filter(key => key.startsWith('sheet_'));
        if (sheetKeys.length === 0) continue;
        anchor = { messageIndex, seq: entry.seq, operationIndex, data: data as TableDataObject_ACU };
      }
    }
  }
  return anchor;
}

export function resolveHeaderOnlyTemplateSnapshot_ACU(chat: any[], isolationKey: string): TableDataObject_ACU | null {
  const scopeState = getCurrentChatTemplateScopeState_ACU({ chat, isolationKey });
  const globalSnapshot = scopeState ? null : getGlobalTemplateSnapshotForCurrentProfile_ACU();
  const effectiveTemplate = scopeState?.templateStr || scopeState?.templateObj
    || globalSnapshot?.templateObj || globalSnapshot?.templateStr;
  const snapshot = sanitizeTemplateSnapshotForChat_ACU(effectiveTemplate || null);
  if (!snapshot?.templateObj) return null;

  const headerOnly = stripSeedRowsFromTemplate_ACU(deepClone_ACU(snapshot.templateObj));
  if (!headerOnly || typeof headerOnly !== 'object' || Array.isArray(headerOnly)) return null;
  if (!Object.keys(headerOnly).some(key => key.startsWith('sheet_'))) return null;

  const state = headerOnly as TableDataObject_ACU;
  normalizeReplayState_ACU(state, 'temporary template baseline');
  return state;
}

function applyEventToScheduleSummary_ACU(
  summary: TableScheduleSummaryV2_ACU,
  event: Pick<TableMutationLogEntryV2_ACU, 'filledSheetKeys' | 'changedSheetKeys' | 'groupKeys'> | undefined,
  aiFloor: number,
): void {
  if (!event) return;

  const filledKeys = [...new Set([...(event.filledSheetKeys || []), ...(event.groupKeys || [])])];
  for (const sheetKey of filledKeys) {
    if (!summary[sheetKey]) summary[sheetKey] = {};
    summary[sheetKey].lastFilledAiFloor = aiFloor;
  }

  for (const sheetKey of event.changedSheetKeys || []) {
    if (!summary[sheetKey]) summary[sheetKey] = {};
    summary[sheetKey].lastChangedAiFloor = aiFloor;
  }
}

function applyScheduleEventWithRestoreDeclMax_ACU(
  summary: TableScheduleSummaryV2_ACU,
  event: Pick<TableMutationLogEntryV2_ACU, 'filledSheetKeys' | 'changedSheetKeys' | 'groupKeys'> | undefined,
  aiFloor: number,
  restoreDecl: unknown,
): void {
  if (!event) return;
  for (const sheetKey of event.changedSheetKeys || []) {
    if (!summary[sheetKey]) summary[sheetKey] = {};
    summary[sheetKey].lastChangedAiFloor = aiFloor;
  }
  const decl = Number(restoreDecl);
  const effective = Number.isInteger(decl) && decl > 0 ? Math.min(decl, aiFloor) : aiFloor;
  const filledKeys = [...new Set([...(event.filledSheetKeys || []), ...(event.groupKeys || [])])];
  for (const sheetKey of filledKeys) {
    if (!summary[sheetKey]) summary[sheetKey] = {};
    const prev = summary[sheetKey].lastFilledAiFloor;
    summary[sheetKey].lastFilledAiFloor = prev === undefined ? effective : Math.max(prev, effective);
  }
}

function replayEventForState_ACU(event: Pick<TableMutationLogEntryV2_ACU, 'filledSheetKeys' | 'changedSheetKeys' | 'groupKeys'> | undefined, aiFloor: number): void {
  if (!event) return;

  const filledKeys = [...new Set([...(event.filledSheetKeys || []), ...(event.groupKeys || [])])];
  for (const sheetKey of filledKeys) {
    if (!independentTableStates_ACU[sheetKey]) independentTableStates_ACU[sheetKey] = {};
    independentTableStates_ACU[sheetKey].lastUpdatedAiFloor = aiFloor;
  }

}

function replayCheckpointSchedule_ACU(checkpoint: TableCheckpointV2_ACU, fallbackAiFloor: number): void {
  const summary = checkpoint.scheduleSummary || {};
  for (const [sheetKey, state] of Object.entries(summary)) {
    if (state.lastFilledAiFloor === undefined) continue;
    if (!independentTableStates_ACU[sheetKey]) independentTableStates_ACU[sheetKey] = {};
    independentTableStates_ACU[sheetKey].lastUpdatedAiFloor = state.lastFilledAiFloor;
  }
  replayEventForState_ACU(checkpoint.event, fallbackAiFloor);
}

function replaceState_ACU(state: TableDataObject_ACU, next: TableDataObject_ACU): void {
  Object.keys(state).forEach(key => delete (state as any)[key]);
  Object.assign(state, deepClone_ACU(next));
}

function normalizeSheetCheckpointTimelineForReplay_ACU(
  timeline: NonNullable<TableSheetCheckpointV2_ACU['timeline']>,
  context: { recordKey: string; frameMessageIndex: number; sheetKey: string },
): NonNullable<TableSheetCheckpointV2_ACU['timeline']> {
  if (!timeline || typeof timeline !== 'object' || Array.isArray(timeline)
    || (timeline.kind !== 'sheet_introduction' && timeline.kind !== 'sheet_rebase'
      && timeline.kind !== 'sheet_reveal' && timeline.kind !== 'sheet_hide')) {
    throw new Error(`perSheetCheckpoints.${context.recordKey} 包含非法 timeline`);
  }

  const repairs: string[] = [];
  let activateAtMessageIndex = timeline.activateAtMessageIndex;
  if (activateAtMessageIndex === undefined) {
    activateAtMessageIndex = context.frameMessageIndex;
    repairs.push(`activateAtMessageIndex→${activateAtMessageIndex}`);
  } else if (!Number.isInteger(activateAtMessageIndex) || activateAtMessageIndex < 0) {
    throw new Error(`perSheetCheckpoints.${context.recordKey} 包含非法 timeline`);
  }
  let afterSeq = timeline.afterSeq;
  if (afterSeq === undefined) {
    throw new Error(
      `perSheetCheckpoints.${context.recordKey} 缺少 afterSeq，无法确定相对日志顺序：`
      + `sheetKey=${context.sheetKey}, messageIndex=${context.frameMessageIndex}`,
    );
  } else if (!Number.isInteger(afterSeq) || afterSeq < 0) {
    throw new Error(`perSheetCheckpoints.${context.recordKey} 包含非法 timeline`);
  }
  if (repairs.length === 0) return timeline;

  logWarn_ACU(
    `[V2 Replay] perSheetCheckpoints.${context.recordKey} 的 timeline 缺少可用排序元数据，`
    + `已仅在内存回放中按 frame 物理位置修复：${repairs.join('、')}。原 storage frame 未修改。`,
  );
  return { ...timeline, activateAtMessageIndex, afterSeq } as NonNullable<TableSheetCheckpointV2_ACU['timeline']>;
}

function getValidatedSheetCheckpoints_ACU(
  frame: TableStorageFrameV2_ACU,
  frameMessageIndex: number,
): TableSheetCheckpointV2_ACU[] {
  const checkpoints = frame.perSheetCheckpoints;
  if (checkpoints === undefined) return [];
  if (!checkpoints || typeof checkpoints !== 'object' || Array.isArray(checkpoints)) {
    throw new Error('perSheetCheckpoints 必须是按 sheetKey 索引的对象');
  }
  const isSheetKey = (value: unknown): value is string => typeof value === 'string' && value.startsWith('sheet_');
  const normalized = Object.entries(checkpoints).map(([recordKey, checkpoint]) => {
    if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)
      || checkpoint.kind !== 'sheet_full') {
      throw new Error(`perSheetCheckpoints.${recordKey} 缺少有效的 sheet_full checkpoint`);
    }
    if (!checkpoint.data || typeof checkpoint.data !== 'object' || Array.isArray(checkpoint.data)) {
      throw new Error(`perSheetCheckpoints.${recordKey} 缺少有效的单表 data`);
    }
    const declaredKey = checkpoint.sheetKey;
    if (!isSheetKey(recordKey) && !isSheetKey(declaredKey)) {
      throw new Error(`perSheetCheckpoints 包含非法键: ${recordKey}`);
    }

    const sheetKey = isSheetKey(recordKey) ? recordKey : declaredKey;
    const repairs: string[] = [];
    if (sheetKey !== declaredKey) repairs.push(`sheetKey ${String(declaredKey)}→${sheetKey}`);
    if (repairs.length > 0) {
      logWarn_ACU(
        `[V2 Replay] perSheetCheckpoints.${recordKey} 的协议元数据不完整，`
        + `已仅在内存回放中按 map key 归一：${repairs.join('、')}。原 storage frame 未修改。`,
      );
    }

    const timeline = checkpoint.timeline === undefined
      ? undefined
      : normalizeSheetCheckpointTimelineForReplay_ACU(checkpoint.timeline, {
        recordKey,
        frameMessageIndex,
        sheetKey,
      });
    return {
      ...checkpoint,
      kind: checkpoint.kind,
      sheetKey,
      ...(timeline === undefined ? {} : { timeline }),
    };
  }).sort((left, right) => left.sheetKey.localeCompare(right.sheetKey));

  const duplicateKey = normalized.find(
    (checkpoint, index) => normalized.findIndex(other => other.sheetKey === checkpoint.sheetKey) !== index,
  );
  if (duplicateKey) {
    throw new Error(`perSheetCheckpoints 归一化后存在重复 sheetKey: ${duplicateKey.sheetKey}`);
  }
  return normalized;
}

function getReplayOrderedFrameLogEntries_ACU(
  frame: TableStorageFrameV2_ACU,
  options: { warnOnRepair?: boolean } = {},
): TableMutationLogEntryV2_ACU[] {
  const rawEntries = frame.logEntries;
  if (rawEntries === undefined) return [];
  const entries = Array.isArray(rawEntries)
    ? rawEntries
    : (rawEntries && typeof rawEntries === 'object' ? [rawEntries] : null);
  if (!entries) throw new Error('logEntries 必须是数组或旧版单条日志对象');

  const usesCanonicalOrder = entries.every((entry, index) => {
    const seq = (entry as any)?.seq;
    return Number.isInteger(seq) && seq >= 0 && (index === 0 || seq > (entries[index - 1] as any)?.seq);
  });
  if (usesCanonicalOrder) return entries as TableMutationLogEntryV2_ACU[];

  const normalized = entries.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`logEntries[${index}] 必须是对象，无法按物理顺序兼容。`);
    }
    return { ...(entry as TableMutationLogEntryV2_ACU), seq: index };
  });
  if (options.warnOnRepair !== false) {
    logWarn_ACU(
      `[V2 Replay] 检测到旧 logEntries 的 seq 缺失、重复或倒序，`
      + `已仅在内存回放中按数组物理顺序重建临时 seq：entries=${normalized.length}。原 storage frame 未修改。`,
    );
  }
  return normalized;
}

function getValidatedTimelineCheckpointsForFrame_ACU(
  checkpoints: TableSheetCheckpointV2_ACU[],
): TableSheetCheckpointV2_ACU[] {
  return checkpoints.filter(checkpoint => checkpoint.timeline !== undefined);
}

function normalizeSqlStatementForReplay_ACU(statement: string): string {
  return normalizeStatementValues(normalizeSqlStructure(statement));
}

function normalizeSqlStatementsForReplay_ACU(statements: string[], options: { alignedParams?: boolean } = {}): string[] {
  if (options.alignedParams) {
    return statements.map((statement, index) => {
      const pieces = splitSqlStatements_ACU(stripHtmlCommentMarkersOutsideSqlLiterals_ACU(String(statement || '')).trim());
      if (pieces.length !== 1) {
        throw new Error(`参数化 SQL 回放：第 ${index + 1} 条存储语句切分后为 ${pieces.length} 条，参数无法对齐，已拒绝回放。`);
      }
      return normalizeSqlStatementForReplay_ACU(pieces[0]);
    });
  }
  return statements
    .flatMap(statement => splitSqlStatements_ACU(stripHtmlCommentMarkersOutsideSqlLiterals_ACU(String(statement || '')).trim()))
    .map(normalizeSqlStatementForReplay_ACU)
    .filter(Boolean);
}

interface SqlReplayRuntime_ACU {
  engine: SqliteEngine;
  syncBridge: SyncBridge;
  loaded: boolean;
  mode: 'sqlite_loaded' | 'js_materialized';
}

function normalizeReplayState_ACU(state: TableDataObject_ACU, context: string): void {
  const candidate = deepClone_ACU(state);
  const normalization = normalizeCanonicalTableRows_ACU(candidate);
  const canonicalIssues = [...normalization.errors, ...normalization.removedRows];
  if (canonicalIssues.length > 0) {
    throw new Error(`[V2 Replay] ${context} 行标识不合法：${formatCanonicalRowIssues_ACU(canonicalIssues)}`);
  }
  replaceState_ACU(state, candidate);
}

function normalizeHistoricalReplayState_ACU(state: TableDataObject_ACU, context: string): void {
  const candidate = deepClone_ACU(state);
  const identity = restoreLegacyRowIdentity_ACU(candidate);

  const { conservation } = identity;
  if (conservation.rowCountAfter !== conservation.rowCountBefore
    || conservation.businessCellCountAfter !== conservation.businessCellCountBefore) {
    throw new Error(
      `[V2 Replay] ${context} 历史行身份兼容破坏数据守恒：`
      + `rows ${conservation.rowCountBefore}→${conservation.rowCountAfter}, `
      + `cells ${conservation.businessCellCountBefore}→${conservation.businessCellCountAfter}。`,
    );
  }

  const normalization = normalizeCanonicalTableRows_ACU(candidate);
  const canonicalIssues = [...normalization.errors, ...normalization.removedRows];
  if (canonicalIssues.length > 0) {
    throw new Error(`[V2 Replay] ${context} 行标识不合法：${formatCanonicalRowIssues_ACU(canonicalIssues)}`);
  }

  if (identity.repairs.length > 0) {
    const assigned = identity.repairs.filter(repair => repair.code === 'assigned_row_id').length;
    const headerRepairs = identity.repairs.filter(repair => repair.code !== 'assigned_row_id');
    const affectedSheetKeys = [...new Set(identity.repairs.map(repair => repair.sheetKey))];
    logWarn_ACU(
      `[V2 Replay] ${context} 旧格式缺少行身份，已在内存副本中保留全部行`
      + `并补 ${assigned} 个 row_id、修正 ${headerRepairs.length} 个表头身份列：`
      + `${affectedSheetKeys.join(', ')}。原 storage frame 未修改。`,
    );
  }

  replaceState_ACU(state, candidate);
}

function formatLegacyDuplicateRepairDiagnostics_ACU(
  gate: 'canonical_precheck' | 'audit_gate' | 'repair_gate',
  options: {
    canonicalReasons?: string[];
    auditStatus?: string;
    auditCodes?: string[];
    auditLocations?: string[];
    requiresConfirmation?: boolean;
  } = {},
): string {
  const fields = [`gate=${gate}`];
  if (options.canonicalReasons?.length) fields.push(`canonical=${options.canonicalReasons.join(',')}`);
  if (options.auditStatus) fields.push(`audit_status=${options.auditStatus}`);
  if (options.auditCodes?.length) fields.push(`audit_codes=${options.auditCodes.join(',')}`);
  if (options.auditLocations?.length) fields.push(`audit_locations=${options.auditLocations.join(',')}`);
  if (options.requiresConfirmation !== undefined) fields.push(`requires_confirmation=${options.requiresConfirmation}`);
  return fields.join('; ');
}

function summarizeUpgradeIssueCodes_ACU(codes: string[]): string[] {
  const counts = new Map<string, number>();
  codes.forEach(code => counts.set(code, (counts.get(code) || 0) + 1));
  return [...counts].map(([code, count]) => `${code}:${count}`);
}

function summarizeUpgradeIssueLocations_ACU(issues: Array<{ code: string; sheetKey?: string; rowIndex?: number }>): string[] {
  return issues.map(issue => {
    const sheetKey = issue.sheetKey || 'unknown_sheet';
    const row = issue.rowIndex === undefined ? '' : `#${issue.rowIndex}`;
    return `${issue.code}@${sheetKey}${row}`;
  });
}

function normalizeLegacyDuplicateCheckpointState_ACU(state: TableDataObject_ACU): void {
  restoreLegacyRowIdentity_ACU(state);

  const probe = deepClone_ACU(state);
  const normalization = normalizeCanonicalTableRows_ACU(probe);
  const nonDuplicateErrors = normalization.errors.filter(issue => issue.reason !== 'duplicate_row_id');
  if (normalization.removedRows.length > 0 || nonDuplicateErrors.length > 0) {
    const diagnostics = formatLegacyDuplicateRepairDiagnostics_ACU('canonical_precheck', {
      canonicalReasons: [...normalization.removedRows, ...nonDuplicateErrors].map(issue => issue.reason),
    });
    logWarn_ACU(`[V2 Replay] 旧 full checkpoint 重复 row_id 兼容修复未执行：${diagnostics}。`);
    normalizeHistoricalReplayState_ACU(state, `full checkpoint（${diagnostics}）`);
    return;
  }

  const audit = auditTableDataForUpgrade_ACU(state);
  const duplicateIssues = audit.issues.filter(issue => (
    issue.code === 'upgrade_duplicate_row_id'
    || issue.code === 'upgrade_seed_pool_conflict'
  ));
  const losslessIssueCodes = new Set([
    'upgrade_duplicate_row_id',
    'upgrade_seed_pool_conflict',
    'upgrade_row_width_mismatch',
  ]);
  const unsupportedIssues = audit.issues.filter(issue => !losslessIssueCodes.has(issue.code));
  if (audit.status === 'clean' && normalization.errors.length === 0) {
    replaceState_ACU(state, probe);
    return;
  }
  if (audit.status !== 'repairable' || duplicateIssues.length === 0 || unsupportedIssues.length > 0) {
    const diagnostics = formatLegacyDuplicateRepairDiagnostics_ACU('audit_gate', {
      auditStatus: audit.status,
      auditCodes: summarizeUpgradeIssueCodes_ACU(audit.issues.map(issue => issue.code)),
      auditLocations: summarizeUpgradeIssueLocations_ACU(audit.issues),
    });
    logWarn_ACU(`[V2 Replay] 旧 full checkpoint 重复 row_id 兼容修复未执行：${diagnostics}。`
      + '该 checkpoint 不可无损自动修复，请先导出原始 frame 后在数据管理执行 V2 恢复。');
    normalizeHistoricalReplayState_ACU(state, `full checkpoint（${diagnostics}）`);
    return;
  }
  const repair = repairTableDataFromAudit_ACU(audit);
  if (repair.requiresConfirmation || !repair.candidateData || typeof repair.candidateData !== 'object') {
    const diagnostics = formatLegacyDuplicateRepairDiagnostics_ACU('repair_gate', {
      auditStatus: audit.status,
      auditCodes: summarizeUpgradeIssueCodes_ACU(audit.issues.map(issue => issue.code)),
      auditLocations: summarizeUpgradeIssueLocations_ACU(audit.issues),
      requiresConfirmation: repair.requiresConfirmation,
    });
    logWarn_ACU(`[V2 Replay] 旧 full checkpoint 重复 row_id 兼容修复未执行：${diagnostics}。`);
    normalizeHistoricalReplayState_ACU(state, `full checkpoint（${diagnostics}）`);
    return;
  }
  const candidate = repair.candidateData as TableDataObject_ACU;
  normalizeHistoricalReplayState_ACU(candidate, 'legacy duplicate row_id repair');
  replaceState_ACU(state, candidate);
  const affectedSheetKeys = [...new Set(repair.idRemap.map(remap => remap.sheetKey))];
  logWarn_ACU(
    `[V2 Replay] 旧 full checkpoint 含重复 row_id，已在内存副本中保留全部行并重映射 ${repair.idRemap.length} 行：${affectedSheetKeys.join(', ')}。原 storage frame 未修改。`,
  );
}

function disposeSqlReplayRuntime_ACU(runtime: SqlReplayRuntime_ACU): void {
  if (!runtime) return;
  try {
    runtime.engine.dispose();
  } finally {
    runtime.loaded = false;
    runtime.mode = 'js_materialized';
  }
}

async function ensureSqlReplayRuntime_ACU(
  runtime: SqlReplayRuntime_ACU,
  state: TableDataObject_ACU,
  options: { legacyDuplicateRowIds?: boolean; metrics?: TableReplayMetricsV2_ACU } = {},
): Promise<void> {
  if (runtime.mode === 'sqlite_loaded') return;
  if (runtime.mode === 'js_materialized' && runtime.loaded) {
    disposeSqlReplayRuntime_ACU(runtime);
  }
  if (!options.legacyDuplicateRowIds) normalizeHistoricalReplayState_ACU(state, 'snapshot');
  await runtime.engine.init();
  if (options.legacyDuplicateRowIds) runtime.syncBridge.loadSpv79LegacyDuplicateRowIdHistory(state);
  else runtime.syncBridge.loadFromTableData(state, { strict: true, allowRuntimeDdlFallback: true });
  if (options.metrics) {
    options.metrics.sqliteHydrateCount += 1;
  }
  runtime.loaded = true;
  runtime.mode = 'sqlite_loaded';
}

function getExportedSqlReplayRuntimeState_ACU(
  runtime: SqlReplayRuntime_ACU,
  state: TableDataObject_ACU,
  options: { legacyDuplicateRowIds?: boolean } = {},
): TableDataObject_ACU {
  if (!runtime.loaded) return deepClone_ACU(state);
  const mate = (state.mate || { type: 'acu', version: 1 }) as Mate_ACU;
  const next = options.legacyDuplicateRowIds
    ? runtime.syncBridge.exportSpv79LegacyDuplicateRowIdHistory(mate)
    : runtime.syncBridge.exportToTableData(mate, { strict: true });
  if (!options.legacyDuplicateRowIds) normalizeReplayState_ACU(next, 'SQL 导出结果');
  return next;
}

function exportSqlReplayRuntime_ACU(
  runtime: SqlReplayRuntime_ACU,
  state: TableDataObject_ACU,
  options: { legacyDuplicateRowIds?: boolean } = {},
): void {
  if (!runtime.loaded) return;
  replaceState_ACU(state, getExportedSqlReplayRuntimeState_ACU(runtime, state, options));
}

async function materializeSqlRuntimeToState_ACU(
  runtime: SqlReplayRuntime_ACU,
  state: TableDataObject_ACU,
  options: { legacyDuplicateRowIds?: boolean; metrics?: TableReplayMetricsV2_ACU } = {},
): Promise<void> {
  if (runtime.mode !== 'sqlite_loaded' || !runtime.loaded) return;
  const exported = getExportedSqlReplayRuntimeState_ACU(runtime, state, options);
  if (options.metrics) options.metrics.sqliteMaterializeCount += 1;
  replaceState_ACU(state, exported);
  disposeSqlReplayRuntime_ACU(runtime);
}

function buildReplayCandidate_ACU(
  runtime: SqlReplayRuntime_ACU | null,
  state: TableDataObject_ACU,
  options: { legacyDuplicateRowIds?: boolean } = {},
): TableDataObject_ACU {
  return runtime?.loaded
    ? getExportedSqlReplayRuntimeState_ACU(runtime, state, options)
    : deepClone_ACU(state);
}

interface ReplayIdentityMergeContext_ACU {
  preferredKeys: readonly string[] | null;
  merges: SheetIdentityRemap_ACU[];
  loserKeys: Set<string>;
  keyRedirects: Map<string, string>;
}

function createReplayIdentityMergeContext_ACU(headerOnlyTemplate: TableDataObject_ACU | null | undefined): ReplayIdentityMergeContext_ACU {
  return {
    preferredKeys: headerOnlyTemplate
      ? Object.keys(headerOnlyTemplate).filter(key => key.startsWith('sheet_'))
      : null,
    merges: [],
    loserKeys: new Set<string>(),
    keyRedirects: new Map<string, string>(),
  };
}

function registerReplayKeyRedirect_ACU(identity: ReplayIdentityMergeContext_ACU, fromKey: string, toKey: string): void {
  if (fromKey === toKey) return;
  identity.loserKeys.add(fromKey);
  identity.keyRedirects.set(fromKey, toKey);
  for (const [key, target] of identity.keyRedirects) {
    if (target === fromKey) identity.keyRedirects.set(key, toKey);
  }
}

function redactReplaySqlFailureMessage_ACU(message: string): string {
  const failure = /^([\s\S]*?第 \d+ 条语句失败:\s*)([\s\S]*)\s→\s([\s\S]+)$/.exec(message);
  if (!failure) return message;
  const [, prefix, statement, sqliteError] = failure;
  const head = /^\s*(INSERT\s+(?:OR\s+[A-Za-z]+\s+)?INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+[A-Za-z]+)?|DELETE\s+FROM|CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|ALTER\s+TABLE|DROP\s+TABLE(?:\s+IF\s+EXISTS)?)\s+("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^\s(,;]+)/i.exec(statement);
  const summary = head
    ? `${head[1].replace(/\s+/g, ' ').toUpperCase()} ${head[2]}`
    : /^\s*WITH\b/i.test(statement) ? 'WITH …' : 'SQL 语句';
  return `${prefix}${summary} → ${sqliteError}`;
}

function shouldSkipDormantSqlSheetBatchForReplay_ACU(
  state: TableDataObject_ACU,
  operation: TableMutationOperationV2_ACU,
  identity: ReplayIdentityMergeContext_ACU,
  template: TableDataObject_ACU | null | undefined,
): boolean {
  if (!operation || operation.kind !== 'sql_sheet_batch' || typeof operation.sheetKey !== 'string') return false;
  const statements = Array.isArray(operation.statements) ? operation.statements : [];
  if (statements.some(statement => /^\s*(CREATE|ALTER|DROP|RENAME)\b/i.test(String(statement || '')))) return false;
  const resolvedKey = redirectReplaySheetKey_ACU(identity, operation.sheetKey);
  const sheet = (state as Record<string, unknown>)[resolvedKey] as Sheet_ACU | undefined;
  if (sheet && typeof sheet === 'object' && !Array.isArray(sheet)) return !isSqlActiveTemplateSheet_ACU(sheet);
  if (identity.loserKeys.has(operation.sheetKey)) return false;
  const templateSheet = (template as Record<string, unknown> | null | undefined)?.[operation.sheetKey] as Sheet_ACU | undefined;
  return !!templateSheet
    && typeof templateSheet === 'object'
    && !Array.isArray(templateSheet)
    && !isSqlActiveTemplateSheet_ACU(templateSheet);
}

function redirectReplaySheetKey_ACU(identity: ReplayIdentityMergeContext_ACU | null | undefined, sheetKey: string): string {
  if (!identity) return sheetKey;
  let current = sheetKey;
  for (let hop = 0; hop < 8; hop += 1) {
    const next = identity.keyRedirects.get(current);
    if (!next || next === current) break;
    current = next;
  }
  return current;
}

function supersedeSameNameSheetForReplay_ACU(
  candidate: TableDataObject_ACU,
  incomingKey: string,
  incomingSheet: Sheet_ACU,
  identity: ReplayIdentityMergeContext_ACU | null | undefined,
  stage: string,
  aliasContext?: ReplayAliasContext_ACU | null,
  metrics?: TableReplayMetricsV2_ACU,
): string {
  if (!identity) return incomingKey;
  const incomingIdentities = new Set(collectSheetIdentityCanonicals_ACU(incomingSheet));
  if (incomingIdentities.size === 0) return incomingKey;
  const sameNameKeys = Object.keys(candidate)
    .filter(key => key.startsWith('sheet_') && key !== incomingKey)
    .filter(key => {
      const sheet = (candidate as Record<string, unknown>)[key];
      if (!sheet || typeof sheet !== 'object' || Array.isArray(sheet)) return false;
      return collectSheetIdentityCanonicals_ACU(sheet as Sheet_ACU).some(name => incomingIdentities.has(name));
    })
    .sort();
  if (sameNameKeys.length === 0) return incomingKey;

  const preferred = new Set(identity.preferredKeys || []);
  const canonicalKey = preferred.has(incomingKey)
    ? incomingKey
    : (sameNameKeys.find(key => preferred.has(key)) ?? sameNameKeys[0]);

  const details: string[] = [];
  for (const key of sameNameKeys) {
    const sheet = (candidate as Record<string, Sheet_ACU>)[key];
    const rows = Array.isArray(sheet?.content) ? Math.max(0, sheet.content.length - 1) : 0;
    delete (candidate as Record<string, unknown>)[key];
    if (key !== canonicalKey) registerReplayKeyRedirect_ACU(identity, key, canonicalKey);
    const remap: SheetIdentityRemap_ACU = {
      fromKey: key === canonicalKey ? incomingKey : key,
      toKey: canonicalKey,
      canonicalName: canonicalizeDisplayName_ACU(incomingSheet.name),
      overriddenRows: 0,
      appendedRows: 0,
      conflictingRowIds: [],
      droppedColumns: [],
      supersededRows: rows,
    };
    identity.merges.push(remap);
    details.push(`${key}（${rows} 行）`);
  }
  if (incomingKey !== canonicalKey) registerReplayKeyRedirect_ACU(identity, incomingKey, canonicalKey);
  if (aliasContext?.enabled) invalidateReplayAliasContext_ACU(aliasContext);
  else if (metrics) metrics.aliasInvalidateCount += 1;
  const totalSuperseded = identity.merges
    .filter(remap => remap.toKey === canonicalKey && remap.supersededRows !== undefined)
    .reduce((sum, remap) => sum + (remap.supersededRows || 0), 0);
  const message = `[V2 Replay] 同名表接管（${stage}）：「${String(incomingSheet.name || '')}」事件 key=${incomingKey} 接管 ${details.join('、')}，`
    + `按规范 key=${canonicalKey} 继续回放；表内容以事件数据为准（历史写入时该表即为此状态）。原 storage frame 未修改。`;
  if (totalSuperseded > 0) logWarn_ACU(message);
  else logDebug_ACU(message);
  return canonicalKey;
}

async function applySheetCheckpointsForReplay_ACU(
  state: TableDataObject_ACU,
  checkpoints: TableSheetCheckpointV2_ACU[],
  runtime: SqlReplayRuntime_ACU,
  metrics?: TableReplayMetricsV2_ACU,
  context?: ReplayAliasContext_ACU | null,
  identity?: ReplayIdentityMergeContext_ACU | null,
): Promise<void> {
  if (checkpoints.length === 0) return;
  if (context?.enabled) invalidateReplayAliasContext_ACU(context);
  else if (metrics) metrics.aliasInvalidateCount += checkpoints.length;
  await materializeSqlRuntimeToState_ACU(runtime, state, { metrics });
  const candidate = deepClone_ACU(state);
  for (const checkpoint of checkpoints) {
    if (checkpoint.timeline?.kind === 'sheet_hide') {
      delete candidate[redirectReplaySheetKey_ACU(identity, checkpoint.sheetKey)];
    } else {
      const sheet = deepClone_ACU(checkpoint.data);
      const targetKey = supersedeSameNameSheetForReplay_ACU(
        candidate,
        redirectReplaySheetKey_ACU(identity, checkpoint.sheetKey),
        sheet,
        identity,
        `sheet checkpoint ${checkpoint.timeline?.kind ?? 'untimed'}@${checkpoint.sheetKey}`,
        context,
        metrics,
      );
      candidate[targetKey] = sheet;
    }
  }
  replaceState_ACU(state, candidate);
}

function buildReplaySqlTableAliases_ACU(
  state: TableDataObject_ACU,
  operation: Extract<TableMutationOperationV2_ACU, { kind: 'sql_batch' | 'sql_sheet_batch' }>,
  metrics?: TableReplayMetricsV2_ACU,
  context?: ReplayAliasContext_ACU | null,
): { aliases: Map<string, string>; conflicts: Set<string>; physicalNames: ReadonlyMap<string, string> | null } {
  const isPlainSqlIdentifier = (value: unknown): value is string => (
    typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_$]*$/.test(value)
  );

  const useCache = Boolean(context?.enabled);
  const resolvedPhysicalNames = useCache && context!.tableAliasRegistry
    ? null
    : resolvePhysicalTableNames_ACU(state);
  let sharedRegistry: SheetAliasMapResult_ACU;
  let baseConflicts: Set<string>;
  if (useCache && context!.tableAliasRegistry && context!.tableConflictRegistry) {
    sharedRegistry = { aliases: context!.tableAliasRegistry, conflicts: context!.tableConflictRegistry };
    baseConflicts = context!.tableConflictRegistry;
    if (metrics) metrics.aliasCacheHitCount += 1;
  } else {
    sharedRegistry = buildSheetTableAliasMap_ACU([state], {
      includeExtendedAliases: true,
      preResolvedPhysicalNames: resolvedPhysicalNames ? [resolvedPhysicalNames] : undefined,
    });
    baseConflicts = new Set(sharedRegistry.conflicts);
    const addBaseAlias = (alias: unknown, runtimeName: string): void => {
      const normalized = decodeSqlIdentifier_ACU(alias).normalize('NFKC').trim().toLocaleLowerCase('en-US');
      if (!normalized || baseConflicts.has(normalized) || sharedRegistry.conflicts.has(normalized)) return;
      const existing = sharedRegistry.aliases.get(normalized);
      if (existing && existing !== runtimeName) {
        sharedRegistry.aliases.delete(normalized);
        baseConflicts.add(normalized);
        return;
      }
      sharedRegistry.aliases.set(normalized, runtimeName);
    };
    for (const [sheetKey, value] of Object.entries(state)) {
      if (!sheetKey.startsWith('sheet_')) continue;
      const sheet = value as Sheet_ACU;
      const runtimeName = resolvedPhysicalNames
        ? getPhysicalTableNameFromResolvedMap_ACU(resolvedPhysicalNames, sheetKey)
        : getPhysicalTableNameForSheet_ACU(state, sheetKey);
      if (isPlainSqlIdentifier(sheetKey.slice('sheet_'.length))) addBaseAlias(sheetKey.slice('sheet_'.length), runtimeName);
    }
    if (useCache) {
      context!.tableAliasRegistry = sharedRegistry.aliases;
      context!.tableConflictRegistry = baseConflicts;
    }
    if (metrics) metrics.tableAliasBuildCount += 1;
  }

  const aliases = new Map(sharedRegistry.aliases);
  const conflicts = new Set(baseConflicts);
  const addAlias = (alias: unknown, runtimeName: string): void => {
    const normalized = decodeSqlIdentifier_ACU(alias).normalize('NFKC').trim().toLocaleLowerCase('en-US');
    if (!normalized || conflicts.has(normalized) || baseConflicts.has(normalized)) return;
    const existing = aliases.get(normalized);
    if (existing && existing !== runtimeName) {
      aliases.delete(normalized);
      conflicts.add(normalized);
      return;
    }
    aliases.set(normalized, runtimeName);
  };
  if (operation.kind === 'sql_sheet_batch') {
    let target: string | null = null;
    if (state[operation.sheetKey]) {
      target = resolvedPhysicalNames
        ? getPhysicalTableNameFromResolvedMap_ACU(resolvedPhysicalNames, operation.sheetKey)
        : getPhysicalTableNameForSheet_ACU(state, operation.sheetKey);
      const historical = decodeSqlIdentifier_ACU(operation.tableName).trim().toLowerCase();
      const existingTarget = aliases.get(historical);
      if (historical && existingTarget && existingTarget !== target) {
        throw new Error(
          `[V2 Replay] sql_sheet_batch 历史表名与其他 Sheet 冲突：sheetKey=${operation.sheetKey}, tableName=${operation.tableName}, target=${target}, occupiedBy=${existingTarget}。`,
        );
      }
    } else {
      const historical = decodeSqlIdentifier_ACU(operation.tableName).trim().toLowerCase();
      target = aliases.get(historical) || null;
    }
    if (target) addAlias(operation.tableName, target);
  }
  return { aliases, conflicts, physicalNames: resolvedPhysicalNames };
}

async function applySqlBatchOperationV2_ACU(
  state: TableDataObject_ACU,
  operation: Extract<TableMutationOperationV2_ACU, { kind: 'sql_batch' | 'sql_sheet_batch' }>,
  runtime: SqlReplayRuntime_ACU,
  supplementalTemplate: TableDataObject_ACU | null | undefined,
  options: { legacyDuplicateRowIds?: boolean; metrics?: TableReplayMetricsV2_ACU } = {},
  context?: ReplayAliasContext_ACU | null,
): Promise<void> {
  const statements = normalizeSqlStatementsForReplay_ACU(operation.statements || [], {
    alignedParams: Array.isArray(operation.params),
  });
  if (statements.length === 0) return;
  if (options.metrics) options.metrics.sqlOperationCount += statements.length;
  await ensureSqlReplayRuntime_ACU(runtime, state, options);
  const hasStructuralSql = statements.some(statement => /^\s*(CREATE|ALTER|DROP|RENAME)\b/i.test(statement));
  const effectiveContext = hasStructuralSql ? null : context;
  const { aliases, conflicts, physicalNames } = buildReplaySqlTableAliases_ACU(state, operation, options.metrics, effectiveContext);
  const replayStatements = rebindSqlMutationTableReferences_ACU(statements, aliases, {
    lenient: true,
    ambiguousAliases: conflicts,
  });
  let columnReboundStatements = replayStatements;
  if (operation.kind === 'sql_sheet_batch'
    && typeof operation.sheetKey === 'string'
    && state[operation.sheetKey]) {
    const sheetKey = operation.sheetKey;
    const targetTableName = physicalNames
      ? getPhysicalTableNameFromResolvedMap_ACU(physicalNames, sheetKey)
      : getPhysicalTableNameForSheet_ACU(state, sheetKey);
    const useColumnCache = Boolean(context?.enabled) && !hasStructuralSql;
    const targetTableKey = targetTableName.toLowerCase();
    let columnResult: SheetColumnAliasMapResult_ACU | null = null;
    if (useColumnCache && context!.columnAliasRegistry) {
      columnResult = context!.columnAliasRegistry.get(targetTableKey) || null;
      if (columnResult && options.metrics) options.metrics.aliasCacheHitCount += 1;
    }
    if (!columnResult) {
      columnResult = buildSheetColumnAliasMap_ACU(state, {
        supplementalSources: [supplementalTemplate],
        skipInvalidSupplementalSources: true,
        targetSheetKeys: new Set([sheetKey]),
      });
      if (useColumnCache) {
        if (!context!.columnAliasRegistry) context!.columnAliasRegistry = new Map();
        context!.columnAliasRegistry.set(targetTableKey, columnResult);
      }
      if (options.metrics) options.metrics.columnAliasBuildCount += 1;
    }
    const { aliases: columnAliases, conflicts: columnConflicts, sourceByAlias, conflictCandidates } = columnResult;
    const evidenceByAlias = sourceByAlias.get(targetTableName);
    const candidatesByAlias = conflictCandidates.get(targetTableName);
    let reboundCount = 0;
    columnReboundStatements = rebindSqlMutationColumnReferences_ACU(
      replayStatements,
      columnAliases,
      targetTableName,
      {
        ambiguousColumns: columnConflicts.get(targetTableName),
        resolveAmbiguity: candidatesByAlias
          ? alias => candidatesByAlias.get(alias.toLowerCase()) || []
          : undefined,
        onRebound: ({ from, to }) => {
          reboundCount += 1;
          if (settings_ACU.performanceDiagnosticsEnabled) {
            logWarn_ACU(
              `[V2 Replay][column-rebind] sheetKey=${sheetKey}, from=${from}, to=${to}, `
              + `evidence=${evidenceByAlias?.get(from.toLowerCase()) || 'unknown'}`,
            );
          }
        },
      },
    );
    if (options.metrics) options.metrics.columnRebindCount += reboundCount;
  }
  const params = Array.isArray(operation.params) ? operation.params : undefined;
  runtime.engine.runBatch(columnReboundStatements, params);
}


function assertMetaUpdateDoesNotChangeDdl_ACU(patch: Extract<TablePatchV2_ACU, { kind: 'meta_update' }>): void {
  const sourceData = patch.meta?.sourceData;
  if (sourceData && typeof sourceData === 'object' && !Array.isArray(sourceData)
    && Object.prototype.hasOwnProperty.call(sourceData, 'ddl')) {
    throw new Error(
      '[V2 Replay] legacy meta_update.sourceData.ddl 无法安全回放；该结构变更需要迁移为 sheet_schema_migrate 或 sheet_replace。',
    );
  }
}

function applyTablePatchLegacyDuplicateRowIds_ACU(
  state: TableDataObject_ACU,
  patch: TablePatchV2_ACU,
  toleranceReport?: LegacyToleranceReport_ACU,
): void {
  if (patch.kind === 'sheet_replace') {
    state[patch.sheetKey] = deepClone_ACU(patch.sheet);
    return;
  }
  const sheet = state[patch.sheetKey] as Sheet_ACU | undefined;
  if (!sheet || !Array.isArray(sheet.content)) {
    logWarn_ACU(`[V2 Replay] SPv7.9 兼容回放跳过缺少表或 content 的 patch: ${patch.sheetKey}`);
    return;
  }
  if (patch.kind === 'row_upsert') {
    if (!Array.isArray(patch.cells)) throw new Error(`[V2 Replay] legacy row_upsert cells 必须是数组：sheetKey=${patch.sheetKey}。`);
    const rowId = String(patch.rowId ?? patch.cells[0] ?? '').trim();
    if (!rowId) throw new Error(`[V2 Replay] legacy row_upsert 缺少 row_id：sheetKey=${patch.sheetKey}。`);
    const rowIndex = sheet.content.findIndex((row, index) => index > 0 && Array.isArray(row) && String(row[0] ?? '').trim() === rowId);
    const row = deepClone_ACU(patch.cells);
    if (row.length > 0) row[0] = rowId;
    if (rowIndex >= 0) sheet.content[rowIndex] = row;
    else sheet.content.push(row);
    if (toleranceReport) toleranceReport.lenientRowUpserts += 1;
    return;
  }
  if (patch.kind === 'row_delete') {
    const rowId = String(patch.rowId ?? '').trim();
    sheet.content = sheet.content.filter((row, index) => index === 0 || !Array.isArray(row) || String(row[0] ?? '').trim() !== rowId);
    return;
  }
  if (toleranceReport) {
    const sourceData = patch.meta?.sourceData;
    if (sourceData && typeof sourceData === 'object' && !Array.isArray(sourceData)
      && Object.prototype.hasOwnProperty.call(sourceData, 'ddl')) {
      toleranceReport.legacyMetaUpdateDdlApplied += 1;
      logWarn_ACU(`[V2 Compat Replay] legacy meta_update.sourceData.ddl 按 spv7.9 语义应用：sheetKey=${patch.sheetKey}。`);
    }
  } else {
    assertMetaUpdateDoesNotChangeDdl_ACU(patch);
  }
  const meta = deepClone_ACU(patch.meta || {});
  if (meta.name !== undefined) sheet.name = meta.name;
  if (meta.orderNo !== undefined) sheet.orderNo = meta.orderNo;
  if (meta.updateConfig !== undefined) sheet.updateConfig = meta.updateConfig;
  if (meta.exportConfig !== undefined) sheet.exportConfig = meta.exportConfig;
  if (meta.sourceData !== undefined) sheet.sourceData = { ...sheet.sourceData, ...(meta.sourceData as Record<string, unknown>) };
}

export function applyTablePatchV2_ACU(state: TableDataObject_ACU, patch: TablePatchV2_ACU): void {
  if (patch.kind === 'sheet_replace') {
    state[patch.sheetKey] = deepClone_ACU(patch.sheet);
    return;
  }

  const sheet = state[patch.sheetKey] as Sheet_ACU | undefined;
  if (!sheet || !Array.isArray(sheet.content)) {
    const isLegacyRowUpsertDelete = patch.kind === 'row_upsert'
      && Array.isArray(patch.cells)
      && isEmptyCanonicalRowId_ACU(patch.cells[0]);
    if (isLegacyRowUpsertDelete) {
      throw new Error(
        `[V2 Replay] legacy row_upsert 删除目标 Sheet 缺失或 content 非法：sheetKey=${patch.sheetKey}。`,
      );
    }
    logWarn_ACU(`[V2 Replay] 跳过 patch，缺少表或 content: ${patch.sheetKey}`);
    return;
  }

  if (patch.kind === 'row_upsert') {
    if (!Array.isArray(patch.cells)) {
      throw new Error(`[V2 Replay] row_upsert cells 必须是数组：sheetKey=${patch.sheetKey}。`);
    }
    const nextCells = deepClone_ACU(patch.cells);
    const header = sheet.content[0];
    if (isEmptyCanonicalRowId_ACU(nextCells[0])) {
      const targetRowId = String(patch.rowId ?? '').trim();
      if (!targetRowId) {
        throw new Error(`[V2 Replay] legacy row_upsert 删除缺少 row_id：sheetKey=${patch.sheetKey}。`);
      }
      if (!Array.isArray(header) || header[0] !== 'row_id') {
        throw new Error(`[V2 Replay] legacy row_upsert 删除要求 row_id 表头：sheetKey=${patch.sheetKey}。`);
      }
      const matchingIndexes = sheet.content.reduce<number[]>((indexes, row, index) => {
        if (index > 0 && Array.isArray(row) && String(row[0] ?? '').trim() === targetRowId) indexes.push(index);
        return indexes;
      }, []);
      if (matchingIndexes.length === 0) {
        throw new Error(`[V2 Replay] legacy row_upsert 删除目标 row_id 不存在：sheetKey=${patch.sheetKey}。`);
      }
      if (matchingIndexes.length > 1) {
        throw new Error(`[V2 Replay] legacy row_upsert 删除遇到重复 row_id：sheetKey=${patch.sheetKey}。`);
      }
      sheet.content.splice(matchingIndexes[0], 1);
      return;
    }
    const rowId = String(patch.rowId ?? '').trim();
    const cellsRowId = String(nextCells[0]).trim();
    if (!rowId || rowId !== cellsRowId) {
      throw new Error(`[V2 Replay] row_upsert 身份不一致：sheetKey=${patch.sheetKey}。`);
    }
    if (!Array.isArray(header) || header[0] !== 'row_id') {
      throw new Error(`[V2 Replay] row_upsert 要求 row_id 表头：sheetKey=${patch.sheetKey}。`);
    }
    if (nextCells.length !== header.length) {
      throw new Error(`[V2 Replay] row_upsert 行宽不匹配：sheetKey=${patch.sheetKey}。`);
    }
    const matchingIndexes = sheet.content.reduce<number[]>((indexes, row, index) => {
      if (index > 0 && Array.isArray(row) && String(row[0] ?? '').trim() === rowId) indexes.push(index);
      return indexes;
    }, []);
    if (matchingIndexes.length > 1) {
      throw new Error(`[V2 Replay] row_upsert 遇到重复 row_id：sheetKey=${patch.sheetKey}。`);
    }
    nextCells[0] = rowId;
    if (matchingIndexes.length === 1) sheet.content[matchingIndexes[0]] = nextCells;
    else sheet.content.push(nextCells);
    return;
  }

  if (patch.kind === 'row_delete') {
    const targetRowId = String(patch.rowId ?? '').trim();
    sheet.content = sheet.content.filter((row, index) => {
      if (index === 0 || !Array.isArray(row)) return true;
      return String(row[0] ?? '').trim() !== targetRowId;
    });
    return;
  }

  if (patch.kind === 'meta_update') {
    const meta = deepClone_ACU(patch.meta || {});
    assertMetaUpdateDoesNotChangeDdl_ACU(patch);
    const sourceData = meta.sourceData;
    if (meta.name !== undefined) sheet.name = meta.name;
    if (meta.orderNo !== undefined) sheet.orderNo = meta.orderNo;
    if (meta.updateConfig !== undefined) sheet.updateConfig = meta.updateConfig;
    if (meta.exportConfig !== undefined) sheet.exportConfig = meta.exportConfig;
    if (sourceData !== undefined) {
      sheet.sourceData = { ...sheet.sourceData, ...(sourceData as Record<string, unknown>) };
    }
  }
}

function parseDslArgs_ACU(argsString: string): any[] | null {
  try {
    const firstBracket = argsString.indexOf('{');
    if (firstBracket === -1) return JSON.parse(`[${argsString}]`);
    const paramsPart = argsString.substring(0, firstBracket).trim();
    const jsonPart = argsString.substring(firstBracket);
    const initialArgs = JSON.parse(`[${paramsPart.replace(/,$/, '')}]`);
    return [...initialArgs, JSON.parse(jsonPart)];
  } catch (_) {
    return null;
  }
}

function extractTableEditDslCommands_ACU(text: string): string[] {
  const cleaned = stripHtmlCommentMarkersOutsideSqlLiterals_ACU(String(text || ''));
  const commands: string[] = [];
  const commandPattern = /(?:insertRow|updateRow|deleteRow)\s*\(/g;
  let searchStart = 0;

  while (searchStart < cleaned.length) {
    commandPattern.lastIndex = searchStart;
    const match = commandPattern.exec(cleaned);
    if (!match) break;

    const commandStart = match.index;
    const openParenIndex = cleaned.indexOf('(', commandStart);
    if (openParenIndex === -1) break;

    let depth = 0;
    let inString = false;
    let stringChar = '';
    let escaped = false;
    let commandEnd = -1;

    for (let i = openParenIndex; i < cleaned.length; i += 1) {
      const char = cleaned[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (char === '\\') {
          escaped = true;
        } else if (char === stringChar) {
          inString = false;
        }
        continue;
      }

      if (char === '"' || char === "'") {
        inString = true;
        stringChar = char;
        continue;
      }
      if (char === '(') {
        depth += 1;
      } else if (char === ')') {
        depth -= 1;
        if (depth === 0) {
          commandEnd = i + 1;
          break;
        }
      }
    }

    if (commandEnd === -1) break;
    const command = cleaned.slice(commandStart, commandEnd).trim().replace(/;$/, '');
    if (command) commands.push(command);
    searchStart = commandEnd;
  }

  return commands;
}

function resolveDslReplaySheetKeys_ACU(state: TableDataObject_ACU): string[] {
  const sortedKeys = getSortedSheetKeys_ACU(state as any);
  if (Array.isArray(sortedKeys) && sortedKeys.length > 0) return sortedKeys;
  return Object.keys(state).filter(k => k.startsWith('sheet_'));
}

function materializeSeedRowsForDslReplay_ACU(sheet: Sheet_ACU): void {
  if (!Array.isArray(sheet.content) || sheet.content.length !== 1) return;
  let seedRows = Array.isArray(sheet.seedRows) && sheet.seedRows.length > 0 ? sheet.seedRows : null;
  if (!seedRows && sheet.uid && String(sheet.uid).startsWith('sheet_')) {
    seedRows = getEffectiveSeedRowsForSheet_ACU(String(sheet.uid), {
      guideData: null,
      allowTemplateFallback: true,
    });
    if (Array.isArray(seedRows) && seedRows.length > 0) sheet.seedRows = deepClone_ACU(seedRows);
  }
  if (!Array.isArray(seedRows) || seedRows.length === 0) return;
  const headerRow = Array.isArray(sheet.content[0]) ? deepClone_ACU(sheet.content[0]) : ['row_id'];
  sheet.content = [headerRow, ...ensureStableRowIdsForSeedRows_ACU(seedRows)];
}

function applyTableEditDslOperationV2_ACU(
  state: TableDataObject_ACU,
  text: string,
  toleranceReport?: LegacyToleranceReport_ACU,
): void {
  const sheetKeys = resolveDslReplaySheetKeys_ACU(state);
  const commands = extractTableEditDslCommands_ACU(text);

  for (const commandLine of commands) {
    const match = commandLine.match(/^(insertRow|deleteRow|updateRow)\s*\((.*)\)$/);
    if (!match) continue;
    const command = match[1];
    const args = parseDslArgs_ACU(match[2]);
    if (!args) continue;
    const tableIndex = Number(args[0]);
    const sheetKey = sheetKeys[tableIndex];
    const sheet = sheetKey ? state[sheetKey] as Sheet_ACU : null;
    if (!sheet || !Array.isArray(sheet.content)) continue;

    materializeSeedRowsForDslReplay_ACU(sheet);

    if (command === 'insertRow') {
      const data = args[1] || {};
      const headers = Array.isArray(sheet.content[0]) ? sheet.content[0].slice(1) : [];
      let firstCell: string;
      if (toleranceReport) {
        firstCell = String(sheet.content.length);
        toleranceReport.legacyDslRowIdAllocations += 1;
      } else {
        firstCell = allocateStableRowId_ACU(createStableRowIdReservation_ACU(sheet.content.slice(1)));
      }
      const row = [firstCell];
      headers.forEach((_, colIndex) => row.push(data[colIndex] ?? data[String(colIndex)] ?? ''));
      sheet.content.push(row);
    } else if (command === 'deleteRow') {
      const rowIndex = Number(args[1]);
      if (Number.isFinite(rowIndex) && sheet.content.length > rowIndex + 1) sheet.content.splice(rowIndex + 1, 1);
    } else if (command === 'updateRow') {
      const rowIndex = Number(args[1]);
      const data = args[2] || {};
      const row = Number.isFinite(rowIndex) ? sheet.content[rowIndex + 1] : null;
      if (!Array.isArray(row)) continue;
      Object.keys(data).forEach(colIndexStr => {
        const colIndex = Number.parseInt(colIndexStr, 10);
        if (!Number.isFinite(colIndex)) return;
        row[colIndex + 1] = data[colIndexStr];
      });
    }
  }
}

export async function applyTableOperationV2_ACU(
  state: TableDataObject_ACU,
  operation: TableMutationOperationV2_ACU,
  runtime?: SqlReplayRuntime_ACU,
  supplementalTemplate?: TableDataObject_ACU | null,
  metrics?: TableReplayMetricsV2_ACU,
  context?: ReplayAliasContext_ACU | null,
  identity?: ReplayIdentityMergeContext_ACU | null,
): Promise<void> {
  await applyTableOperationV2Core_ACU(state, operation, runtime, supplementalTemplate, { identity }, metrics, context);
}

async function applyTableOperationV2Core_ACU(
  state: TableDataObject_ACU,
  operation: TableMutationOperationV2_ACU,
  runtime?: SqlReplayRuntime_ACU,
  supplementalTemplate?: TableDataObject_ACU | null,
  options: {
    legacyDuplicateRowIds?: boolean;
    legacyTolerances?: LegacyToleranceReport_ACU;
    identity?: ReplayIdentityMergeContext_ACU | null;
  } = {},
  metrics?: TableReplayMetricsV2_ACU,
  context?: ReplayAliasContext_ACU | null,
): Promise<void> {
  if (!operation || typeof operation !== 'object' || typeof (operation as any).kind !== 'string') {
    if (options.legacyTolerances) {
      options.legacyTolerances.unknownOperationKindsSkipped.push('missing_kind');
      logWarn_ACU('[V2 Compat Replay] 跳过缺少有效 kind 的 operation（spv7.9 兼容语义）。');
      return;
    }
    throw new Error('[V2 Replay] operation 缺少有效 kind。');
  }
  if (options.identity && typeof (operation as { sheetKey?: unknown }).sheetKey === 'string') {
    const originalKey = (operation as { sheetKey: string }).sheetKey;
    const redirectedKey = redirectReplaySheetKey_ACU(options.identity, originalKey);
    if (redirectedKey !== originalKey) {
      operation = { ...(operation as object), sheetKey: redirectedKey } as TableMutationOperationV2_ACU;
    }
  }
  const ownedRuntime = !runtime && (operation.kind === 'sql_batch' || operation.kind === 'sql_sheet_batch')
    ? { engine: new SqliteEngine(), syncBridge: null as unknown as SyncBridge, loaded: false, mode: 'js_materialized' as const }
    : null;
  if (ownedRuntime) ownedRuntime.syncBridge = new SyncBridge(ownedRuntime.engine);
  const effectiveRuntime = runtime || ownedRuntime || null;

  try {
    if (operationInvalidatesReplayAliasContext_ACU(operation)) {
      if (context?.enabled) invalidateReplayAliasContext_ACU(context);
      else if (metrics) metrics.aliasInvalidateCount += 1;
    }
    if (operation.kind === 'data_replace') {
      if (effectiveRuntime) await materializeSqlRuntimeToState_ACU(effectiveRuntime, state, { ...options, metrics });
      const candidate = deepClone_ACU(operation.data);
      if (options.legacyDuplicateRowIds) {
      } else normalizeHistoricalReplayState_ACU(candidate, 'data_replace');
      replaceState_ACU(state, candidate);
      return;
    }
    if (operation.kind === 'sql_batch' || operation.kind === 'sql_sheet_batch') {
      if (!effectiveRuntime) throw new Error(`${operation.kind} replay requires runtime`);
      await applySqlBatchOperationV2_ACU(state, operation, effectiveRuntime, supplementalTemplate, { ...options, metrics }, context);
      if (ownedRuntime) exportSqlReplayRuntime_ACU(ownedRuntime, state, options);
      return;
    }
    if (operation.kind === 'sheet_schema_migrate') {
      if (effectiveRuntime) await materializeSqlRuntimeToState_ACU(effectiveRuntime, state, { ...options, metrics });
      const sourceState = buildReplayCandidate_ACU(effectiveRuntime, state, options);
      const candidate = await applySheetSchemaMigrationOperation_ACU(sourceState, operation);
      if (options.legacyDuplicateRowIds) {
      } else normalizeHistoricalReplayState_ACU(candidate, 'sheet_schema_migrate');
      replaceState_ACU(state, candidate);
      return;
    }
    if (operation.kind === 'sheet_replace') {
      if (effectiveRuntime) await materializeSqlRuntimeToState_ACU(effectiveRuntime, state, { ...options, metrics });
      const candidate = buildReplayCandidate_ACU(effectiveRuntime, state, options);
      const replacedSheet = deepClone_ACU(operation.sheet);
      const targetKey = supersedeSameNameSheetForReplay_ACU(
        candidate,
        operation.sheetKey,
        replacedSheet,
        options.identity,
        `sheet_replace@${operation.sheetKey}`,
        context,
        metrics,
      );
      candidate[targetKey] = replacedSheet;
      if (options.legacyDuplicateRowIds) {
      } else normalizeHistoricalReplayState_ACU(candidate, 'sheet_replace');
      replaceState_ACU(state, candidate);
      return;
    }
    if (operation.kind === 'row_upsert' || operation.kind === 'row_delete' || operation.kind === 'meta_update') {
      if (operation.kind === 'meta_update' && !options.legacyTolerances) {
        assertMetaUpdateDoesNotChangeDdl_ACU(operation);
      }
      if (effectiveRuntime) await materializeSqlRuntimeToState_ACU(effectiveRuntime, state, { ...options, metrics });
      const candidate = buildReplayCandidate_ACU(effectiveRuntime, state, options);
      if (options.legacyDuplicateRowIds) applyTablePatchLegacyDuplicateRowIds_ACU(candidate, operation, options.legacyTolerances);
      else applyTablePatchV2_ACU(candidate, operation);
      if (options.legacyDuplicateRowIds) {
      } else normalizeHistoricalReplayState_ACU(candidate, operation.kind);
      replaceState_ACU(state, candidate);
      return;
    }
    if (operation.kind === 'table_edit_dsl') {
      if (effectiveRuntime) await materializeSqlRuntimeToState_ACU(effectiveRuntime, state, { ...options, metrics });
      const candidate = buildReplayCandidate_ACU(effectiveRuntime, state, options);
      applyTableEditDslOperationV2_ACU(candidate, operation.text, options.legacyTolerances);
      if (options.legacyDuplicateRowIds) {
      } else normalizeHistoricalReplayState_ACU(candidate, 'table_edit_dsl');
      replaceState_ACU(state, candidate);
      return;
    }

    if (options.legacyTolerances) {
      options.legacyTolerances.unknownOperationKindsSkipped.push(String((operation as any).kind));
      logWarn_ACU(`[V2 Compat Replay] 跳过未知 operation kind: ${String((operation as any).kind)}（spv7.9 兼容语义）。`);
      return;
    }
    throw new Error(`[V2 Replay] 不支持的 operation kind: ${(operation as any).kind}`);
  } finally {
    if (ownedRuntime) disposeSqlReplayRuntime_ACU(ownedRuntime);
  }
}

export function collectScheduleSummaryFromFramesV2_ACU(
  chatArg: any[] | null | undefined,
  isolationKey: string,
  options: { maxMessageIndex?: number } = {},
): TableScheduleSummaryV2_ACU {
  const chat = chatArg || [];
  if (!Array.isArray(chat) || chat.length === 0) return {};

  const frameRefs = getV2FrameRefs_ACU(chat, isolationKey, options.maxMessageIndex);
  const checkpointRef = frameRefs[findLastFullCheckpointFrameIndex_ACU(frameRefs)];
  const transitionCandidate = findLatestTransitionCheckpoint_ACU(chat, isolationKey, options.maxMessageIndex);
  const transitionRef = transitionCandidate && (!checkpointRef || checkpointRef.messageIndex <= transitionCandidate.checkpoint.cutoff.messageIndex)
    ? transitionCandidate : null;

  const summary: TableScheduleSummaryV2_ACU = transitionRef
    ? deepClone_ACU(transitionRef.checkpoint.scheduleSummary || {})
    : (checkpointRef?.frame.checkpoint
      ? deepClone_ACU(checkpointRef.frame.checkpoint.scheduleSummary || {})
      : {});
  if (!transitionRef && checkpointRef?.frame.checkpoint) {
    applyScheduleEventWithRestoreDeclMax_ACU(
      summary,
      checkpointRef.frame.checkpoint.event,
      checkpointRef.aiFloor,
      (checkpointRef.frame.checkpoint as { restoreUpToAiFloor?: unknown }).restoreUpToAiFloor,
    );
  }

  for (const ref of frameRefs) {
    if (!transitionRef && checkpointRef && ref.messageIndex < checkpointRef.messageIndex) continue;
    const frameArtifactsAfterCutoff = !transitionRef
      || isFrameArtifactAfterSpv79TransitionCutoff_ACU(ref.messageIndex, transitionRef.checkpoint);
    const checkpoints = frameArtifactsAfterCutoff
      ? getValidatedSheetCheckpoints_ACU(ref.frame, ref.messageIndex)
      : [];
    const introductions = getValidatedTimelineCheckpointsForFrame_ACU(checkpoints);
    for (const sheetCheckpoint of checkpoints.filter(checkpoint => checkpoint.timeline === undefined)) {
      summary[sheetCheckpoint.sheetKey] = deepClone_ACU(sheetCheckpoint.scheduleSummary || {});
      applyEventToScheduleSummary_ACU(
        summary,
        sheetCheckpoint.event,
        ref.aiFloor,
      );
    }
    const entries = getReplayOrderedFrameLogEntries_ACU(ref.frame);
    const pendingIntroductions = [...introductions];
    const applyDueIntroductions = (nextSeq: number): void => {
      const due = pendingIntroductions.filter(checkpoint => checkpoint.timeline!.afterSeq < nextSeq);
      for (const checkpoint of due) {
        summary[checkpoint.sheetKey] = deepClone_ACU(checkpoint.scheduleSummary || {});
        applyEventToScheduleSummary_ACU(summary, checkpoint.event, ref.aiFloor);
        pendingIntroductions.splice(pendingIntroductions.indexOf(checkpoint), 1);
      }
    };
    for (const entry of entries) {
      if (transitionRef && !isEntryAfterSpv79TransitionCutoff_ACU(
        ref.messageIndex, entry.seq, transitionRef.checkpoint,
      )) continue;
      applyDueIntroductions(entry.seq);
      applyScheduleEventWithRestoreDeclMax_ACU(
        summary,
        entry,
        ref.aiFloor,
        (entry as { restoreUpToAiFloor?: unknown }).restoreUpToAiFloor,
      );
    }
    applyDueIntroductions(Number.POSITIVE_INFINITY);
  }

  return summary;
}

async function loadTableStateFromFramesV2DetailedCore_ACU(
  chatArg?: any[],
  isolationKeyArg?: string,
  options: LoadTableStateFromFramesV2Options_ACU = {},
): Promise<TableReplayResultV2_ACU | null> {
  if (typeof options.onEntryApplied === 'function' && options.updateRuntimeState !== false) {
    throw new Error('[V2 Replay] onEntryApplied 仅在 updateRuntimeState:false 的只读路径下允许。');
  }
  const chat = chatArg || getChatArray_ACU();
  if (!Array.isArray(chat) || chat.length === 0) return null;

  const isolationKey = isolationKeyArg ?? getCurrentIsolationKey_ACU();
  const frameRefs = getV2FrameRefs_ACU(chat, isolationKey, options.maxMessageIndex);
  const checkpointRef = frameRefs[findLastFullCheckpointFrameIndex_ACU(frameRefs)];
  const transitionCandidate = findLatestTransitionCheckpoint_ACU(chat, isolationKey, options.maxMessageIndex);
  const transitionRef = transitionCandidate && (!checkpointRef || checkpointRef.messageIndex <= transitionCandidate.checkpoint.cutoff.messageIndex)
    ? transitionCandidate : null;
  const hasUnanchoredArtifacts = hasUnanchoredReplayArtifacts_ACU(frameRefs);
  let baseKind: TableReplayBaseKindV2_ACU = 'full_checkpoint';
  let state: TableDataObject_ACU;
  let replayStartMessageIndex: number;
  let replacementAnchorCursor: ReplacementAnchor_ACU | null = null;

  if (transitionRef) {
    state = cloneSpv79TransitionData_ACU(transitionRef.checkpoint);
    baseKind = transitionRef.source === 'compat' ? 'compat_transition_checkpoint' : 'spv79_transition_checkpoint';
    replayStartMessageIndex = transitionRef.messageIndex;
  } else if (!checkpointRef?.frame.checkpoint) {
    if (!hasUnanchoredArtifacts) return null;
    const replacementAnchor = findLastUsableReplacementAnchor_ACU(frameRefs);
    if (replacementAnchor) {
      state = deepClone_ACU(replacementAnchor.data);
      normalizeLegacyDuplicateCheckpointState_ACU(state);
      baseKind = 'replacement_anchor';
      replayStartMessageIndex = replacementAnchor.messageIndex;
      replacementAnchorCursor = replacementAnchor;
      logWarn_ACU(
        `[V2 Replay] 未找到 full checkpoint，已采用最后一个完整 data_replace 作为替换基底：`
        + `messageIndex=${replacementAnchor.messageIndex}, seq=${replacementAnchor.seq}, `
        + `operationIndex=${replacementAnchor.operationIndex}。该基底之前的日志按完整替换语义被覆盖。`,
      );
    } else {
    if (!options.allowTemporaryTemplateBaseline) {
      logWarn_ACU('[V2 Replay] 未找到 full checkpoint，检测到无锚点 V2 replay artifacts，拒绝恢复不完整 V2 表格数据。');
      return null;
    }
    const temporaryBaseline = resolveHeaderOnlyTemplateSnapshot_ACU(chat, isolationKey);
    if (!temporaryBaseline) {
      logWarn_ACU('[V2 Replay] 无锚点 artifacts 缺少同聊天同隔离域的有效模板，拒绝建立临时基线。');
      return null;
    }
    state = temporaryBaseline;
    baseKind = 'temporary_template_baseline';
    replayStartMessageIndex = frameRefs[0]?.messageIndex ?? 0;
    logWarn_ACU('[V2 Replay] 未找到 full checkpoint，正使用当前聊天模板的 header-only 临时基线回放；该状态不是持久化锚点。');
    }
  } else {
    const checkpoint = checkpointRef.frame.checkpoint;
    state = deepClone_ACU(checkpoint.data);
    normalizeLegacyDuplicateCheckpointState_ACU(state);
    replayStartMessageIndex = checkpointRef.messageIndex;
    if (options.updateRuntimeState !== false) replayCheckpointSchedule_ACU(checkpoint, checkpointRef.aiFloor);
  }

  const runtime: SqlReplayRuntime_ACU = {
    engine: new SqliteEngine(),
    syncBridge: null as unknown as SyncBridge,
    loaded: false,
    mode: 'js_materialized',
  };
  const compatibilityRepairs: TableReplayCompatibilityRepairV2_ACU[] = [];
  let headerOnlyTemplate: TableDataObject_ACU | null | undefined;
  let headerOnlyTemplateFingerprint = '';
  runtime.syncBridge = new SyncBridge(runtime.engine);
  const metrics = createReplayMetrics_ACU();
  const captureBoundarySet = new Set<number>(
    options.updateRuntimeState === false
      ? (Array.isArray(options.captureBoundaries) ? options.captureBoundaries : [])
      : [],
  );
  const capturedBoundaries = options.captureSink
    ?? new Map<number, TableReplayResultV2_ACU>();

  try {
    const aliasContext = createReplayAliasContext_ACU(metrics);
    aliasContext.enabled = options.enableAliasContext !== false;
    headerOnlyTemplate = resolveHeaderOnlyTemplateSnapshot_ACU(chat, isolationKey);
    if (headerOnlyTemplate) headerOnlyTemplateFingerprint = getTableDataFingerprint_ACU(headerOnlyTemplate);
    const identity = createReplayIdentityMergeContext_ACU(headerOnlyTemplate);
    const throwIfReplayAborted_ACU = (): void => {
      if (options.updateRuntimeState === false && options.signal?.aborted) {
        throw new V2ReplayAbortedError_ACU();
      }
    };
    const yieldBudgetMs = options.updateRuntimeState === false
      ? (Number(options.yieldBudgetMs) > 0 ? Number(options.yieldBudgetMs) : 0)
      : 0;
    let lastYieldAt = Date.now();
    const yieldIfBudgetExceeded_ACU = async (): Promise<void> => {
      if (yieldBudgetMs <= 0) return;
      const now = Date.now();
      if (now - lastYieldAt < yieldBudgetMs) return;
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      lastYieldAt = Date.now();
      metrics.yieldCount += 1;
    };
    for (const ref of frameRefs) {
      if (ref.messageIndex < replayStartMessageIndex) continue;
      throwIfReplayAborted_ACU();
      await yieldIfBudgetExceeded_ACU();
      metrics.frameCount += 1;
      const frameArtifactsAfterCutoff = !transitionRef
        || isFrameArtifactAfterSpv79TransitionCutoff_ACU(ref.messageIndex, transitionRef.checkpoint);
      const checkpoints = frameArtifactsAfterCutoff
        ? getValidatedSheetCheckpoints_ACU(ref.frame, ref.messageIndex) : [];
      const introductions = getValidatedTimelineCheckpointsForFrame_ACU(checkpoints);
      const isAnchorFrame = replacementAnchorCursor?.messageIndex === ref.messageIndex;
      await applySheetCheckpointsForReplay_ACU(
        state,
        checkpoints.filter(checkpoint => checkpoint.timeline === undefined && !isAnchorFrame),
        runtime,
        metrics,
        aliasContext,
        identity,
      );
      const entries = getReplayOrderedFrameLogEntries_ACU(ref.frame);
      metrics.logEntryCount += entries.length;
      const pendingIntroductions = isAnchorFrame
        ? introductions.filter(checkpoint => checkpoint.timeline!.afterSeq > replacementAnchorCursor!.seq)
        : [...introductions];
      const applyDueIntroductions = async (nextSeq: number): Promise<void> => {
        const due = pendingIntroductions.filter(checkpoint => checkpoint.timeline!.afterSeq < nextSeq);
        if (due.length === 0) return;
        await applySheetCheckpointsForReplay_ACU(state, due, runtime, metrics, aliasContext, identity);
        for (const checkpoint of due) {
          if (options.updateRuntimeState !== false) {
            replayEventForState_ACU(checkpoint.event, ref.aiFloor);
          }
          pendingIntroductions.splice(pendingIntroductions.indexOf(checkpoint), 1);
        }
      };
      const notifyEntryApplied_ACU = async (appliedEntry: TableMutationLogEntryV2_ACU): Promise<void> => {
        if (typeof options.onEntryApplied !== 'function') return;
        await options.onEntryApplied({
          messageIndex: ref.messageIndex,
          aiFloor: ref.aiFloor,
          entry: appliedEntry,
          readSheet: async (sheetKey: string) => {
            const key = String(sheetKey || '').trim();
            if (!key.startsWith('sheet_')) return null;
            await materializeSqlRuntimeToState_ACU(runtime, state, { metrics });
            const resolved = redirectReplaySheetKey_ACU(identity, key);
            const sheet = (state as Record<string, unknown>)[resolved] ?? (state as Record<string, unknown>)[key];
            if (!sheet || typeof sheet !== 'object' || Array.isArray(sheet)) return null;
            return deepClone_ACU(sheet as Sheet_ACU);
          },
        });
      };
      for (const entry of entries) {
        if (isAnchorFrame && entry.seq < replacementAnchorCursor!.seq) continue;
        throwIfReplayAborted_ACU();
        await yieldIfBudgetExceeded_ACU();
        try {
          await applyDueIntroductions(entry.seq);
          let appliedAnyOperation = false;
          if (Array.isArray(entry.operations) && entry.operations.length > 0) {
            metrics.operationCount += entry.operations.length;
            for (const [operationIndex, operation] of entry.operations.entries()) {
              if (transitionRef && !isAfterSpv79TransitionCutoff_ACU(
                ref.messageIndex,
                entry.seq,
                operationIndex,
                transitionRef.checkpoint,
              )) continue;
              if (isAnchorFrame
                && entry.seq === replacementAnchorCursor!.seq
                && operationIndex <= replacementAnchorCursor!.operationIndex) {
                continue;
              }
              try {
                if (shouldSkipDormantSqlSheetBatchForReplay_ACU(state, operation, identity, headerOnlyTemplate)) {
                  const skippedSheetKey = String((operation as { sheetKey?: unknown }).sheetKey ?? '');
                  logWarn_ACU(`[V2 Replay] 跳过休眠表的历史 SQL 写入：sheetKey=${skippedSheetKey}, messageIndex=${ref.messageIndex}, seq=${entry.seq}, operationIndex=${operationIndex}。`);
                  continue;
                }
                if (options.compatibilityMode !== 'disabled'
                  && operation?.kind === 'sql_sheet_batch'
                  && typeof operation.sheetKey === 'string'
                  && operation.sheetKey.startsWith('sheet_')
                  && !Object.prototype.hasOwnProperty.call(state, redirectReplaySheetKey_ACU(identity, operation.sheetKey))) {
                  const templateSheet = headerOnlyTemplate?.[operation.sheetKey];
                  if (templateSheet && typeof templateSheet === 'object' && !Array.isArray(templateSheet)) {
                    await materializeSqlRuntimeToState_ACU(runtime, state);
                    const candidate = deepClone_ACU(state);
                    candidate[operation.sheetKey] = deepClone_ACU(templateSheet) as Sheet_ACU;
                    normalizeHistoricalReplayState_ACU(candidate, 'temporary sheet anchor');
                    replaceState_ACU(state, candidate);
                    if (aliasContext.enabled) invalidateReplayAliasContext_ACU(aliasContext);
                    compatibilityRepairs.push({
                      kind: 'temporary_sheet_anchor',
                      severity: 'provisional',
                      sheetKey: operation.sheetKey,
                      messageIndex: ref.messageIndex,
                      seq: entry.seq,
                      operationIndex,
                      templateFingerprint: headerOnlyTemplateFingerprint,
                      reason: 'missing_at_operation',
                    });
                    logWarn_ACU(`[V2 Replay] operation 执行点缺少目标表，已从当前聊天模板临时补锚：sheetKey=${operation.sheetKey}, messageIndex=${ref.messageIndex}, seq=${entry.seq}, operationIndex=${operationIndex}。该状态需要由 recovery 或 compaction 固化。`);
                  }
                }
                await applyTableOperationV2_ACU(
                  state,
                  operation,
                  runtime,
                  headerOnlyTemplate,
                  metrics,
                  aliasContext,
                  identity,
                );
                appliedAnyOperation = true;
              } catch (error) {
                const message = redactReplaySqlFailureMessage_ACU(error instanceof Error ? error.message : String(error));
                throw new Error(
                  `[V2 Replay] operation failed: messageIndex=${ref.messageIndex}, seq=${entry.seq}, operationIndex=${operationIndex}, kind=${String((operation as any)?.kind || 'unknown')}: ${message}`,
                );
              }
            }
          } else {
            if (transitionRef && !isEntryAfterSpv79TransitionCutoff_ACU(
              ref.messageIndex, entry.seq, transitionRef.checkpoint,
            )) continue;
            await materializeSqlRuntimeToState_ACU(runtime, state, { metrics });
            const invalidatesAliasContext = (entry.patches || []).some(patchInvalidatesReplayAliasContext_ACU);
            if (invalidatesAliasContext) {
              if (aliasContext.enabled) invalidateReplayAliasContext_ACU(aliasContext);
              else if (metrics) metrics.aliasInvalidateCount += 1;
            }
            const candidate = deepClone_ACU(state);
            for (const patch of entry.patches || []) {
              applyTablePatchV2_ACU(candidate, patch);
            }
            normalizeHistoricalReplayState_ACU(candidate, 'legacy patches');
            replaceState_ACU(state, candidate);
          }
          const shouldReplayEntryEvent = !transitionRef || isEntryAfterSpv79TransitionCutoff_ACU(
            ref.messageIndex, entry.seq, transitionRef.checkpoint,
          );
          if (shouldReplayEntryEvent && options.updateRuntimeState !== false) {
            replayEventForState_ACU(entry, ref.aiFloor);
          }
          if (shouldReplayEntryEvent || appliedAnyOperation) {
            await notifyEntryApplied_ACU(entry);
          }
        } catch (error) {
          logError_ACU(`[V2 Replay] 应用日志失败: messageIndex=${ref.messageIndex}, seq=${entry.seq}`, error);
          throw error;
        }
      }
      await applyDueIntroductions(Number.POSITIVE_INFINITY);
      if (captureBoundarySet.size > 0 && captureBoundarySet.has(ref.messageIndex)) {
        if (options.updateRuntimeState !== false) {
          throw new Error('[V2 Replay] captureBoundaries 仅在 updateRuntimeState:false 的只读路径下允许。');
        }
        await materializeSqlRuntimeToState_ACU(runtime, state, { metrics });
        const snapshotBaseKind = baseKind;
        const snapshotRepairs = compatibilityRepairs.length > 0 ? [...compatibilityRepairs] : undefined;
        capturedBoundaries.set(ref.messageIndex, {
          data: deepClone_ACU(state),
          baseKind: snapshotBaseKind,
          metrics: { ...metrics },
          capturedBoundary: ref.messageIndex,
          ...(snapshotRepairs ? { compatibilityRepairs: snapshotRepairs } : {}),
          ...(snapshotRepairs ? { requiresCheckpointConvergence: true } : {}),
          ...(identity.merges.length > 0 ? { identityMerges: identity.merges.map(remap => ({ ...remap })) } : {}),
        });
        captureBoundarySet.delete(ref.messageIndex);
      }
    }

    await materializeSqlRuntimeToState_ACU(runtime, state, { metrics });
    return {
      data: state,
      baseKind,
      metrics,
      ...(compatibilityRepairs.length > 0 ? { compatibilityRepairs } : {}),
      ...(compatibilityRepairs.length > 0 ? { requiresCheckpointConvergence: true } : {}),
      ...(identity.merges.length > 0 ? { identityMerges: identity.merges } : {}),
    };
  } finally {
    disposeSqlReplayRuntime_ACU(runtime);
  }
}

function applyScheduleSummaryBestEffort_ACU(
  chat: any[],
  isolationKey: string,
  maxMessageIndex?: number,
): void {
  try {
    const summary = collectScheduleSummaryFromFramesV2_ACU(chat, isolationKey, { maxMessageIndex });
    for (const [sheetKey, state] of Object.entries(summary)) {
      if (state.lastFilledAiFloor === undefined) continue;
      if (!independentTableStates_ACU[sheetKey]) independentTableStates_ACU[sheetKey] = {};
      independentTableStates_ACU[sheetKey].lastUpdatedAiFloor = state.lastFilledAiFloor;
    }
  } catch (error) {
    logWarn_ACU(
      `[V2 Compat Replay] 兼容读取后 schedule 汇总应用失败（不影响表格数据可用）：`
      + `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function recoverWithLegacyTolerantReplay_ACU(
  chat: any[],
  isolationKey: string,
  options: LoadTableStateFromFramesV2Options_ACU,
  originalError: unknown,
): Promise<TableReplayResultV2_ACU> {
  if (originalError instanceof V2ReplayAbortedError_ACU) throw originalError;
  if (options.compatibilityMode === 'disabled') throw originalError;
  const originalMessage = redactReplaySqlFailureMessage_ACU(originalError instanceof Error ? originalError.message : String(originalError));
  let tolerant: LegacyTolerantReplayResult_ACU;
  try {
    tolerant = await replayWithLegacyTolerances_ACU(chat, isolationKey, {
      maxMessageIndex: options.maxMessageIndex,
    });
  } catch (tolerantError) {
    logError_ACU(
      `[V2 Compat Replay] Tier-1 兼容回放也失败，保留原始错误。兼容回放错误：`
      + `${redactReplaySqlFailureMessage_ACU(tolerantError instanceof Error ? tolerantError.message : String(tolerantError))}`,
    );
    throw originalError;
  }
  const toleranceSummary = summarizeLegacyToleranceReport_ACU(tolerant.toleranceReport);
  logWarn_ACU(
    `[V2 Compat Replay] 严格回放失败，已按 spv7.9 兼容语义读出可用数据。`
    + `原错误=${originalMessage}；容忍项=${toleranceSummary.join(', ')}。`,
  );
  if (options.updateRuntimeState !== false) {
    applyScheduleSummaryBestEffort_ACU(chat, isolationKey, options.maxMessageIndex);
  }
  if (chat === getChatArray_ACU() && options.backgroundFixation !== 'skip') {
    scheduleCompatTransitionFixation_ACU(chat, isolationKey);
  }
  let resultData = tolerant.data;
  try {
    const deduped = dedupeCompatTransitionRowIdentities_ACU(tolerant.data).data;
    const normalization = normalizeCanonicalTableRows_ACU(deduped);
    if (normalization.errors.length === 0 && normalization.removedRows.length === 0) {
      resultData = deduped;
    }
  } catch (dedupeError) {
    logWarn_ACU(
      `[V2 Compat Replay] 兼容结果行身份去重失败，按原始兼容结果返回：`
      + `${dedupeError instanceof Error ? dedupeError.message : String(dedupeError)}`,
    );
  }
  return {
    data: resultData,
    baseKind: 'compat_tolerant_replay',
    // 宽容回放的结果可供读取，写入前须先固化为可以严格回放的检查点。
    requiresCheckpointConvergence: true,
    legacyToleranceDiagnosis: {
      tolerances: toleranceSummary,
      strictError: originalMessage,
      identityRemaps: tolerant.toleranceReport.identityRemaps.map(remap => ({ ...remap })),
    },
    metrics: createReplayMetrics_ACU(),
  };
}

export async function loadTableStateFromFramesV2Detailed_ACU(
  chatArg?: any[],
  isolationKeyArg?: string,
  options: LoadTableStateFromFramesV2Options_ACU = {},
): Promise<TableReplayResultV2_ACU | null> {
  if (typeof options.onEntryApplied === 'function' && options.updateRuntimeState !== false) {
    throw new Error('[V2 Replay] onEntryApplied 仅在 updateRuntimeState:false 的只读路径下允许。');
  }
  const chat = chatArg || getChatArray_ACU();
  const isolationKey = isolationKeyArg ?? getCurrentIsolationKey_ACU();
  const evidence = options.replayEvidence;
  const captureMode = (Array.isArray(options.captureBoundaries) && options.captureBoundaries.length > 0)
    || typeof options.onEntryApplied === 'function';
  const trackEvidence = !!evidence && !options.updateRuntimeState && !captureMode;
  const evidenceTemplate = trackEvidence ? resolveHeaderOnlyTemplateSnapshot_ACU(chat, isolationKey) : null;
  const currentStructureMappingDigest = evidenceTemplate ? getTableDataFingerprint_ACU(evidenceTemplate) : '';
  const currentHeadRevisionDigest = trackEvidence ? computeReplayHeadRevisionDigest_ACU(chat, isolationKey) : '';
  const currentReplayOptionsFingerprint = trackEvidence ? buildReplayOptionsFingerprint_ACU(options) : '';
  const evidenceReusable = trackEvidence && validateV2ReplayEvidenceFresh_ACU(
      evidence, chat, isolationKey,
      { maxMessageIndex: options.maxMessageIndex },
      currentHeadRevisionDigest,
      currentStructureMappingDigest,
      currentReplayOptionsFingerprint,
    );
  if (evidence && evidenceReusable) {
    const data = deepClone_ACU(evidence.data);
    const reuseMetrics = createReplayMetrics_ACU();
    reuseMetrics.replayReuseCount = 1;
    startRuntimePerformanceSpan_ACU('v2-replay', {
      runId: options.performanceRunId,
      parentSpanId: options.performanceParentSpanId,
      settings: settings_ACU,
      metrics: {
        messageCount: Array.isArray(chat) ? chat.length : 0,
        maxMessageIndex: options.maxMessageIndex ?? -1,
      },
    }).end({
      success: true,
      baseKind: evidence.baseKind,
      sheetCount: Object.keys(data || {}).filter(key => key.startsWith('sheet_')).length,
      replayReuseCount: 1,
      replayReuseFallbackCount: 0,
    });
    return {
      data,
      baseKind: evidence.baseKind,
      metrics: reuseMetrics,
    };
  }

  const inflightKey = buildInflightReplayKey_ACU(chat, isolationKey, options);
  if (inflightKey) {
    const existing = inflightV2Replays_ACU.get(inflightKey);
    if (existing) {
      const shared = await existing;
      if (!shared) return null;
      const sharedMetrics = createReplayMetrics_ACU();
      sharedMetrics.replayShareCount = 1;
      startRuntimePerformanceSpan_ACU('v2-replay', {
        runId: options.performanceRunId,
        parentSpanId: options.performanceParentSpanId,
        settings: settings_ACU,
        metrics: {
          messageCount: Array.isArray(chat) ? chat.length : 0,
          maxMessageIndex: options.maxMessageIndex ?? -1,
        },
      }).end({
        success: true,
        baseKind: shared.baseKind,
        sheetCount: Object.keys(shared.data || {}).filter(key => key.startsWith('sheet_')).length,
        replayShareCount: 1,
      });
      const { metrics: _starterMetrics, ...sharedResult } = shared;
      return { ...deepClone_ACU(sharedResult), metrics: sharedMetrics };
    }
  }

  const performanceSpan = startRuntimePerformanceSpan_ACU('v2-replay', {
    runId: options.performanceRunId,
    parentSpanId: options.performanceParentSpanId,
    settings: settings_ACU,
    metrics: {
      messageCount: Array.isArray(chat) ? chat.length : 0,
      maxMessageIndex: options.maxMessageIndex ?? -1,
    },
  });
  try {
    const inflightStarted = inflightKey
      ? (() => {
        const sharedPromise = (async (): Promise<TableReplayResultV2_ACU | null> => {
          try {
            return await loadTableStateFromFramesV2DetailedCore_ACU(chatArg, isolationKeyArg, options);
          } catch (error) {
            return await recoverWithLegacyTolerantReplay_ACU(chat, isolationKey, options, error);
          } finally {
            inflightV2Replays_ACU.delete(inflightKey);
          }
        })();
        inflightV2Replays_ACU.set(inflightKey, sharedPromise);
        return sharedPromise;
      })()
      : null;
    const result = inflightStarted
      ? await inflightStarted
      : await loadTableStateFromFramesV2DetailedCore_ACU(chatArg, isolationKeyArg, options);
    if (evidence && !evidenceReusable && result?.metrics) {
      result.metrics.replayReuseFallbackCount = 1;
    }
    performanceSpan.end({
      success: result !== null,
      baseKind: result?.baseKind || 'none',
      sheetCount: result?.data
        ? Object.keys(result.data).filter(key => key.startsWith('sheet_')).length
        : 0,
      ...(result?.metrics ? {
        frameCount: result.metrics.frameCount,
        logEntryCount: result.metrics.logEntryCount,
        operationCount: result.metrics.operationCount,
        sqlOperationCount: result.metrics.sqlOperationCount,
        columnRebindCount: result.metrics.columnRebindCount,
        tableAliasBuildCount: result.metrics.tableAliasBuildCount,
        columnAliasBuildCount: result.metrics.columnAliasBuildCount,
        aliasInvalidateCount: result.metrics.aliasInvalidateCount,
        aliasCacheHitCount: result.metrics.aliasCacheHitCount,
        sqliteHydrateCount: result.metrics.sqliteHydrateCount,
        sqliteMaterializeCount: result.metrics.sqliteMaterializeCount,
        replayReuseCount: result.metrics.replayReuseCount,
        replayReuseFallbackCount: result.metrics.replayReuseFallbackCount,
        yieldCount: result.metrics.yieldCount,
      } : {}),
    });
    if (evidence && trackEvidence
      && result
      && result.baseKind === 'full_checkpoint'
      && !result.compatibilityRepairs?.length
      && !result.requiresCheckpointConvergence) {
      evidence.data = deepClone_ACU(result.data);
      evidence.chatIdentity = chat;
      evidence.isolationKey = isolationKey;
      evidence.maxMessageIndex = options.maxMessageIndex;
      evidence.baseKind = result.baseKind;
      evidence.compatibilityRepairs = null;
      evidence.requiresCheckpointConvergence = false;
      evidence.headRevisionDigest = currentHeadRevisionDigest;
      evidence.structureMappingDigest = currentStructureMappingDigest;
      evidence.replayOptionsFingerprint = currentReplayOptionsFingerprint;
      evidence.createdAt = Date.now();
    }
    return result;
  } catch (error) {
    if (!inflightKey) {
      try {
        const recovered = await recoverWithLegacyTolerantReplay_ACU(chat, isolationKey, options, error);
        performanceSpan.end({ success: true, baseKind: recovered.baseKind, recoveredWithLegacyTolerances: true });
        return recovered;
      } catch (finalError) {
        performanceSpan.end({ success: false, recoveredWithLegacyTolerances: false });
        throw finalError;
      }
    }
    performanceSpan.end({ success: false });
    throw error;
  }
}

export interface LoadTableStatesAtBoundariesBatchOptions_ACU {
  inheritFramelessBoundaries?: boolean;
}

export async function loadTableStatesAtBoundariesFromFramesV2Detailed_ACU(
  chatArg: any[] | null | undefined,
  isolationKeyArg: string,
  boundaries: readonly number[],
  options: Omit<LoadTableStateFromFramesV2Options_ACU, 'captureBoundaries' | 'maxMessageIndex'> = {},
  batchOptions: LoadTableStatesAtBoundariesBatchOptions_ACU = {},
): Promise<Map<number, TableReplayResultV2_ACU>> {
  const chat = chatArg || getChatArray_ACU();
  if (!Array.isArray(chat) || chat.length === 0) return new Map();
  if (options.updateRuntimeState !== false) {
    throw new Error('[V2 Replay] loadTableStatesAtBoundariesFromFramesV2Detailed_ACU 仅支持 updateRuntimeState:false 只读路径。');
  }
  if (!Array.isArray(boundaries) || boundaries.length === 0) return new Map();

  const isolationKey = isolationKeyArg ?? getCurrentIsolationKey_ACU();
  const sortedBoundaries = [...boundaries].sort((left, right) => left - right);
  const lastBoundary = sortedBoundaries[sortedBoundaries.length - 1];
  // 只看请求上界以内的历史。后续检查点或损坏记录不应影响更早的快照。
  const frameRefs = getV2FrameRefs_ACU(chat, isolationKey, lastBoundary);
  const captureTargetOf = new Map<number, number>();
  let frameIndex = 0;
  let latestRoot: number | undefined;
  let sharedRoot: number | undefined;
  let allShareRoot = true;
  for (const boundary of sortedBoundaries) {
    while (frameIndex < frameRefs.length && frameRefs[frameIndex].messageIndex <= boundary) {
      const { messageIndex, frame } = frameRefs[frameIndex++];
      if (frame.checkpoint?.kind === 'full') latestRoot = messageIndex;
    }
    const latestFrame = frameRefs[frameIndex - 1]?.messageIndex;
    if (latestFrame === undefined || latestRoot === undefined || (sharedRoot !== undefined && latestRoot !== sharedRoot)
      || (latestFrame !== boundary && batchOptions.inheritFramelessBoundaries !== true)) {
      allShareRoot = false;
      break;
    }
    sharedRoot = latestRoot;
    captureTargetOf.set(boundary, latestFrame);
  }

  if (allShareRoot) {
    const captureBoundaries = [...new Set(captureTargetOf.values())];
    const captureSink = new Map<number, TableReplayResultV2_ACU>();
    const result = await loadTableStateFromFramesV2Detailed_ACU(chat, isolationKey, {
      ...options,
      updateRuntimeState: false,
      maxMessageIndex: lastBoundary,
      captureBoundaries,
      captureSink,
    });
    if (!result || result.baseKind !== 'full_checkpoint') {
      throw new Error('[V2 Replay] 多 boundary 前向捕获未建立正式 full checkpoint 基底。');
    }
    const complete = captureBoundaries.every(boundary => {
      const snapshot = captureSink.get(boundary);
      return snapshot?.baseKind === 'full_checkpoint'
        && !snapshot.compatibilityRepairs?.length
        && !snapshot.requiresCheckpointConvergence;
    });
    if (complete) {
      const results = new Map<number, TableReplayResultV2_ACU>();
      for (const boundary of sortedBoundaries) {
        const target = captureTargetOf.get(boundary)!;
        const snapshot = captureSink.get(target)!;
        results.set(boundary, target === boundary ? snapshot : { ...snapshot, capturedBoundary: boundary });
      }
      return results;
    }
  }

  const results = new Map<number, TableReplayResultV2_ACU>();
  for (const boundary of sortedBoundaries) {
    const replay = await loadTableStateFromFramesV2Detailed_ACU(chat, isolationKey, {
      ...options,
      updateRuntimeState: false,
      maxMessageIndex: boundary,
    });
    if (!replay || replay.baseKind !== 'full_checkpoint') {
      throw new Error(`[V2 Replay] 多 boundary 回退 replay 未建立正式基底：boundary=${boundary}。`);
    }
    if (replay.compatibilityRepairs?.length || replay.requiresCheckpointConvergence) {
      throw new Error(`[V2 Replay] 多 boundary 回退 replay 依赖兼容修复：boundary=${boundary}。`);
    }
    results.set(boundary, { ...replay, capturedBoundary: boundary });
  }
  return results;
}


export async function loadTableStateFromFramesV2_ACU(
  chatArg?: any[],
  isolationKeyArg?: string,
  options: LoadTableStateFromFramesV2Options_ACU = {},
): Promise<TableDataObject_ACU | null> {
  const result = await loadTableStateFromFramesV2Detailed_ACU(chatArg, isolationKeyArg, options);
  return result?.data ?? null;
}

export interface LegacyTolerantReplayResult_ACU {
  data: TableDataObject_ACU;
  cutoff: { messageIndex: number; seq: number; operationIndex: number };
  toleranceReport: LegacyToleranceReport_ACU;
}

function getLegacyTolerantOrderedEntries_ACU(
  frame: TableStorageFrameV2_ACU,
  report: LegacyToleranceReport_ACU,
): TableMutationLogEntryV2_ACU[] {
  const rawEntries = frame.logEntries;
  if (rawEntries === undefined) return [];
  const list = Array.isArray(rawEntries)
    ? rawEntries
    : (rawEntries && typeof rawEntries === 'object' ? [rawEntries] : null);
  if (!list) throw new Error('logEntries 必须是数组或旧版单条日志对象');
  const allHaveSeq = list.every(entry => Number.isInteger((entry as any)?.seq) && (entry as any).seq >= 0);
  if (!allHaveSeq) return getReplayOrderedFrameLogEntries_ACU(frame, { warnOnRepair: false });
  const sorted = [...list].sort((left, right) => (left as any).seq - (right as any).seq);
  if (sorted.some((entry, index) => entry !== list[index])) {
    report.outOfOrderSeqSorted += 1;
    logWarn_ACU(`[V2 Compat Replay] 帧内 logEntries seq 乱序，已按 spv7.9 语义排序回放：entries=${list.length}。`);
  }
  return sorted as TableMutationLogEntryV2_ACU[];
}

export async function replayWithLegacyTolerances_ACU(
  chatArg: any[] | null | undefined,
  isolationKey: string,
  options: { maxMessageIndex?: number } = {},
): Promise<LegacyTolerantReplayResult_ACU> {
  const chat = Array.isArray(chatArg) ? chatArg : [];
  const toleranceReport = createLegacyToleranceReport_ACU();
  const frameRefs = getV2FrameRefs_ACU(chat, isolationKey, options.maxMessageIndex);
  if (frameRefs.length === 0) throw new Error('SPv7.9 兼容回放缺少 V2 storage frame。');

  const baseIndex = findLastFullCheckpointFrameIndex_ACU(frameRefs);
  if (baseIndex < 0) throw new Error('SPv7.9 兼容回放缺少 full checkpoint 基底。');
  const baseRef = frameRefs[baseIndex];
  const checkpoint = baseRef.frame.checkpoint;
  if (!checkpoint || checkpoint.kind !== 'full') throw new Error('SPv7.9 兼容回放基底不是有效 full checkpoint。');
  const baseData = checkpoint.data as unknown;
  const baseDataIsPlainObject = !!baseData && typeof baseData === 'object' && !Array.isArray(baseData);
  const baseDataHasTableShape = baseDataIsPlainObject
    && Object.keys(baseData as Record<string, unknown>).some(key => key.startsWith('sheet_') || key === 'mate');
  if (!baseDataHasTableShape) throw new Error('SPv7.9 兼容回放基底 full checkpoint data 结构非法（非表数据对象）。');

  let headerOnlyTemplate: TableDataObject_ACU | null = null;
  try {
    headerOnlyTemplate = resolveHeaderOnlyTemplateSnapshot_ACU(chat, isolationKey);
  } catch (_) {
    headerOnlyTemplate = null;
  }
  const preferredKeys = headerOnlyTemplate
    ? Object.keys(headerOnlyTemplate).filter(key => key.startsWith('sheet_'))
    : null;
  const state = deepClone_ACU(checkpoint.data);
  const mergeIdentities = (stage: string): void => {
    const merge = mergeLegacySheetIdentities_ACU(state, preferredKeys);
    if (merge.remaps.length === 0) return;
    toleranceReport.identityRemaps.push(...merge.remaps);
    logWarn_ACU(
      `[V2 Compat Replay] 两代 sheetKey 身份归并（${stage}）：`
      + merge.remaps.map(remap => `${remap.fromKey}→${remap.toKey}（覆盖 ${remap.overriddenRows} 行、并入 ${remap.appendedRows} 行）`).join('；')
      + '。原 storage frame 未修改。',
    );
  };
  mergeIdentities('base');

  let cutoff = { messageIndex: baseRef.messageIndex, seq: 0, operationIndex: -1 };
  for (let frameIndex = baseIndex; frameIndex < frameRefs.length; frameIndex += 1) {
    const ref = frameRefs[frameIndex];
    const checkpoints = getValidatedSheetCheckpoints_ACU(ref.frame, ref.messageIndex);
    for (const sheetCheckpoint of checkpoints.filter(item => item.timeline === undefined)) {
      state[sheetCheckpoint.sheetKey] = deepClone_ACU(sheetCheckpoint.data);
    }
    mergeIdentities(`sheet checkpoints@${ref.messageIndex}`);
    const entries = getLegacyTolerantOrderedEntries_ACU(ref.frame, toleranceReport);
    const pendingTimelineCheckpoints = checkpoints.filter(item => item.timeline !== undefined);
    const applyDueTimelineCheckpoints = (nextSeq: number): void => {
      const due = pendingTimelineCheckpoints.filter(item => item.timeline!.afterSeq < nextSeq);
      for (const sheetCheckpoint of due) {
        if (sheetCheckpoint.timeline?.kind === 'sheet_hide') delete state[sheetCheckpoint.sheetKey];
        else state[sheetCheckpoint.sheetKey] = deepClone_ACU(sheetCheckpoint.data);
        pendingTimelineCheckpoints.splice(pendingTimelineCheckpoints.indexOf(sheetCheckpoint), 1);
      }
      if (due.length > 0) mergeIdentities(`timeline checkpoints@${nextSeq}`);
    };
    for (const entry of entries) {
      applyDueTimelineCheckpoints(entry.seq);
      if (Array.isArray(entry.operations) && entry.operations.length > 0) {
        for (const [operationIndex, operation] of entry.operations.entries()) {
          mergeIdentities(`operation@${ref.messageIndex}/${entry.seq}/${operationIndex}`);
          await applyTableOperationV2Core_ACU(state, operation, undefined, headerOnlyTemplate ?? undefined, {
            legacyDuplicateRowIds: true,
            legacyTolerances: toleranceReport,
          });
          cutoff = { messageIndex: ref.messageIndex, seq: entry.seq, operationIndex };
        }
      } else {
        for (const [operationIndex, patch] of (entry.patches || []).entries()) {
          applyTablePatchLegacyDuplicateRowIds_ACU(state, patch, toleranceReport);
          cutoff = { messageIndex: ref.messageIndex, seq: entry.seq, operationIndex };
        }
        if (!entry.patches?.length) cutoff = { messageIndex: ref.messageIndex, seq: entry.seq, operationIndex: -1 };
      }
    }
    applyDueTimelineCheckpoints(Number.POSITIVE_INFINITY);
  }
  mergeIdentities('final');
  return { data: state, cutoff, toleranceReport };
}

export async function replaySpv79DuplicateRowIdHistory_ACU(
  chatArg: any[] | null | undefined,
  isolationKey: string,
): Promise<{ data: TableDataObject_ACU; cutoff: { messageIndex: number; seq: number; operationIndex: number } }> {
  const result = await replayWithLegacyTolerances_ACU(chatArg, isolationKey);
  return { data: result.data, cutoff: result.cutoff };
}

export async function createCompatTransitionCheckpointFromTolerantReplay_ACU(
  chat: any[],
  isolationKey: string,
): Promise<boolean> {
  const targetMessageIndex = (() => {
    for (let index = chat.length - 1; index >= 0; index -= 1) {
      if (isAiFloor_ACU(chat[index])) return index;
    }
    return -1;
  })();
  if (targetMessageIndex < 0) {
    logWarn_ACU('[V2 Compat Replay] 放弃固化兼容过渡根：缺少可写入的 AI 楼层。数据仍按兼容读取结果可用。');
    notifyCompatFixationAbandoned_ACU(isolationKey, 'no_writable_floor', '兼容过渡根未固化：当前聊天没有可写入的 AI 楼层，数据仍按兼容读取结果可用。');
    return false;
  }

  const chatShapeAtPlan = `${chat.length}|${computeReplayHeadRevisionDigest_ACU(chat, isolationKey)}`;
  const tolerant = await replayWithLegacyTolerances_ACU(chat, isolationKey);
  if (tolerant.toleranceReport.identityRemaps.length > 0) {
    const remapSummary = tolerant.toleranceReport.identityRemaps
      .map(remap => `${remap.fromKey}→${remap.toKey}（覆盖 ${remap.overriddenRows} 行、并入 ${remap.appendedRows} 行）`)
      .join('；');
    logWarn_ACU(
      `[V2 Compat Replay] 放弃固化兼容过渡根：兼容结果含 sheetKey 身份归并（${remapSummary}），`
      + '按 key 优先级的归并不能作为持久权威根，且当前版本没有身份归一化自助修复入口；'
      + '可到「数据管理」→「备份与恢复」→「历史恢复诊断」点「诊断」查看状态，并导出原始 frame 备份反馈。数据仍按兼容读取结果可用。',
    );
    notifyCompatFixationAbandoned_ACU(isolationKey, 'identity_remaps', `兼容过渡根未固化：本聊天表格历史含 sheetKey 身份归并（${remapSummary}），自动固化已跳过，数据仍可读。当前版本无法自助修复身份归并，请到「数据管理」的「历史恢复诊断」查看，并导出原始 frame 备份反馈。`);
    return false;
  }
  const existing = findLatestTransitionCheckpoint_ACU(chat, isolationKey);
  if (existing && compareTransitionCutoffs_ACU(existing.checkpoint.cutoff, tolerant.cutoff) >= 0) {
    return false;
  }
  const data = dedupeCompatTransitionRowIdentities_ACU(tolerant.data).data;
  const normalization = normalizeCanonicalTableRows_ACU(data);
  const issues = [...normalization.errors, ...normalization.removedRows];
  if (issues.length > 0) {
    logWarn_ACU(
      `[V2 Compat Replay] 放弃固化兼容过渡根：去重结果不满足 canonical 行身份契约：`
      + `${formatCanonicalRowIssues_ACU(issues)}。数据仍按兼容读取结果可用，下次加载将继续走兼容回放。`,
    );
    notifyCompatFixationAbandoned_ACU(isolationKey, 'canonical_failed', '兼容过渡根未固化：去重结果不满足行身份契约，自动固化已跳过，数据仍可读，下次加载将继续走兼容回放。');
    return false;
  }
  let scheduleSummary: TableScheduleSummaryV2_ACU | undefined;
  try {
    scheduleSummary = collectScheduleSummaryFromFramesV2_ACU(chat, isolationKey);
  } catch (_) {
    scheduleSummary = undefined;
  }
  const tolerances = summarizeLegacyToleranceReport_ACU(tolerant.toleranceReport);

  let abandonedForChatChange = false;
  await runTableWriteTransaction_ACU({
    source: 'system_cleanup',
    reason: 'createCompatTransitionCheckpointFromTolerantReplay',
    isolationKey,
    writeSet: [{ kind: 'all' }],
    maintenanceMode: 'exclusive',
    workingDataMode: 'none',
  }, async ctx => ctx.runCommit(async () => {
    if (getChatArray_ACU() !== chat
      || `${chat.length}|${computeReplayHeadRevisionDigest_ACU(chat, isolationKey)}` !== chatShapeAtPlan) {
      abandonedForChatChange = true;
      return;
    }
    const target = chat[targetMessageIndex];
    if (!target || target.is_user) throw new Error('兼容过渡 checkpoint 的目标 AI 楼层在提交前已变化。');
    const latest = findLatestTransitionCheckpoint_ACU(chat, isolationKey);
    if (latest && compareTransitionCutoffs_ACU(latest.checkpoint.cutoff, tolerant.cutoff) >= 0) return;
    const hadIsolatedData = Object.prototype.hasOwnProperty.call(target, 'TavernDB_ACU_IsolatedData');
    const previousIsolatedData = target.TavernDB_ACU_IsolatedData;
    const hadIdentity = Object.prototype.hasOwnProperty.call(target, 'TavernDB_ACU_Identity');
    const previousIdentity = target.TavernDB_ACU_Identity;
    try {
      const isolatedData = previousIsolatedData && typeof previousIsolatedData === 'object' && !Array.isArray(previousIsolatedData)
        ? deepClone_ACU(previousIsolatedData)
        : {};
      const tagData = isolatedData[isolationKey] && typeof isolatedData[isolationKey] === 'object' && !Array.isArray(isolatedData[isolationKey])
        ? isolatedData[isolationKey]
        : {};
      tagData.compatTransitionCheckpoint = {
        version: 1,
        kind: 'compat_replay_transition',
        createdAt: Date.now(),
        data: deepClone_ACU(data),
        cutoff: tolerant.cutoff,
        ...(scheduleSummary === undefined ? {} : { scheduleSummary }),
        tolerances,
      };
      isolatedData[isolationKey] = tagData;
      target.TavernDB_ACU_IsolatedData = isolatedData;
      writeMessageIdentity_ACU(target, {
        enabled: settings_ACU.dataIsolationEnabled,
        code: settings_ACU.dataIsolationCode,
      });
      await saveChatToHostStrict_ACU();
    } catch (error) {
      if (hadIsolatedData) target.TavernDB_ACU_IsolatedData = previousIsolatedData;
      else delete target.TavernDB_ACU_IsolatedData;
      if (hadIdentity) target.TavernDB_ACU_Identity = previousIdentity;
      else delete target.TavernDB_ACU_Identity;
      throw error;
    }
  }));
  if (abandonedForChatChange) {
    logWarn_ACU('[V2 Compat Replay] 放弃固化兼容过渡根：计算期间聊天已变化（切换、删改楼层或有新写入），下次加载重试。数据仍按兼容读取结果可用。');
    return false;
  }
  logWarn_ACU(`[V2 Compat Replay] 已把兼容读取结果固化为过渡根：cutoff=${JSON.stringify(tolerant.cutoff)}, tolerances=${tolerances.join(', ')}。后续加载将走严格快路径。`);
  lastFixationAbandonToastKey_ACU = '';
  return true;
}

let lastFixationAbandonToastKey_ACU = '';

function notifyCompatFixationAbandoned_ACU(isolationKey: string, reason: string, text: string): void {
  try {
    const key = `${String(isolationKey ?? '')}\n${reason}`;
    if (key && key === lastFixationAbandonToastKey_ACU) return;
    lastFixationAbandonToastKey_ACU = key;
    showUiSurfaceToast_ACU({
      kind: 'warning',
      text,
      action: {
        label: '打开数据管理',
        onClick: async () => { await getUiSurface_ACU()?.openSettings?.(); },
      },
    });
  } catch (_) {}
}

const pendingCompatTransitionFixations_ACU = new Map<string, Promise<void>>();

function scheduleCompatTransitionFixation_ACU(chat: any[], isolationKey: string): void {
  if (pendingCompatTransitionFixations_ACU.has(isolationKey)) return;
  const task = (async () => {
    try {
      await createCompatTransitionCheckpointFromTolerantReplay_ACU(chat, isolationKey);
    } catch (error) {
      logWarn_ACU(
        `[V2 Compat Replay] 兼容过渡根固化失败（不影响当前数据使用，下次加载重试）：`
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      pendingCompatTransitionFixations_ACU.delete(isolationKey);
    }
  })();
  pendingCompatTransitionFixations_ACU.set(isolationKey, task);
}

export async function flushPendingCompatTransitionFixations_ACU(): Promise<void> {
  while (pendingCompatTransitionFixations_ACU.size > 0) {
    await Promise.all([...pendingCompatTransitionFixations_ACU.values()]);
  }
}

export async function validateCurrentChatTableRecovery_ACU(
  options: { chat?: any[]; isolationKey?: string } = {},
): Promise<
  | { success: true }
  | { success: false; error: string; diagnosticCode?: 'replay_requires_checkpoint_convergence'; affectedSheetKeys?: string[] }
> {
  const chat = options.chat || getChatArray_ACU();
  if (!Array.isArray(chat) || chat.length === 0) return { success: true };
  try {
    const replay = await loadTableStateFromFramesV2Detailed_ACU(
      chat,
      options.isolationKey ?? getCurrentIsolationKey_ACU(),
      { updateRuntimeState: false },
    );
    if (replay?.baseKind === 'compat_tolerant_replay') {
      return {
        success: false,
        diagnosticCode: 'replay_requires_checkpoint_convergence',
        error: `当前 V2 历史仅可经兼容宽容回放读出（严格回放失败：${replay.legacyToleranceDiagnosis?.strictError || '未知错误'}）。在数据管理中完成 V2 恢复收敛前，写入与追平会被拒绝。`,
      };
    }
    if (replay?.requiresCheckpointConvergence || replay?.compatibilityRepairs?.length) {
      const affectedSheetKeys = [...new Set((replay.compatibilityRepairs || []).map(repair => repair.sheetKey))];
      return {
        success: false,
        diagnosticCode: 'replay_requires_checkpoint_convergence',
        affectedSheetKeys,
        error: `当前 V2 历史仍依赖临时 Sheet 补锚：${affectedSheetKeys.join('、') || '未知 Sheet'}。请先在数据管理中完成恢复收敛。`,
      };
    }
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error || '未知错误'),
    };
  }
}
