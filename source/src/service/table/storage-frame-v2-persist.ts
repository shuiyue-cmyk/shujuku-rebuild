import { getChatArray_ACU, saveChatToHost_ACU, saveChatToHostCoalesced_ACU, saveChatToHostStrict_ACU } from '../../data/gateways/chat-gateway';
import { advanceProvisionalBridgeCommitProgress_ACU, authorizeManualCatchUpBucketWrite_ACU, readActiveProvisionalBridge_ACU } from './manual-catch-up-provisional-bridge';
import { cloneIsolatedData_ACU, collectSheetIdentityAliasesForPurge_ACU, ensureWritableIsolatedDataContainer_ACU, purgeManualRefillIncrementalSheetKeysFromStorageFrameV2_ACU, purgeSheetKeysFromMessage_ACU, readIsolatedDataContainer_ACU, readIsolatedTagData_ACU, writeMessageIdentity_ACU } from '../../data/repositories/chat-message-data-repo';
import { getActiveChatStorageIdentity_ACU, peekChatScopedConfigContainer_ACU, peekChatSheetGuideContainer_ACU, setChatScopedConfigContainer_ACU, setChatSheetGuideContainer_ACU } from '../../data/storage/chat-history';
import type { Sheet_ACU, TableDataObject_ACU } from '../../shared/models/table-data';
import type { StorageMode } from '../../shared/table-storage-provider';
import { deepClone_ACU, logDebug_ACU, logWarn_ACU } from '../../shared/utils';
import { startRuntimePerformanceSpan_ACU } from '../../shared/runtime-performance';
import { getCurrentIsolationKey_ACU, settings_ACU } from '../runtime/state-manager';
import { normalizeGuideData_ACU, setChatSheetGuideDataForIsolationKey_ACU } from '../template/chat-scope';
import { ensureGlobalInjectionConfigDefaults_ACU } from '../worldbook/injection-engine';
import type { ManualRefillProgressV2_ACU, TableMutationEventV2_ACU, TableMutationLogEntryV2_ACU, TableMutationSourceV2_ACU, TableStorageFrameV2_ACU, TableCheckpointV2_ACU, TableMutationWriteSetV2_ACU, TableMutationOperationV2_ACU, TableSheetCheckpointV2_ACU, TableV2RecoveryBackup_ACU } from './storage-frame-v2-types';
import { hasLegacyTopLevelTableData_ACU, hasV2TableHistoryEvidence_ACU, isLegacyV1TagData_ACU, isV2TagData_ACU } from './storage-strategy-resolver';
import { applyTableOperationV2_ACU, buildAppendedOperationsWriteRejectionMessage_ACU, buildCompatReadonlyWriteRejectionMessage_ACU, collectScheduleSummaryFromFramesV2_ACU, hasStructuralReplayCompatibilityRepairs_ACU, hasUnanchoredReplayArtifactsForChatV2_ACU, loadTableStateFromFramesV2Detailed_ACU, resolveHeaderOnlyTemplateSnapshot_ACU, type TableReplayCompatibilityRepairV2_ACU } from './storage-frame-v2-replay';
import { runTableWriteTransaction_ACU, type TableWriteTransactionContext_ACU } from './table-write-transaction';
import { formatCanonicalRowIssues_ACU, normalizeCanonicalTableRows_ACU } from '../../shared/canonical-row-normalizer';
import { detectPhysicalTableNameCollisions_ACU } from '../../shared/sheet-identity';
import { createSheetInsertPlan, generateDDL, validateDDLTextAgainstHeaders_ACU } from '../../data/sqlite/schema-mapper';
import { hydrateTableDataStrict_ACU } from './sqlite-template-validation';
import { buildCanonicalFullCheckpoint_ACU, buildCanonicalSheetCheckpoint_ACU } from './canonical-checkpoint-builder';
import { getTableDataFingerprint_ACU } from './table-data-upgrade-audit';
import { getManualRefillChatFingerprint_ACU, getManualRefillDataFingerprint_ACU, type ManualRefillSession_ACU } from './manual-refill-session';
import { parseDDLColumnInfos_ACU } from '../../shared/ddl-utils';
import { validateCanonicalCheckpoint_ACU } from '../../shared/canonical-checkpoint-validator';
import { findLatestTransitionCheckpoint_ACU } from './compat-transition-checkpoint';
import { reconcileRevealedSheetWithTemplate_ACU } from '../template/chat-template-reconciler';
import { assertSummaryVectorMirrorFrameInvariantsV2_ACU } from '../vector/summary-vector-mirror-resolver';
import { scheduleSummaryVectorMirrorFlushAfterPersist_ACU } from '../vector/summary-vector-index-flush-queue';
import { isAiFloor_ACU } from '../../shared/ai-floor';
import { isDataBearingMessage_ACU } from '../../shared/ai-floor';
import { downgradeOtherFullCheckpoints_ACU } from './v2-full-checkpoint-downgrade';
import { cloneChatWithTableFields_ACU } from './chat-table-field-swap';

const PERSIST_REPLAY_YIELD_BUDGET_MS_ACU = 8;

export interface TableCheckpointGenerationConfig_ACU {
  maxEntriesAfterCheckpoint: number;
  maxOperationKbAfterCheckpoint: number;
  maxOperationBytesAfterCheckpoint: number;
  maxOperationCountAfterCheckpoint: number;
  cumulativeOperationRatioPercent: number;
  singleOperationRatioPercent: number;
  cumulativeOperationRatio: number;
  singleOperationRatio: number;
}

export interface TableCheckpointGenerationStatus_ACU {
  latestCheckpointMessageIndex?: number;
  latestCheckpointAiFloor?: number;
  entryCountAfterCheckpoint: number;
  cumulativeOperationBytes: number;
  cumulativeOperationCount: number;
  fullCheckpointBytes: number;
  nextWriteKind: 'incremental' | 'full';
  config: TableCheckpointGenerationConfig_ACU;
}

export interface ReplaceExistingIncrementalOptions_ACU {
  targetMessageIndices: number[];
  targetSheetKeys: string[];
}

export interface PersistTableMutationV2Options_ACU {
  targetMessageIndex?: number;
  source: TableMutationSourceV2_ACU;
  afterData: TableDataObject_ACU;
  operations?: TableMutationOperationV2_ACU[];
  filledSheetKeys?: string[];
  candidateChangedSheetKeys?: string[] | null;
  groupKeys?: string[];
  requestId?: string;
  batchId?: string;
  error?: string;
  forceCheckpoint?: boolean;
  checkpointReason?: TableCheckpointV2_ACU['reason'];
  manualRefillProgress?: ManualRefillProgressV2_ACU;
  manualRefillSession?: ManualRefillSession_ACU;
  /**
   * 导入恢复声明的数据覆盖楼层；只在本次写入产出 full checkpoint 时落到
   * checkpoint.restoreUpToAiFloor（见该字段注释）。其他写入路径不传。
   */
  restoreUpToAiFloor?: number;
  isolationKey?: string;
  baseRevision?: string | null;
  parentRevision?: string | null;
  writeSet?: TableMutationWriteSetV2_ACU;
  revisionWriteSet?: TableMutationWriteSetV2_ACU;
  replaceExistingIncremental?: ReplaceExistingIncrementalOptions_ACU;
  assumeCommitLock?: boolean;
  strictSave?: boolean;
  manualCatchUpRunId?: string;
  performanceRunId?: string;
  performanceParentSpanId?: string;
  transactionContext?: Pick<TableWriteTransactionContext_ACU, 'runCommit' | 'baseRevision' | 'writeSet' | 'assertFresh'>;
}

export interface PersistTableMutationLogBatchTargetV2_ACU {
  targetMessageIndex: number;
  operations: TableMutationOperationV2_ACU[];
  changedSheetKeys: string[];
}

export interface PersistTableMutationLogBatchV2Options_ACU {
  source: TableMutationSourceV2_ACU;
  afterData: TableDataObject_ACU;
  targets: PersistTableMutationLogBatchTargetV2_ACU[];
  isolationKey?: string;
  requestId?: string;
  batchId?: string;
  revisionWriteSet?: TableMutationWriteSetV2_ACU;
  transactionContext?: Pick<TableWriteTransactionContext_ACU, 'runCommit' | 'baseRevision' | 'writeSet' | 'assertFresh'>;
  assumeCommitLock?: boolean;
}

export interface PersistTableSheetCheckpointV2Options_ACU {
  targetMessageIndex?: number;
  sheetKey: string;
  sheetData: Sheet_ACU;
  reason?: TableCheckpointV2_ACU['reason'];
  createdAt?: number;
  event?: TableMutationEventV2_ACU;
  manualRefillProgress?: ManualRefillProgressV2_ACU;
  isolationKey?: string;
  baseRevision?: string | null;
  assumeCommitLock?: boolean;
  transactionContext?: Pick<TableWriteTransactionContext_ACU, 'runCommit' | 'baseRevision' | 'writeSet' | 'assertFresh'>;
}

export interface CommitCurrentFloorTemplateChangesOptions_ACU {
  targetMessageIndex?: number;
  isolationKey?: string;
  sheetChanges: TemplateSheetChange_ACU[];
  deletedSheetKeys?: string[];
  guideData: Record<string, any>;
  syncTemplateScope?: boolean;
  templateSource?: any;
  presetName?: string;
  hideSourcePresetName?: string;
  source?: string;
  reason?: string;
  requestId?: string;
  createdAt?: number;
  baseRevision?: string | null;
  expectedChatIdentity?: string;
  expectedFirstMessage?: unknown;
  signal?: AbortSignal;
  storageMode?: StorageMode;
}

export interface CommitCurrentFloorTemplateChangesResult_ACU {
  saved: boolean;
  mode?: 'template_only' | 'scope_only' | 'v2_commit';
  messageIndex?: number;
  checkpoints?: TableSheetCheckpointV2_ACU[];
  removedNullRowCount?: number;
  deletedSheetKeys?: string[];
  purgedMessageCount?: number;
  hardDeleteCheckpointCreated?: boolean;
  error?: string;
}

export interface CommitCurrentFloorTemplateScopeOnlyOptions_ACU {
  isolationKey?: string;
  baselineData: TableDataObject_ACU;
  candidateData: TableDataObject_ACU;
  guideData: Record<string, any>;
  templateSource: any;
  presetName?: string;
  source?: string;
  reason?: string;
  createdAt?: number;
  expectedChatIdentity?: string;
  expectedFirstMessage?: unknown;
  signal?: AbortSignal;
  baseRevision?: string | null;
  pristineOverride?: boolean;
}

// 宿主可能原地更换聊天数组中的消息，提交前还要复核聊天身份和首条消息。
function assertTemplateCommitChatContext_ACU(expectedChat: unknown[], options: { expectedChatIdentity?: string; expectedFirstMessage?: unknown; signal?: AbortSignal }): void {
  if (options.signal?.aborted) throw new Error('模板提交已取消。');
  const activeChat = getChatArray_ACU();
  if (!Array.isArray(activeChat) || activeChat.length === 0) throw new Error('目标聊天已切换，已取消模板提交。');
  if (options.expectedFirstMessage && (expectedChat[0] !== options.expectedFirstMessage || activeChat[0] !== options.expectedFirstMessage)) {
    throw new Error('目标聊天已切换，已取消模板提交。');
  }
  if (options.expectedChatIdentity && getActiveChatStorageIdentity_ACU(activeChat) !== options.expectedChatIdentity) {
    throw new Error('目标聊天已切换，已取消模板提交。');
  }
}

// 聊天级配置总是写给当前聊天。切换后须跳过原聊天配置的回滚写入。
function templateCommitChatStillCurrent_ACU(expectedChat: unknown[], options: { expectedChatIdentity?: string; expectedFirstMessage?: unknown }): boolean {
  try {
    assertTemplateCommitChatContext_ACU(expectedChat, { expectedChatIdentity: options.expectedChatIdentity, expectedFirstMessage: options.expectedFirstMessage });
    return true;
  } catch {
    return false;
  }
}

type TemplatePersistOperation_ACU = Extract<TableMutationOperationV2_ACU, {
  kind: 'sheet_schema_migrate' | 'meta_update';
}>;

export type TemplateSheetChange_ACU =
  | {
    kind: 'introduction';
    sheetKey: string;
    sheetData: Sheet_ACU;
  }
  | {
    kind: 'rebase';
    sheetKey: string;
    sheetData: Sheet_ACU;
  }
  | {
    kind: 'reveal';
    sheetKey: string;
    sheetData: Sheet_ACU;
  }
  | {
    kind: 'hide';
    sheetKey: string;
    sheetData: Sheet_ACU;
  }
  | {
    kind: 'operations';
    sheetKey: string;
    targetSheetData: Sheet_ACU;
    operations: TemplatePersistOperation_ACU[];
  };

export type NullRowCleanupPersistStatus_ACU =
  | 'persisted'
  | 'skipped_no_changes'
  | 'skipped_no_target'
  | 'skipped_no_anchor'
  | 'skipped_no_v2_target'
  | 'skipped_invalid_data'
  | 'failed';

export interface PersistNullRowCleanupShardsOptions_ACU {
  sheetDataByKey: Record<string, Sheet_ACU>;
  isolationKey?: string;
  createdAt?: number;
}

export interface PersistNullRowCleanupShardsResult_ACU {
  status: NullRowCleanupPersistStatus_ACU;
  messageIndex?: number;
  checkpoints?: TableSheetCheckpointV2_ACU[];
  error?: string;
}

function safeJsonByteLength_ACU(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

function cloneOptionalJson_ACU<T>(value: T): T {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function countOperationUnits_ACU(operations: unknown[]): number {
  return operations.reduce<number>((sum, operation: any) => {
    if ((operation?.kind === 'sql_batch' || operation?.kind === 'sql_sheet_batch') && Array.isArray(operation.statements)) return sum + operation.statements.length;
    if (operation?.kind === 'data_replace' || operation?.kind === 'sheet_replace') return sum + 1;
    return sum + 1;
  }, 0);
}


export function resolveCheckpointGenerationConfig_ACU(): TableCheckpointGenerationConfig_ACU {
  const maxOperationKbAfterCheckpoint = Number.MAX_SAFE_INTEGER;
  const cumulativeOperationRatioPercent = 100;
  const singleOperationRatioPercent = 100;

  return {
    maxEntriesAfterCheckpoint: Number.MAX_SAFE_INTEGER,
    maxOperationKbAfterCheckpoint,
    maxOperationBytesAfterCheckpoint: maxOperationKbAfterCheckpoint * 1024,
    maxOperationCountAfterCheckpoint: Number.MAX_SAFE_INTEGER,
    cumulativeOperationRatioPercent,
    singleOperationRatioPercent,
    cumulativeOperationRatio: cumulativeOperationRatioPercent / 100,
    singleOperationRatio: singleOperationRatioPercent / 100,
  };
}

function generateEntryId_ACU(): string {
  return `v2_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function buildCommitRevision_ACU(seq: number | 'checkpoint', entryId: string): string {
  return `${seq}:${entryId}`;
}

type AppendMutationLogEntryOptions_ACU = Omit<TableMutationLogEntryV2_ACU,
  'seq' | 'entryId' | 'parentRevision' | 'commitRevision'> & {
  seq: number;
  parentRevision?: string | null;
};

function appendMutationLogEntry_ACU(
  frame: TableStorageFrameV2_ACU,
  options: AppendMutationLogEntryOptions_ACU,
): TableMutationLogEntryV2_ACU {
  const entryId = generateEntryId_ACU();
  const parentRevision = options.parentRevision !== undefined
    ? options.parentRevision
    : (frame.headRevision ?? null);
  const commitRevision = buildCommitRevision_ACU(options.seq, entryId);
  const entry: TableMutationLogEntryV2_ACU = {
    seq: options.seq,
    entryId,
    createdAt: options.createdAt,
    source: options.source,
    targetMessageIndex: options.targetMessageIndex,
    aiFloor: options.aiFloor,
    filledSheetKeys: options.filledSheetKeys,
    changedSheetKeys: options.changedSheetKeys,
    groupKeys: options.groupKeys,
    ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
    ...(options.batchId !== undefined ? { batchId: options.batchId } : {}),
    ...(options.error !== undefined ? { error: options.error } : {}),
    operations: options.operations,
    baseRevision: options.baseRevision,
    parentRevision,
    commitRevision,
    ...(options.writeSet !== undefined ? { writeSet: options.writeSet } : {}),
  };
  frame.logEntries.push(entry);
  frame.headRevision = commitRevision;
  return entry;
}

function findTargetAiMessage_ACU(chat: any[], targetMessageIndex: number | undefined): { message: any; index: number } | null {
  if (targetMessageIndex !== undefined && targetMessageIndex !== -1) {
    const message = chat[targetMessageIndex];
    if (isAiFloor_ACU(message)) {
      return { message, index: targetMessageIndex };
    }
    return null;
  }

  for (let i = chat.length - 1; i >= 0; i -= 1) {
    if (isAiFloor_ACU(chat[i])) {
      return { message: chat[i], index: i };
    }
  }

  return null;
}

function normalizeIncrementalReplacement_ACU(
  replacement: ReplaceExistingIncrementalOptions_ACU | undefined,
  targetMessageIndex: number,
  chat: any[],
): { targetMessageIndices: number[]; targetSheetKeys: string[] } | { error: string } | null {
  if (!replacement) return null;
  if (!Array.isArray(replacement.targetMessageIndices) || replacement.targetMessageIndices.length === 0) {
    return { error: 'V2 incremental replacement requires non-empty targetMessageIndices.' };
  }
  if (!Array.isArray(replacement.targetSheetKeys) || replacement.targetSheetKeys.length === 0) {
    return { error: 'V2 incremental replacement requires non-empty targetSheetKeys.' };
  }
  const targetMessageIndices = replacement.targetMessageIndices.map(Number);
  if (targetMessageIndices.some(index => !Number.isInteger(index) || index < 0 || index >= chat.length)
    || new Set(targetMessageIndices).size !== targetMessageIndices.length
    || !targetMessageIndices.includes(targetMessageIndex)
    || targetMessageIndices.some(index => !chat[index] || chat[index].is_user)) {
    return { error: 'V2 incremental replacement targetMessageIndices must contain unique existing AI message indices including the persist target.' };
  }
  const targetSheetKeys = replacement.targetSheetKeys.map(sheetKey => String(sheetKey || '').trim());
  if (targetSheetKeys.some(sheetKey => !sheetKey.startsWith('sheet_'))
    || new Set(targetSheetKeys).size !== targetSheetKeys.length) {
    return { error: 'V2 incremental replacement targetSheetKeys must contain unique sheet_ keys.' };
  }
  return { targetMessageIndices, targetSheetKeys };
}

function buildReplacementPurgedIsolatedDataOverrides_ACU(
  chat: any[],
  isolationKey: string,
  targetMessageIndices: number[],
  targetSheetKeys: string[],
  runtimeData?: TableDataObject_ACU | null,
): Map<number, Record<string, any>> {
  const aliases = collectSheetIdentityAliasesForPurge_ACU(chat, isolationKey, targetSheetKeys, runtimeData);
  const overrides = new Map<number, Record<string, any>>();
  for (const messageIndex of targetMessageIndices) {
    const nextIsolatedData = cloneIsolatedData_ACU(chat[messageIndex]) as Record<string, any>;
    const tagData = nextIsolatedData[isolationKey];
    if (!isV2TagData_ACU(tagData)) continue;
    if (purgeManualRefillIncrementalSheetKeysFromStorageFrameV2_ACU(
      tagData.storageFrame,
      new Set(aliases.sheetKeys),
      aliases.sqlTableNames,
    )) {
      overrides.set(messageIndex, nextIsolatedData);
    }
  }
  return overrides;
}

export function buildReplacementPurgedCandidateChat_ACU(
  chat: any[],
  isolationKey: string,
  targetMessageIndices: number[],
  targetSheetKeys: string[],
): any[] {
  const overrides = buildReplacementPurgedIsolatedDataOverrides_ACU(
    chat,
    isolationKey,
    targetMessageIndices,
    targetSheetKeys,
  );
  return overrides.size > 0
    ? buildCandidateChatWithIsolatedDataOverrides_ACU(chat, overrides)
    : chat;
}

function countAiFloor_ACU(chat: any[], messageIndex: number): number {
  let count = 0;
  for (let i = 0; i <= messageIndex && i < chat.length; i += 1) {
    if (isAiFloor_ACU(chat[i])) count += 1;
  }
  return count;
}

function normalizeRestoreUpToAiFloor_ACU(value: unknown, messageAiFloor: number): number | undefined {
  const floor = Number(value);
  if (!Number.isInteger(floor) || floor <= 0) return undefined;
  const boundedMessageFloor = Number.isInteger(messageAiFloor) && messageAiFloor > 0 ? messageAiFloor : 1;
  return Math.min(floor, boundedMessageFloor);
}

export function hasAnyV2Checkpoint_ACU(chat: any[], isolationKey: string, maxMessageIndex = chat.length - 1): boolean {
  const hasFullCheckpoint = chat.slice(0, Math.max(0, maxMessageIndex + 1)).some(message => {
    const tagData = readIsolatedTagData_ACU(message, isolationKey);
    return isV2TagData_ACU(tagData) && tagData.storageFrame.checkpoint?.kind === 'full';
  });
  return hasFullCheckpoint || findLatestTransitionCheckpoint_ACU(chat, isolationKey, maxMessageIndex) !== null;
}

function hasAnyV2Frame_ACU(chat: any[], isolationKey: string, maxMessageIndex = chat.length - 1): boolean {
  return chat.slice(0, Math.max(0, maxMessageIndex + 1)).some(message => {
    const tagData = readIsolatedTagData_ACU(message, isolationKey);
    return isV2TagData_ACU(tagData);
  });
}

function projectReplayComparableData_ACU(data: TableDataObject_ACU): TableDataObject_ACU {
  const projected = deepClone_ACU(data);
  for (const [key, value] of Object.entries(projected)) {
    if (!key.startsWith('sheet_') || !isObjectRecord_ACU(value)) continue;
    delete (value as Record<string, any>).seedRows;
  }
  return projected;
}

function projectSheetHeaderCells_ACU(sheet: Sheet_ACU): string[] {
  const content = sheet.content;
  if (!Array.isArray(content) || !Array.isArray(content[0])) return [];
  return content[0].map(cell => (cell === null ? '' : String(cell)));
}

function projectSheetDDLIdentity_ACU(ddl: unknown): Array<{
  sqlName: string;
  declaredType: string | null;
  isPrimaryKey: boolean;
  isNotNull: boolean;
  hasDefault: boolean;
  defaultExpression: string | null;
}> {
  const text = typeof ddl === 'string' ? ddl : '';
  if (!text.trim()) return [];
  return parseDDLColumnInfos_ACU(text).map(column => ({
    sqlName: column.sqlName,
    declaredType: column.declaredType,
    isPrimaryKey: column.isPrimaryKey,
    isNotNull: column.isNotNull,
    hasDefault: column.hasDefault,
    defaultExpression: column.defaultExpression,
  }));
}

function projectHeaderOnlyReplayComparableData_ACU(data: TableDataObject_ACU): TableDataObject_ACU {
  const projected: Record<string, unknown> = {};
  const mate = (data as Record<string, any>).mate;
  if (isObjectRecord_ACU(mate)) {
    projected.mate = { type: mate.type, version: mate.version };
  }
  for (const [key, value] of Object.entries(data)) {
    if (!key.startsWith('sheet_') || !isObjectRecord_ACU(value)) continue;
    const sheet = value as Sheet_ACU;
    projected[key] = {
      uid: sheet.uid,
      name: sheet.name,
      orderNo: sheet.orderNo,
      header: projectSheetHeaderCells_ACU(sheet),
      ddlColumns: projectSheetDDLIdentity_ACU(sheet.sourceData ? sheet.sourceData.ddl : ''),
    };
  }
  return projected as TableDataObject_ACU;
}

function diffHeaderOnlyReplayStructures_ACU(
  checkpointData: TableDataObject_ACU,
  replayData: TableDataObject_ACU,
): string[] {
  const details: string[] = [];
  const checkpointKeys = Object.keys(checkpointData).filter(key => key.startsWith('sheet_'));
  const replayKeys = Object.keys(replayData).filter(key => key.startsWith('sheet_'));
  const addedSheets = replayKeys.filter(key => !checkpointKeys.includes(key));
  const removedSheets = checkpointKeys.filter(key => !replayKeys.includes(key));
  if (addedSheets.length > 0) details.push(`addedSheets=[${addedSheets.join(',')}]`);
  if (removedSheets.length > 0) details.push(`removedSheets=[${removedSheets.join(',')}]`);
  const mateA = (checkpointData as Record<string, any>).mate;
  const mateB = (replayData as Record<string, any>).mate;
  if (mateA?.type !== mateB?.type) details.push('mate.typeChanged');
  if (mateA?.version !== mateB?.version) details.push('mate.versionChanged');
  for (const key of checkpointKeys) {
    if (!replayKeys.includes(key)) continue;
    const checkpointSheet = checkpointData[key] as Sheet_ACU;
    const replaySheet = replayData[key] as Sheet_ACU;
    if (checkpointSheet.uid !== replaySheet.uid) details.push(`${key}.uidChanged`);
    if (checkpointSheet.name !== replaySheet.name) details.push(`${key}.nameChanged`);
    if (checkpointSheet.orderNo !== replaySheet.orderNo) details.push(`${key}.orderChanged`);
    const checkpointHeader = projectSheetHeaderCells_ACU(checkpointSheet);
    const replayHeader = projectSheetHeaderCells_ACU(replaySheet);
    if (JSON.stringify(checkpointHeader) !== JSON.stringify(replayHeader)) details.push(`${key}.headerChanged`);
    const checkpointDdl = projectSheetDDLIdentity_ACU(checkpointSheet.sourceData ? checkpointSheet.sourceData.ddl : '');
    const replayDdl = projectSheetDDLIdentity_ACU(replaySheet.sourceData ? replaySheet.sourceData.ddl : '');
    if (JSON.stringify(checkpointDdl) !== JSON.stringify(replayDdl)) details.push(`${key}.ddlChanged`);
  }
  return details;
}

async function verifyTemporaryBaselineUpgrade_ACU(
  replayData: TableDataObject_ACU,
  operations: TableMutationOperationV2_ACU[],
  afterData: TableDataObject_ACU,
): Promise<boolean> {
  const expected = deepClone_ACU(replayData);
  for (const operation of operations) await applyTableOperationV2_ACU(expected, operation);
  return getTableDataFingerprint_ACU(projectReplayComparableData_ACU(expected))
    === getTableDataFingerprint_ACU(projectReplayComparableData_ACU(afterData));
}

function buildCandidateChatWithIsolatedDataOverrides_ACU(
  chat: any[],
  isolatedDataByMessageIndex: Map<number, Record<string, any>>,
): any[] {
  return chat.map((message, messageIndex) => {
    const isolatedData = isolatedDataByMessageIndex.get(messageIndex);
    return isolatedData === undefined
      ? message
      : { ...message, TavernDB_ACU_IsolatedData: isolatedData };
  });
}

async function validateTemporaryBaselineUpgradeCandidate_ACU(
  candidateChat: any[],
  isolationKey: string,
  targetMessageIndex: number,
  afterData: TableDataObject_ACU,
): Promise<string | null> {
  const validateReplay = async (
    scope: 'boundary' | 'suffix',
    options: { maxMessageIndex?: number },
  ): Promise<string | null> => {
    let replay;
    try {
      replay = await loadTableStateFromFramesV2Detailed_ACU(candidateChat, isolationKey, {
        ...options,
        updateRuntimeState: false,
        yieldBudgetMs: PERSIST_REPLAY_YIELD_BUDGET_MS_ACU,
        compatibilityMode: 'disabled',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return `V2 candidate_${scope}_replay_failed: ${message}`;
    }
    if (!replay || replay.baseKind !== 'full_checkpoint') {
      return `V2 candidate_${scope}_replay_failed: 未能从正式 full checkpoint 建立回放基底。`;
    }
    if (replay.requiresCheckpointConvergence || replay.compatibilityRepairs?.length) {
      return `V2 candidate_requires_convergence: ${scope} replay 仍依赖临时 Sheet 补锚。`;
    }
    if (scope === 'boundary'
      && getTableDataFingerprint_ACU(projectReplayComparableData_ACU(replay.data))
        !== getTableDataFingerprint_ACU(projectReplayComparableData_ACU(afterData))) {
      return 'V2 candidate_boundary_replay_failed: checkpoint 边界回放结果与 afterData 不一致。';
    }
    return null;
  };

  return await validateReplay('boundary', { maxMessageIndex: targetMessageIndex })
    || await validateReplay('suffix', {});
}

async function validateAppendedOperationsReplayCandidate_ACU(
  candidateChat: any[],
  isolationKey: string,
  targetMessageIndex: number,
): Promise<string | null> {
  let replay;
  try {
    replay = await loadTableStateFromFramesV2Detailed_ACU(candidateChat, isolationKey, {
      maxMessageIndex: targetMessageIndex,
      updateRuntimeState: false,
      yieldBudgetMs: PERSIST_REPLAY_YIELD_BUDGET_MS_ACU,
      compatibilityMode: 'disabled',
    });
  } catch (error) {
    return buildAppendedOperationsWriteRejectionMessage_ACU(error instanceof Error ? error.message : String(error));
  }
  if (replay?.baseKind === 'compat_tolerant_replay') {
    return buildAppendedOperationsWriteRejectionMessage_ACU(replay.legacyToleranceDiagnosis?.strictError || '严格回放失败');
  }
  const hasLaterFrame = candidateChat.some((message, index) => (
    index > targetMessageIndex && !!message?.TavernDB_ACU_IsolatedData?.[isolationKey]?.storageFrame
  ));
  if (!hasLaterFrame) return null;
  try {
    // 改写早期快照后，后续增量仍会引用原有行身份。保存前也要验证后缀能严格回放。
    const suffixReplay = await loadTableStateFromFramesV2Detailed_ACU(candidateChat, isolationKey, {
      updateRuntimeState: false,
      compatibilityMode: 'disabled',
    });
    if (suffixReplay?.baseKind === 'compat_tolerant_replay') {
      return buildAppendedOperationsWriteRejectionMessage_ACU(suffixReplay.legacyToleranceDiagnosis?.strictError || '后缀严格回放失败');
    }
  } catch (error) {
    return buildAppendedOperationsWriteRejectionMessage_ACU(error instanceof Error ? error.message : String(error));
  }
  return null;
}

async function validateProvisionalConvergenceCandidate_ACU(
  candidateChat: any[],
  isolationKey: string,
  targetMessageIndex: number,
): Promise<string | null> {
  const invariantViolation = assertSingleActiveFullCheckpointV2_ACU(candidateChat, isolationKey, 'convergence_candidate');
  if (invariantViolation) return invariantViolation;
  for (const [scope, options] of [
    ['boundary', { maxMessageIndex: targetMessageIndex }],
    ['suffix', {}],
  ] as const) {
    try {
      const replay = await loadTableStateFromFramesV2Detailed_ACU(candidateChat, isolationKey, {
        ...options,
        updateRuntimeState: false,
        yieldBudgetMs: PERSIST_REPLAY_YIELD_BUDGET_MS_ACU,
        compatibilityMode: 'disabled',
      });
      if (!replay || replay.baseKind !== 'full_checkpoint') {
        return `V2 convergence_candidate_${scope}_replay_failed: 候选未能从正式 full checkpoint 建立回放基底。`;
      }
      if (replay.requiresCheckpointConvergence || replay.compatibilityRepairs?.length) {
        return `V2 convergence_candidate_${scope}_requires_repair: 候选仍依赖兼容补锚。`;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return `V2 convergence_candidate_${scope}_replay_failed: ${message}`;
    }
  }
  return null;
}

function resolveConvergenceAnchorSheetData_ACU(
  chat: any[],
  isolationKey: string,
  repairs: readonly TableReplayCompatibilityRepairV2_ACU[],
): { bySheetKey: Map<string, Sheet_ACU>; error?: undefined } | { bySheetKey?: undefined; error: string } {
  const headerOnly = resolveHeaderOnlyTemplateSnapshot_ACU(chat, isolationKey);
  if (!headerOnly) {
    return { error: 'V2 收敛无法从当前聊天模板重新解析 header-only 锚点数据，已拒绝自动收敛。' };
  }
  const fingerprint = getTableDataFingerprint_ACU(headerOnly);
  const bySheetKey = new Map<string, Sheet_ACU>();
  for (const repair of repairs) {
    if (repair.templateFingerprint && repair.templateFingerprint !== fingerprint) {
      return { error: `V2 收敛模板指纹不一致（replay 时 ${repair.templateFingerprint}，当前 ${fingerprint}），模板已在补锚后被修改，拒绝按不可信模板写锚点。` };
    }
    const sheet = headerOnly[repair.sheetKey];
    if (!sheet || typeof sheet !== 'object' || Array.isArray(sheet) || !('content' in sheet)) {
      return { error: `V2 收敛锚点缺少目标表 ${repair.sheetKey} 的模板数据，已拒绝自动收敛。` };
    }
    const sheetData = sheet as Sheet_ACU;
    bySheetKey.set(repair.sheetKey, deepClone_ACU(sheetData));
  }
  return { bySheetKey };
}

function writeSheetAnchorCheckpointsToFrame_ACU(
  frame: TableStorageFrameV2_ACU,
  bySheetKey: Map<string, Sheet_ACU>,
  createdAt: number,
  baseRevision: string | null | undefined,
  context: { messageIndex: number; aiFloor: number; isolationKey: string },
): { ok: true } | { ok: false; error: string } {
  for (const [sheetKey, sheet] of bySheetKey) {
    const conflictingEntry = (frame.logEntries || []).find(entry => logEntryConflictsWithSheetCheckpoint_ACU(entry, sheetKey));
    if (conflictingEntry) {
      return { ok: false, error: `V2 收敛锚点无法写入：根帧已有同表 log entry（sheetKey=${sheetKey}, entryId=${conflictingEntry.entryId}），请先恢复。` };
    }
    const checkpointResult = buildCanonicalSheetCheckpoint_ACU({
      createdAt,
      reason: 'integrity_repair',
      sheetKey,
      data: sheet,
      baseRevision,
      context,
    });
    if (checkpointResult.checkpoint === undefined) {
      return { ok: false, error: `V2 收敛锚点构建失败（${sheetKey}）：${checkpointResult.error}` };
    }
    frame.perSheetCheckpoints = {
      ...(frame.perSheetCheckpoints || {}),
      [sheetKey]: checkpointResult.checkpoint,
    };
  }
  return { ok: true };
}


async function validateHardDeleteCandidate_ACU(
  candidateChat: any[],
  isolationKey: string,
  targetMessageIndex: number,
  deletedSheetKeys: string[],
  expectedData: TableDataObject_ACU,
): Promise<string | null> {
  let replay;
  try {
    replay = await loadTableStateFromFramesV2Detailed_ACU(candidateChat, isolationKey, {
      maxMessageIndex: targetMessageIndex,
      updateRuntimeState: false,
      compatibilityMode: 'disabled',
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `V2 hard-delete candidate replay failed: ${message}`;
  }
  if (!replay || replay.baseKind !== 'full_checkpoint') {
    return 'V2 hard-delete candidate replay failed: 未能从正式 full checkpoint 建立回放基底。';
  }
  if (replay.requiresCheckpointConvergence || replay.compatibilityRepairs?.length) {
    return 'V2 hard-delete candidate replay requires compatibility convergence.';
  }
  const resurrectedSheetKeys = deletedSheetKeys.filter(sheetKey => Object.prototype.hasOwnProperty.call(replay.data, sheetKey));
  if (resurrectedSheetKeys.length > 0) {
    return `V2 hard-delete candidate replay resurrected deleted Sheet: ${resurrectedSheetKeys.join(', ')}。`;
  }
  if (getTableDataFingerprint_ACU(projectReplayComparableData_ACU(replay.data))
    !== getTableDataFingerprint_ACU(projectReplayComparableData_ACU(expectedData))) {
    return 'V2 hard-delete candidate replay does not match the requested terminal template state.';
  }
  return null;
}

export function getLatestTableStorageHeadRevisionV2_ACU(chat: any[] | null | undefined, isolationKey: string): string | null {
  if (!Array.isArray(chat) || chat.length === 0) return null;
  let headRevision: string | null = null;
  for (const message of chat) {
    const tagData = readIsolatedTagData_ACU(message, isolationKey);
    if (isV2TagData_ACU(tagData)) {
      headRevision = tagData.storageFrame.headRevision ?? headRevision;
    }
  }
  return headRevision;
}


export function collectV2FullCheckpointIndices_ACU(
  chat: any[] | null | undefined,
  isolationKey: string,
  maxMessageIndex?: number,
): number[] {
  if (!Array.isArray(chat) || chat.length === 0) return [];
  const upperBound = maxMessageIndex === undefined
    ? chat.length - 1
    : Math.max(-1, Math.min(chat.length - 1, Math.floor(maxMessageIndex)));
  const indices: number[] = [];
  for (let i = 0; i <= upperBound; i += 1) {
    const tagData = readIsolatedTagData_ACU(chat[i], isolationKey);
    if (isV2TagData_ACU(tagData) && tagData.storageFrame.checkpoint?.kind === 'full') {
      indices.push(i);
    }
  }
  return indices;
}

export function assertSingleActiveFullCheckpointV2_ACU(
  chat: any[] | null | undefined,
  isolationKey: string,
  context: string,
): string | null {
  const indices = collectV2FullCheckpointIndices_ACU(chat, isolationKey);
  if (indices.length <= 1) return null;
  const detail = indices.map(index => {
    const tagData = readIsolatedTagData_ACU(chat?.[index], isolationKey);
    const checkpoint = isV2TagData_ACU(tagData) ? tagData.storageFrame.checkpoint : undefined;
    return `#${index}(${checkpoint?.reason ?? 'unknown'})`;
  }).join('、');
  return `V2 ${context} 违反单根不变量：同一隔离键下存在 ${indices.length} 个 full checkpoint（${detail}），回放只认最后一个，多余基线会使之前增量失效。`;
}

export function writeInitFullCheckpointFrameV2_ACU(options: {
  chat: any[];
  targetIndex: number;
  isolationKey: string;
  checkpoint: TableCheckpointV2_ACU;
}): void {
  const { chat, targetIndex, isolationKey, checkpoint } = options;
  const target = Array.isArray(chat) ? chat[targetIndex] : undefined;
  if (!target || target.is_user) {
    throw new Error(`初始化 checkpoint 写入目标无效：楼层 #${targetIndex} 不存在或不是 AI 楼层。`);
  }
  if (checkpoint?.kind !== 'full' || checkpoint.reason !== 'init') {
    throw new Error(`初始化 checkpoint 写入口只接受 reason:'init' 的 full checkpoint（收到 kind=${checkpoint?.kind}, reason=${(checkpoint as any)?.reason}）。`);
  }
  const targetContainer = ensureWritableIsolatedDataContainer_ACU(target);
  target.TavernDB_ACU_IsolatedData = {
    ...targetContainer,
    [isolationKey]: { _acu_storage_version: 2, storageFrame: { version: 2, checkpoint, logEntries: [] } },
  };
  const violation = assertSingleActiveFullCheckpointV2_ACU(chat, isolationKey, 'init_reset');
  if (violation) throw new Error(violation);
  const mirrorViolation = assertSummaryVectorMirrorFrameInvariantsV2_ACU(chat, isolationKey, 'init_reset');
  if (mirrorViolation) throw new Error(mirrorViolation);
}

function findLatestFullCheckpoint_ACU(
  chat: any[] | null | undefined,
  isolationKey: string,
): { message: any; index: number; checkpoint: TableCheckpointV2_ACU } | null {
  if (!Array.isArray(chat) || chat.length === 0) return null;
  const indices = collectV2FullCheckpointIndices_ACU(chat, isolationKey);
  if (indices.length === 0) return null;
  const index = indices[indices.length - 1];
  const tagData = readIsolatedTagData_ACU(chat[index], isolationKey);
  return { message: chat[index], index, checkpoint: tagData.storageFrame.checkpoint };
}

function findLatestReplayRootMessageIndex_ACU(
  chat: any[] | null | undefined,
  isolationKey: string,
): number | null {
  const fullCheckpoint = findLatestFullCheckpoint_ACU(chat, isolationKey);
  return fullCheckpoint?.index ?? null;
}

export function assertWriteTargetNotBeforeReplayRoot_ACU(options: {
  chat: any[];
  isolationKey: string;
  targetMessageIndex: number;
  manualCatchUpRunId?: string;
}): { allow: true; reason?: never } | { allow: false; reason: string; targetMessageIndex: number; latestFullCheckpointIndex: number } {
  const { chat, isolationKey, targetMessageIndex, manualCatchUpRunId } = options;
  if (!Array.isArray(chat) || chat.length === 0) return { allow: true };
  if (!Number.isInteger(targetMessageIndex) || targetMessageIndex < 0) return { allow: true };
  const latestRootIndex = findLatestReplayRootMessageIndex_ACU(chat, isolationKey);
  if (latestRootIndex === null) return { allow: true };
  if (targetMessageIndex >= latestRootIndex) return { allow: true };
  if (manualCatchUpRunId && readActiveProvisionalBridge_ACU(chat, isolationKey)?.runId === manualCatchUpRunId) {
    return { allow: true };
  }
  return {
    allow: false,
    reason: `写目标早于 V2 回放根且无有效 provisional bridge：targetMessageIndex=${targetMessageIndex}, latestReplayRootIndex=${latestRootIndex}。`,
    targetMessageIndex,
    latestFullCheckpointIndex: latestRootIndex,
  };
}


function getLogEntriesAfterLatestCheckpoint_ACU(chat: any[], isolationKey: string): TableMutationLogEntryV2_ACU[] {
  const latestCheckpoint = findLatestFullCheckpoint_ACU(chat, isolationKey);
  const latestCheckpointIndex = latestCheckpoint?.index ?? -1;
  const entries: TableMutationLogEntryV2_ACU[] = [];
  for (let i = Math.max(0, latestCheckpointIndex); i < chat.length; i += 1) {
    const tagData = readIsolatedTagData_ACU(chat[i], isolationKey);
    if (isV2TagData_ACU(tagData)) {
      entries.push(...(tagData.storageFrame.logEntries || []));
    }
  }
  return entries;
}

export function collectCheckpointGenerationStatusV2_ACU(
  chat: any[] | null | undefined,
  isolationKey: string,
  currentData?: TableDataObject_ACU | null,
): TableCheckpointGenerationStatus_ACU {
  const config = resolveCheckpointGenerationConfig_ACU();
  const safeChat = Array.isArray(chat) ? chat : [];
  const latestCheckpoint = findLatestFullCheckpoint_ACU(safeChat, isolationKey);
  const previousEntries = getLogEntriesAfterLatestCheckpoint_ACU(safeChat, isolationKey);
  const previousOperations = previousEntries.flatMap(entry => entry.operations || []);
  const fullCheckpointSource = currentData || latestCheckpoint?.checkpoint?.data || {};
  const fullCheckpointBytes = Math.max(1, safeJsonByteLength_ACU(fullCheckpointSource));
  const cumulativeOperationBytes = safeJsonByteLength_ACU(previousOperations);
  const cumulativeOperationCount = countOperationUnits_ACU(previousOperations);

  return {
    ...(latestCheckpoint ? {
      latestCheckpointMessageIndex: latestCheckpoint.index,
      latestCheckpointAiFloor: countAiFloor_ACU(safeChat, latestCheckpoint.index),
    } : {}),
    entryCountAfterCheckpoint: previousEntries.length,
    cumulativeOperationBytes,
    cumulativeOperationCount,
    fullCheckpointBytes,
    nextWriteKind: latestCheckpoint ? 'incremental' : 'full',
    config,
  };
}

function normalizeKeys_ACU(keys: string[] | null | undefined, data?: TableDataObject_ACU): string[] {
  if (!Array.isArray(keys)) return [];
  return [...new Set(keys.filter(key => typeof key === 'string' && key.startsWith('sheet_') && (!data || Boolean(data[key]))))];
}

function collectScopedAfterDataSheetKeys_ACU(options: PersistTableMutationV2Options_ACU): string[] | null {
  const keys = new Set<string>();
  const addKeys = (values: unknown): void => {
    if (!Array.isArray(values)) return;
    values.forEach(value => {
      if (typeof value === 'string' && value.startsWith('sheet_')) keys.add(value);
    });
  };
  addKeys(options.filledSheetKeys);
  addKeys(options.candidateChangedSheetKeys);
  addKeys(options.groupKeys);
  addKeys(options.replaceExistingIncremental?.targetSheetKeys);

  for (const operation of options.operations || []) {
    if (!operation || typeof operation !== 'object') return null;
    switch (operation.kind) {
      case 'sql_sheet_batch':
      case 'row_upsert':
      case 'row_delete':
      case 'meta_update':
      case 'sheet_schema_migrate':
      case 'sheet_replace': {
        const sheetKey = operation.sheetKey;
        if (typeof sheetKey !== 'string' || !sheetKey.startsWith('sheet_')) return null;
        keys.add(sheetKey);
        break;
      }
      case 'data_replace':
      case 'sql_batch':
      case 'table_edit_dsl':
      default:
        return null;
    }
  }
  return [...keys];
}

function clonePersistAfterData_ACU(
  options: PersistTableMutationV2Options_ACU,
  requiresFullSnapshot: boolean,
): TableDataObject_ACU {
  if (requiresFullSnapshot) return deepClone_ACU(options.afterData);
  const sheetKeys = collectScopedAfterDataSheetKeys_ACU(options);
  if (sheetKeys === null) return deepClone_ACU(options.afterData);
  const projected: TableDataObject_ACU = {} as TableDataObject_ACU;
  if (Object.prototype.hasOwnProperty.call(options.afterData, 'mate')) {
    (projected as any).mate = deepClone_ACU((options.afterData as any).mate);
  }
  sheetKeys.forEach(sheetKey => {
    if (Object.prototype.hasOwnProperty.call(options.afterData, sheetKey)) {
      (projected as any)[sheetKey] = deepClone_ACU((options.afterData as any)[sheetKey]);
    }
  });
  return projected;
}

function normalizeOperations_ACU(
  operations: TableMutationOperationV2_ACU[] | null | undefined,
  afterData: TableDataObject_ACU,
  source: TableMutationSourceV2_ACU,
  allowImportDataReplaceFallback: boolean,
): TableMutationOperationV2_ACU[] {
  if (Array.isArray(operations) && operations.length > 0) {
    return deepClone_ACU(operations);
  }
  if (source === 'import' && allowImportDataReplaceFallback) {
    return [{
      kind: 'data_replace',
      data: deepClone_ACU(afterData),
      reason: 'import',
    }];
  }
  return [];
}

function getOrInitV2Frame_ACU(isolatedData: Record<string, any>, isolationKey: string): TableStorageFrameV2_ACU {
  const tagData = isolatedData[isolationKey];
  if (isV2TagData_ACU(tagData)) {
    return tagData.storageFrame;
  }

  const nextTagData: any = {
    storageFrame: {
      version: 2,
      logEntries: [],
    },
    _acu_storage_version: 2,
  };

  if (tagData?.summaryVectorIndexState !== undefined) {
    nextTagData.summaryVectorIndexState = tagData.summaryVectorIndexState;
  }
  if (tagData?.summaryVectorIndexManifest !== undefined) {
    nextTagData.summaryVectorIndexManifest = tagData.summaryVectorIndexManifest;
  }
  const existingMirror = tagData?.storageFrame?.summaryVectorIndexFrame;
  if (existingMirror !== undefined && existingMirror !== null && typeof existingMirror === 'object') {
    nextTagData.storageFrame.summaryVectorIndexFrame = existingMirror;
  }

  isolatedData[isolationKey] = nextTagData;
  return nextTagData.storageFrame;
}

function isObjectRecord_ACU(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

type TemplateCommitStorageState_ACU =
  | { kind: 'pristine_without_checkpoint' }
  | { kind: 'existing_full_checkpoint'; checkpoint: { message: any; index: number; checkpoint: TableCheckpointV2_ACU } }
  | { kind: 'legacy_persisted_data'; details: string[] }
  | { kind: 'orphan_v2_artifacts'; details: string[] }
  | {
    kind: 'template_only_root';
    checkpoint: { message: any; index: number; checkpoint: TableCheckpointV2_ACU };
    details: string[];
  };

function sheetIsHeaderOnly_ACU(sheet: unknown): boolean {
  if (!isObjectRecord_ACU(sheet)) return false;
  const content = (sheet as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  return content.length <= 1;
}

export function frameHasSuffixReplayArtifact_ACU(frame: TableStorageFrameV2_ACU): boolean {
  if ((frame.logEntries || []).length > 0) return true;
  if (frame.manualRefillProgress !== undefined) return true;
  const hasOwnFullCheckpoint = frame.checkpoint?.kind === 'full';
  for (const checkpoint of Object.values(frame.perSheetCheckpoints || {})) {
    if (!hasOwnFullCheckpoint) return true;
    if ((checkpoint as TableSheetCheckpointV2_ACU)?.timeline !== undefined) return true;
  }
  const hr = frame.headRevision;
  const hasHeadRevision = hr !== undefined && hr !== null && (typeof hr !== 'string' || hr.length > 0);
  if (hasHeadRevision && !hasOwnFullCheckpoint) return true;
  return false;
}

function classifyAsTemplateOnlyRoot_ACU(
  chat: any[],
  isolationKey: string,
  checkpoint: { message: any; index: number; checkpoint: TableCheckpointV2_ACU },
  frame: TableStorageFrameV2_ACU,
): { kind: 'template_only_root'; checkpoint: { message: any; index: number; checkpoint: TableCheckpointV2_ACU }; details: string[] } | null {
  const details: string[] = [];
  const fullIndices = collectV2FullCheckpointIndices_ACU(chat, isolationKey);
  if (fullIndices.length !== 1) {
    details.push(`full_checkpoint_count=${fullIndices.length}`);
    return null;
  }
  if (fullIndices[0] !== checkpoint.index) {
    details.push(`latest_full_checkpoint_index=${fullIndices[0]} !== ${checkpoint.index}`);
    return null;
  }
  if (!['init', 'migration'].includes(checkpoint.checkpoint.reason)) {
    details.push(`reason=${checkpoint.checkpoint.reason}`);
    return null;
  }
  if (!validateCanonicalCheckpoint_ACU(checkpoint.checkpoint).valid) {
    details.push('canonical_invalid');
    return null;
  }
  const data = checkpoint.checkpoint.data;
  if (!isObjectRecord_ACU(data)) {
    details.push('checkpoint_data_not_object');
    return null;
  }
  const sheetKeys = Object.keys(data).filter(key => key.startsWith('sheet_'));
  if (sheetKeys.length === 0) {
    details.push('no_sheet_keys');
    return null;
  }
  if (sheetKeys.some(key => !sheetIsHeaderOnly_ACU(data[key]))) {
    details.push('checkpoint_has_data_rows');
    return null;
  }
  if (!Array.isArray(frame.logEntries) || frame.logEntries.length > 0) {
    details.push('log_entries_non_empty');
    return null;
  }
  const perSheet = frame.perSheetCheckpoints || {};
  if (!isObjectRecord_ACU(perSheet)) {
    details.push('per_sheet_checkpoints_malformed');
    return null;
  }
  for (const sheetKey of Object.keys(perSheet)) {
    const sheetCheckpoint = perSheet[sheetKey] as TableSheetCheckpointV2_ACU;
    if (!isObjectRecord_ACU(sheetCheckpoint)) {
      details.push(`per_sheet_${sheetKey}_malformed`);
      return null;
    }
    if (sheetCheckpoint.timeline !== undefined) {
      details.push(`per_sheet_${sheetKey}_has_timeline`);
      return null;
    }
    if (!sheetIsHeaderOnly_ACU(sheetCheckpoint.data)) {
      details.push(`per_sheet_${sheetKey}_has_data_rows`);
      return null;
    }
  }
  for (let index = checkpoint.index + 1; index < chat.length; index += 1) {
    const message = chat[index];
    if (!message || message.is_user) continue;
    const tagData = readIsolatedTagData_ACU(message, isolationKey) as any;
    if (!isV2TagData_ACU(tagData)) continue;
    if (frameHasSuffixReplayArtifact_ACU(tagData.storageFrame)) {
      details.push(`suffix_artifact_after_root=${index}`);
      return null;
    }
  }
  return { kind: 'template_only_root', checkpoint, details };
}

function classifyTemplateCommitStorageState_ACU(
  chat: any[],
  isolationKey: string,
): TemplateCommitStorageState_ACU {
  const legacyDetails: string[] = [];
  const v2FrameWithoutCheckpointDetails: string[] = [];
  const orphanDetails: string[] = [];
  let latestCheckpoint: { message: any; index: number; checkpoint: TableCheckpointV2_ACU } | null = null;
  const isolationConfig = {
    enabled: settings_ACU.dataIsolationEnabled,
    code: settings_ACU.dataIsolationCode,
  };

  for (let index = 0; index < chat.length; index += 1) {
    const message = chat[index];
    if (!message || message.is_user) continue;
    const tagData = readIsolatedTagData_ACU(message, isolationKey) as any;
    if (isLegacyV1TagData_ACU(tagData) || hasLegacyTopLevelTableData_ACU(message, isolationConfig)) {
      legacyDetails.push(`message#${index}`);
      continue;
    }
    if (isV2TagData_ACU(tagData)) {
      if (tagData.storageFrame.checkpoint?.kind === 'full') {
        latestCheckpoint = { message, index, checkpoint: tagData.storageFrame.checkpoint };
      } else {
        v2FrameWithoutCheckpointDetails.push(`message#${index}: V2 storage frame has no full checkpoint`);
      }
      continue;
    }
    if (hasV2HistoryMarker_ACU(tagData)) {
      orphanDetails.push(`message#${index}: malformed V2 storage marker`);
    }
  }

  if (legacyDetails.length > 0) return { kind: 'legacy_persisted_data', details: legacyDetails };
  if (latestCheckpoint) {
    const isolatedContainer = readIsolatedDataContainer_ACU(latestCheckpoint.message);
    const frame = isolatedContainer?.[isolationKey]?.storageFrame;
    if (isObjectRecord_ACU(frame)) {
      const templateOnlyRoot = classifyAsTemplateOnlyRoot_ACU(chat, isolationKey, latestCheckpoint, frame);
      if (templateOnlyRoot) return templateOnlyRoot;
    }
    return { kind: 'existing_full_checkpoint', checkpoint: latestCheckpoint };
  }
  if (v2FrameWithoutCheckpointDetails.length > 0) {
    return { kind: 'orphan_v2_artifacts', details: [...v2FrameWithoutCheckpointDetails, ...orphanDetails] };
  }
  if (orphanDetails.length > 0) return { kind: 'orphan_v2_artifacts', details: orphanDetails };
  return { kind: 'pristine_without_checkpoint' };
}

function classifyTemplateCommitStorageStateAfterDeletedSheets_ACU(
  chat: any[],
  isolationKey: string,
  deletedSheetKeys: string[],
): TemplateCommitStorageState_ACU {
  if (deletedSheetKeys.length === 0) return classifyTemplateCommitStorageState_ACU(chat, isolationKey);
  const simulatedChat = cloneChatWithTableFields_ACU(chat);
  for (const message of simulatedChat) {
    if (isDataBearingMessage_ACU(message)) purgeSheetKeysFromMessage_ACU(message, deletedSheetKeys);
  }
  return classifyTemplateCommitStorageState_ACU(simulatedChat, isolationKey);
}

export async function demoteTemplateOnlyRootToScopeOnly_ACU(options: {
  isolationKey?: string;
  requestId?: string;
} = {}): Promise<{ ok: boolean; reason?: string; demoted?: boolean; noReplayRoot?: boolean }> {
  const isolationKey = options.isolationKey ?? getCurrentIsolationKey_ACU();
  try {
    return await runTableWriteTransaction_ACU({
      source: 'system_cleanup',
      reason: 'demoteTemplateOnlyRootToScopeOnly',
      isolationKey,
      writeSet: [{ kind: 'all' }],
      maintenanceMode: 'exclusive',
    }, async () => {
      const chat = getChatArray_ACU();
      if (!Array.isArray(chat) || chat.length === 0) {
        return {
          ok: false,
          demoted: false,
          noReplayRoot: true,
          reason: '聊天记录为空，不存在任何回放根，无需降级。',
        };
      }
      const storageState = classifyTemplateCommitStorageState_ACU(chat, isolationKey);
      if (storageState.kind !== 'template_only_root') {
        const noReplayRoot = storageState.kind === 'pristine_without_checkpoint'
          || storageState.kind === 'orphan_v2_artifacts';
        if (storageState.kind === 'orphan_v2_artifacts') {
          logWarn_ACU(`[V2 Persist] 无回放根可降级，但检测到悬空 V2 artifact: isolationKey=${isolationKey}, details=${storageState.details.join(', ')}。`);
        }
        return {
          ok: false,
          demoted: false,
          noReplayRoot,
          reason: storageState.kind === 'existing_full_checkpoint'
            ? '检测到含真实数据或后缀 artifact 的 full checkpoint，无法安全移除回放根，拒绝降级，零写入。'
            : storageState.kind === 'legacy_persisted_data'
              ? `检测到 legacy 表格数据（${storageState.details.join(', ')}）与 pristine 判定冲突，拒绝降级，零写入。`
              : `当前状态为 ${storageState.kind}，不存在需要降级的回放根。`,
        };
      }

      const { message: rootMessage, index: rootIndex, checkpoint: rootCheckpoint } = storageState.checkpoint;
      const isolatedContainer = readIsolatedDataContainer_ACU(rootMessage) || {};
      const tagData = isolatedContainer[isolationKey] as any;
      if (!isV2TagData_ACU(tagData) || !isObjectRecord_ACU(tagData.storageFrame)) {
        return { ok: false, demoted: false, reason: 'template_only_root 帧结构异常，拒绝降级，零写入。' };
      }
      const sourceFrame = tagData.storageFrame as TableStorageFrameV2_ACU;
      const backupFrame = deepClone_ACU(sourceFrame);

      const candidateChat = cloneChatWithTableFields_ACU(chat);
      const candidateContainer = readIsolatedDataContainer_ACU(candidateChat[rootIndex]) || {};
      const backupTagData = candidateContainer[isolationKey];
      if (!backupTagData || typeof backupTagData !== 'object' || !isObjectRecord_ACU(backupTagData.storageFrame)) {
        return { ok: false, demoted: false, reason: 'template_only_root 降级候选 tagData 缺失，拒绝写入，零写入。' };
      }
      backupTagData.recoveryBackup = {
        version: 1,
        createdAt: Date.now(),
        recoveryKind: 'demoted_template_only_root',
        sourceMessageIndex: rootIndex,
        storageFrame: backupFrame,
      } satisfies TableV2RecoveryBackup_ACU;
      const candidateTagData = candidateContainer[isolationKey] as any;
      if (!isV2TagData_ACU(candidateTagData) || !isObjectRecord_ACU(candidateTagData.storageFrame)) {
        return { ok: false, demoted: false, reason: 'template_only_root 候选帧结构异常，拒绝降级，零写入。' };
      }
      const candidateFrame = candidateTagData.storageFrame as TableStorageFrameV2_ACU;
      delete candidateFrame.checkpoint;
      delete candidateFrame.perSheetCheckpoints;
      delete candidateFrame.headRevision;
      const candidateRemainingKeys = Object.keys(candidateFrame);
      const candidateIsEmptyFrame = candidateRemainingKeys.length === 0
        || (candidateRemainingKeys.length === 1 && candidateRemainingKeys[0] === 'version');
      if (candidateIsEmptyFrame) {
        delete candidateContainer[isolationKey];
        if (Object.keys(candidateContainer).length === 0) delete candidateChat[rootIndex].TavernDB_ACU_IsolatedData;
        else candidateChat[rootIndex].TavernDB_ACU_IsolatedData = candidateContainer;
      } else {
        candidateChat[rootIndex].TavernDB_ACU_IsolatedData = candidateContainer;
      }

      let replayAfter;
      try {
        replayAfter = await loadTableStateFromFramesV2Detailed_ACU(candidateChat, isolationKey, {
          updateRuntimeState: false,
          compatibilityMode: 'disabled',
        });
      } catch (error: any) {
        return { ok: false, demoted: false, reason: `template_only_root 降级后候选 replay 校验失败：${error?.message || String(error)}` };
      }
      if (!replayAfter) {
        const templateBaseline = resolveHeaderOnlyTemplateSnapshot_ACU(chat, isolationKey);
        if (!templateBaseline) {
          return { ok: false, demoted: false, reason: 'template_only_root 降级后候选 replay 无法校验，且当前模板基线不可得，拒绝降级，零写入。' };
        }
        replayAfter = { data: templateBaseline, baseKind: 'temporary_template_baseline' };
      }
      if (replayAfter.requiresCheckpointConvergence || replayAfter.compatibilityRepairs?.length) {
        return { ok: false, demoted: false, reason: 'template_only_root 降级后候选 replay 仍依赖兼容修复，拒绝降级，零写入。' };
      }

      const afterFingerprint = getTableDataFingerprint_ACU(projectHeaderOnlyReplayComparableData_ACU(replayAfter.data));
      const expectedFingerprint = getTableDataFingerprint_ACU(projectHeaderOnlyReplayComparableData_ACU(rootCheckpoint.data as TableDataObject_ACU));
      if (afterFingerprint !== expectedFingerprint) {
        const diffDetails = diffHeaderOnlyReplayStructures_ACU(rootCheckpoint.data as TableDataObject_ACU, replayAfter.data);
        const detailText = diffDetails.length > 0 ? `（${diffDetails.join('; ')}）` : '';
        return { ok: false, demoted: false, reason: `template_only_root 降级后候选 replay 与原 checkpoint 表结构不一致，已拒绝写入；请先执行 V2 恢复诊断。${detailText}` };
      }

      const candidateFinalContainer = candidateChat[rootIndex].TavernDB_ACU_IsolatedData;
      const hadRootIsolatedData = Object.prototype.hasOwnProperty.call(rootMessage, 'TavernDB_ACU_IsolatedData');
      const previousRootIsolatedData = rootMessage.TavernDB_ACU_IsolatedData;
      const hadRootIdentity = Object.prototype.hasOwnProperty.call(rootMessage, 'TavernDB_ACU_Identity');
      const previousRootIdentity = rootMessage.TavernDB_ACU_Identity;
      if (candidateFinalContainer === undefined) delete rootMessage.TavernDB_ACU_IsolatedData;
      else rootMessage.TavernDB_ACU_IsolatedData = candidateFinalContainer;
      writeMessageIdentity_ACU(rootMessage, {
        enabled: settings_ACU.dataIsolationEnabled,
        code: settings_ACU.dataIsolationCode,
      });

      try {
        await saveChatToHostStrict_ACU();
      } catch (error) {
        if (hadRootIsolatedData) rootMessage.TavernDB_ACU_IsolatedData = previousRootIsolatedData;
        else delete rootMessage.TavernDB_ACU_IsolatedData;
        if (hadRootIdentity) rootMessage.TavernDB_ACU_Identity = previousRootIdentity;
        else delete rootMessage.TavernDB_ACU_Identity;
        throw error;
      }
      logDebug_ACU(`[V2 Persist] template_only_root 降级完成: requestId=${options.requestId || 'unknown'}, rootIndex=${rootIndex}, reason=${rootCheckpoint.reason}, fingerprint=${afterFingerprint}。`);
      return { ok: true, demoted: true };
    });
  } catch (error: any) {
    return { ok: false, demoted: false, reason: error?.message || String(error) };
  }
}



function isPlainObjectRecord_ACU(value: unknown): value is Record<string, any> {
  if (!isObjectRecord_ACU(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function logEntryConflictsWithSheetCheckpoint_ACU(entry: TableMutationLogEntryV2_ACU, sheetKey: string): boolean {
  if ([...(entry.filledSheetKeys || []), ...(entry.changedSheetKeys || []), ...(entry.groupKeys || [])].includes(sheetKey)) {
    return true;
  }

  for (const operation of entry.operations || []) {
    if (operation.kind === 'data_replace' || operation.kind === 'sql_batch' || operation.kind === 'table_edit_dsl') {
      return true;
    }
    if ('sheetKey' in operation && operation.sheetKey === sheetKey) {
      return true;
    }
  }

  return (entry.patches || []).some(patch => patch.sheetKey === sheetKey);
}

function getValidatedFrameLastLogSeq_ACU(frame: TableStorageFrameV2_ACU): number {
  let previousSeq = -1;
  for (const [index, entry] of frame.logEntries.entries()) {
    const seq = entry?.seq;
    if (!Number.isInteger(seq) || seq < 0) {
      throw new Error(`V2 当前楼层模板提交包含非法 log seq: index=${index}, seq=${String(seq)}。`);
    }
    if (seq <= previousSeq) {
      throw new Error(`V2 当前楼层模板提交要求 log seq 唯一且严格递增: previous=${previousSeq}, current=${seq}。`);
    }
    previousSeq = seq;
  }
  return Math.max(0, previousSeq);
}

function checkpointDataContainsSheet_ACU(checkpoint: TableCheckpointV2_ACU | null | undefined, sheetKey: string): boolean {
  return Boolean(checkpoint?.data && Object.prototype.hasOwnProperty.call(checkpoint.data, sheetKey));
}

function recordContainsSheet_ACU(value: unknown, sheetKey: string): boolean {
  return isObjectRecord_ACU(value) && Object.prototype.hasOwnProperty.call(value, sheetKey);
}

function hasV2HistoryMarker_ACU(tagData: unknown): boolean {
  return hasV2TableHistoryEvidence_ACU(tagData);
}

const CHECKPOINT_REASONS_FOR_INTRODUCTION_HISTORY_ACU = new Set([
  'init', 'periodic', 'manual', 'schema_change', 'compaction', 'import', 'migration', 'integrity_repair',
]);

function isFiniteNonNegativeNumber_ACU(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isFiniteNonNegativeInteger_ACU(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

const HISTORY_GLOBAL_ARTIFACT_KINDS_ACU = new Set<string>(['sql_batch', 'table_edit_dsl']);

function isStringArray_ACU(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function eventIsValidForIntroductionHistory_ACU(value: unknown): boolean {
  return value === undefined || (
    isObjectRecord_ACU(value)
    && isStringArray_ACU(value.filledSheetKeys)
    && isStringArray_ACU(value.changedSheetKeys)
    && (value.groupKeys === undefined || isStringArray_ACU(value.groupKeys))
    && (value.requestId === undefined || typeof value.requestId === 'string')
    && (value.batchId === undefined || typeof value.batchId === 'string')
    && (value.error === undefined || typeof value.error === 'string')
  );
}

function scheduleSummaryIsValidForIntroductionHistory_ACU(value: unknown): boolean {
  return value === undefined || (
    isObjectRecord_ACU(value)
    && Object.values(value).every(summary => isObjectRecord_ACU(summary)
      && (summary.lastFilledAiFloor === undefined || isFiniteNonNegativeNumber_ACU(summary.lastFilledAiFloor))
      && (summary.lastChangedAiFloor === undefined || isFiniteNonNegativeNumber_ACU(summary.lastChangedAiFloor)))
  );
}

function manualRefillProgressIsValidForIntroductionHistory_ACU(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isObjectRecord_ACU(value) || value.kind !== 'manual_refill') return false;
  const legacyStatus = value.status === 'in_progress' || value.status === 'complete';
  const commonFieldsAreValid = isStringArray_ACU(value.selectedSheetKeys)
    && Array.isArray(value.contextMessageIndices) && value.contextMessageIndices.every(Number.isInteger)
    && ['originalStartMessageIndex', 'targetMessageIndex', 'batchSize', 'completedUntilMessageIndex', 'updatedAt']
      .every(key => isFiniteNonNegativeNumber_ACU(value[key]))
    && (value.completedSheetMessageIndexByKey === undefined || (
      isObjectRecord_ACU(value.completedSheetMessageIndexByKey)
      && Object.values(value.completedSheetMessageIndexByKey).every(Number.isInteger)
    ));
  if (!commonFieldsAreValid) return false;
  if (value.version === undefined) return legacyStatus;
  return value.version === 2
    && ['planned', 'collecting', 'committing', 'committed', 'stopped', 'failed', 'sync_pending', 'complete'].includes(value.status)
    && typeof value.runId === 'string' && value.runId.length > 0
    && (value.mode === 'refill' || value.mode === 'catch_up')
    && isFiniteNonNegativeNumber_ACU(value.targetAiFloor)
    && typeof value.planSignature === 'string'
    && ['waveIndex', 'bucketIndex', 'totalWaves', 'totalBuckets'].every(key => isFiniteNonNegativeInteger_ACU(value[key]))
    && (value.lastError === undefined || typeof value.lastError === 'string');
}

function timelineIsValidForIntroductionHistory_ACU(value: unknown): boolean {
  return value === undefined || (
    isObjectRecord_ACU(value)
    && (value.kind === 'sheet_introduction' || value.kind === 'sheet_rebase'
      || value.kind === 'sheet_reveal' || value.kind === 'sheet_hide')
    && Number.isInteger(value.activateAtMessageIndex) && value.activateAtMessageIndex >= 0
    && Number.isInteger(value.afterSeq) && value.afterSeq >= 0
  );
}

function sheetIsValidForIntroductionHistory_ACU(value: unknown): boolean {
  return isObjectRecord_ACU(value)
    && typeof value.uid === 'string'
    && typeof value.name === 'string'
    && isObjectRecord_ACU(value.sourceData)
    && Array.isArray(value.content)
    && value.content.every(row => Array.isArray(row) && row.every(cell => cell === null || typeof cell === 'string'))
    && isObjectRecord_ACU(value.updateConfig)
    && isObjectRecord_ACU(value.exportConfig)
    && typeof value.orderNo === 'number' && Number.isFinite(value.orderNo);
}

function schemaDescriptorIsValidForIntroductionHistory_ACU(value: unknown, version: 1 | 2): boolean {
  if (!isObjectRecord_ACU(value)
    || value.descriptorVersion !== version
    || !['uid', 'tableName', 'ddl', 'normalizedSql', 'tableSuffix'].every(key => typeof value[key] === 'string')
    || !Array.isArray(value.headers) || !value.headers.every(header => header === null || typeof header === 'string')
    || !isStringArray_ACU(value.tableConstraints)
    || !Array.isArray(value.columns)
  ) return false;

  return value.columns.every(column => isObjectRecord_ACU(column)
    && isFiniteNonNegativeInteger_ACU(column.index)
    && ['physicalName', 'displayHeader', 'normalizedDefinition'].every(key => typeof column[key] === 'string')
    && (version === 1 || column.defaultExpression === null || typeof column.defaultExpression === 'string'));
}

function migrationIsValidForIntroductionHistory_ACU(operation: Record<string, any>): boolean {
  if (typeof operation.sheetKey !== 'string'
    || ![1, 2].includes(operation.contractVersion)
    || typeof operation.beforeSchemaDigest !== 'string'
    || typeof operation.targetSchemaDigest !== 'string'
    || !schemaDescriptorIsValidForIntroductionHistory_ACU(operation.beforeSchema, operation.contractVersion)
    || !schemaDescriptorIsValidForIntroductionHistory_ACU(operation.targetSchema, operation.contractVersion)
  ) return false;

  if (operation.contractVersion === 1) {
    return Array.isArray(operation.columnChanges)
      && operation.columnChanges.every(change => isObjectRecord_ACU(change)
        && ['rename_display', 'add', 'drop'].includes(change.kind)
        && typeof change.physicalName === 'string'
        && ((change.kind === 'rename_display' && typeof change.fromHeader === 'string' && typeof change.toHeader === 'string')
          || (change.kind === 'add' && typeof change.header === 'string' && isFiniteNonNegativeInteger_ACU(change.index))
          || (change.kind === 'drop' && typeof change.header === 'string' && isFiniteNonNegativeInteger_ACU(change.index))))
      && isObjectRecord_ACU(operation.migrationPolicy)
      && typeof operation.migrationPolicy.destructiveChangeConfirmed === 'boolean';
  }

  return Array.isArray(operation.physicalColumnMappings)
    && operation.physicalColumnMappings.every(mapping => isObjectRecord_ACU(mapping)
      && typeof mapping.fromPhysicalName === 'string' && typeof mapping.toPhysicalName === 'string')
    && isObjectRecord_ACU(operation.fills)
    && Array.isArray(operation.conversions)
    && operation.conversions.every(conversion => isObjectRecord_ACU(conversion)
      && typeof conversion.fromPhysicalName === 'string'
      && typeof conversion.toPhysicalName === 'string'
      && isObjectRecord_ACU(conversion.policy)
      && ['identity', 'stringify', 'integer_strict', 'real_strict'].includes(conversion.policy.kind))
    && isObjectRecord_ACU(operation.dryRun)
    && ['convertedRowCount', 'failedRowCount', 'lossyRowCount'].every(key => isFiniteNonNegativeInteger_ACU(operation.dryRun[key]))
    && isObjectRecord_ACU(operation.migrationPolicy)
    && typeof operation.migrationPolicy.destructiveChangeConfirmed === 'boolean'
    && typeof operation.migrationPolicy.lossyConversionConfirmed === 'boolean';
}

function logEntryIsValidForIntroductionHistory_ACU(value: unknown): value is Record<string, any> {
  return isObjectRecord_ACU(value)
    && Array.isArray(value.operations)
    && (value.patches === undefined || Array.isArray(value.patches));
}

function checkpointIsValidForIntroductionHistory_ACU(value: unknown): value is TableCheckpointV2_ACU {
  return isObjectRecord_ACU(value)
    && value.kind === 'full'
    && isFiniteNonNegativeNumber_ACU(value.createdAt)
    && typeof value.reason === 'string' && CHECKPOINT_REASONS_FOR_INTRODUCTION_HISTORY_ACU.has(value.reason)
    && isObjectRecord_ACU(value.data)
    && scheduleSummaryIsValidForIntroductionHistory_ACU(value.scheduleSummary)
    && eventIsValidForIntroductionHistory_ACU(value.event)
    && manualRefillProgressIsValidForIntroductionHistory_ACU(value.manualRefillProgress);
}

function sheetCheckpointMapIsValidForIntroductionHistory_ACU(value: unknown): value is Record<string, TableSheetCheckpointV2_ACU> {
  return isObjectRecord_ACU(value)
    && Object.entries(value).every(([sheetKey, checkpoint]) => (
      sheetKey.startsWith('sheet_')
      && isObjectRecord_ACU(checkpoint)
      && checkpoint.kind === 'sheet_full'
      && checkpoint.sheetKey === sheetKey
      && isFiniteNonNegativeNumber_ACU(checkpoint.createdAt)
      && typeof checkpoint.reason === 'string' && CHECKPOINT_REASONS_FOR_INTRODUCTION_HISTORY_ACU.has(checkpoint.reason)
      && isObjectRecord_ACU(checkpoint.data)
      && scheduleSummaryIsValidForIntroductionHistory_ACU(checkpoint.scheduleSummary)
      && eventIsValidForIntroductionHistory_ACU(checkpoint.event)
      && manualRefillProgressIsValidForIntroductionHistory_ACU(checkpoint.manualRefillProgress)
      && (checkpoint.baseRevision === undefined || checkpoint.baseRevision === null || typeof checkpoint.baseRevision === 'string')
      && timelineIsValidForIntroductionHistory_ACU(checkpoint.timeline)
    ));
}

function operationContainsOrCannotDisproveSheet_ACU(operation: unknown, sheetKey: string): boolean {
  if (!isObjectRecord_ACU(operation)) return true;
  switch (operation.kind) {
    case 'data_replace':
      return !isObjectRecord_ACU(operation.data) || recordContainsSheet_ACU(operation.data, sheetKey);
    case 'sql_sheet_batch':
      return typeof operation.sheetKey !== 'string'
        || !isStringArray_ACU(operation.statements)
        || (operation.params !== undefined && (!Array.isArray(operation.params)
          || !operation.params.every(params => Array.isArray(params)
            && params.every(value => value === null || typeof value === 'string' || typeof value === 'number'))))
        || (operation.tableName !== undefined && typeof operation.tableName !== 'string')
        || (operation.reason !== undefined && !['manual_crud', 'import', 'system'].includes(operation.reason))
        || operation.sheetKey === sheetKey;
    case 'sheet_replace':
      return typeof operation.sheetKey !== 'string'
        || !sheetIsValidForIntroductionHistory_ACU(operation.sheet)
        || !['manual_crud', 'import', 'system'].includes(operation.reason)
        || operation.sheetKey === sheetKey;
    case 'sheet_schema_migrate':
      return !migrationIsValidForIntroductionHistory_ACU(operation) || operation.sheetKey === sheetKey;
    case 'row_upsert':
      return typeof operation.sheetKey !== 'string'
        || typeof operation.rowId !== 'string'
        || !Array.isArray(operation.cells) || !operation.cells.every(value => value === null || typeof value === 'string')
        || operation.sheetKey === sheetKey;
    case 'row_delete':
      return typeof operation.sheetKey !== 'string'
        || typeof operation.rowId !== 'string'
        || operation.sheetKey === sheetKey;
    case 'meta_update':
      return typeof operation.sheetKey !== 'string'
        || !isObjectRecord_ACU(operation.meta)
        || operation.sheetKey === sheetKey;
    default:
      return true;
  }
}

function patchContainsOrCannotDisproveSheet_ACU(patch: unknown, sheetKey: string): boolean {
  if (!isObjectRecord_ACU(patch)) return true;
  switch (patch.kind) {
    case 'sheet_replace':
      return typeof patch.sheetKey !== 'string'
        || !sheetIsValidForIntroductionHistory_ACU(patch.sheet)
        || !['schema_change', 'unstable_row_id', 'raw_sql_export', 'import', 'fallback'].includes(patch.reason)
        || patch.sheetKey === sheetKey;
    case 'row_upsert':
      return typeof patch.sheetKey !== 'string'
        || typeof patch.rowId !== 'string'
        || !Array.isArray(patch.cells) || !patch.cells.every(value => value === null || typeof value === 'string')
        || patch.sheetKey === sheetKey;
    case 'row_delete':
      return typeof patch.sheetKey !== 'string'
        || typeof patch.rowId !== 'string'
        || patch.sheetKey === sheetKey;
    case 'meta_update':
      return typeof patch.sheetKey !== 'string'
        || !isObjectRecord_ACU(patch.meta)
        || patch.sheetKey === sheetKey;
    default:
      return true;
  }
}

type IntroductionHistoryEvidence_ACU = {
  status: 'absent' | 'present' | 'indeterminate' | 'may_exist';
  sheetKey: string;
  messageIndex?: number;
  artifactKind?: 'frame' | 'checkpoint' | 'per_sheet_checkpoint' | 'operation' | 'patch';
  reason?: string;
};

function introductionHistoryEvidence_ACU(
  chat: any[],
  isolationKey: string,
  maxMessageIndex: number,
  sheetKey: string,
): IntroductionHistoryEvidence_ACU {
  const absent = (): IntroductionHistoryEvidence_ACU => ({ status: 'absent', sheetKey });
  const present = (messageIndex: number, artifactKind: IntroductionHistoryEvidence_ACU['artifactKind']): IntroductionHistoryEvidence_ACU => (
    { status: 'present', sheetKey, messageIndex, artifactKind }
  );
  const indeterminate = (
    messageIndex: number,
    artifactKind: IntroductionHistoryEvidence_ACU['artifactKind'],
    reason: string,
  ): IntroductionHistoryEvidence_ACU => ({ status: 'indeterminate', sheetKey, messageIndex, artifactKind, reason });
  let firstUnattributableGlobal: { messageIndex: number; artifactKind: IntroductionHistoryEvidence_ACU['artifactKind'] } | null = null;
  const noteUnattributableGlobal = (
    messageIndex: number,
    artifactKind: IntroductionHistoryEvidence_ACU['artifactKind'],
  ): void => {
    if (firstUnattributableGlobal === null) firstUnattributableGlobal = { messageIndex, artifactKind };
  };

  for (let messageIndex = 0; messageIndex <= maxMessageIndex; messageIndex += 1) {
    const rawIsolatedData = chat[messageIndex]?.TavernDB_ACU_IsolatedData;
    const isolatedDataFieldType = rawIsolatedData === undefined || rawIsolatedData === null
      ? 'absent'
      : typeof rawIsolatedData === 'string'
        ? 'string'
        : isObjectRecord_ACU(rawIsolatedData)
          ? 'object'
          : 'invalid';
    logDebug_ACU(`[V2 Persist] introduction_history_evidence_field_type: messageIndex=${messageIndex},isolatedDataFieldType=${isolatedDataFieldType}`);
    if (isolatedDataFieldType !== 'object') {
      logWarn_ACU(`[V2 Persist] introduction_history_evidence_field_type_unusual: messageIndex=${messageIndex}, isolatedDataFieldType=${isolatedDataFieldType}`);
    }
    const tagData = readIsolatedTagData_ACU(chat[messageIndex], isolationKey);
    if (!hasV2HistoryMarker_ACU(tagData)) continue;

    const frame = tagData.storageFrame as unknown;
    if (!isObjectRecord_ACU(frame) || frame.version !== 2 || !Array.isArray(frame.logEntries)) {
      return indeterminate(messageIndex, 'frame', 'V2 storage frame 无法解析');
    }
    if (frame.checkpoint !== undefined && !checkpointIsValidForIntroductionHistory_ACU(frame.checkpoint)) {
      return indeterminate(messageIndex, 'checkpoint', 'full checkpoint 无法验证');
    }
    if (checkpointDataContainsSheet_ACU(frame.checkpoint, sheetKey)) return present(messageIndex, 'checkpoint');
    if (frame.perSheetCheckpoints !== undefined && !isObjectRecord_ACU(frame.perSheetCheckpoints)) {
      return indeterminate(messageIndex, 'per_sheet_checkpoint', 'per-sheet checkpoint map 无法解析');
    }
    if (recordContainsSheet_ACU(frame.perSheetCheckpoints, sheetKey)) {
      const checkpoint = (frame.perSheetCheckpoints as Record<string, unknown>)[sheetKey];
      if (!sheetCheckpointMapIsValidForIntroductionHistory_ACU({ [sheetKey]: checkpoint })) {
        return indeterminate(messageIndex, 'per_sheet_checkpoint', '目标 sheet checkpoint 无法验证');
      }
      return present(messageIndex, 'per_sheet_checkpoint');
    }

    for (const entry of frame.logEntries) {
      if (!logEntryIsValidForIntroductionHistory_ACU(entry)) {
        logWarn_ACU(`[V2 Persist] introduction_history_entry_invalid: messageIndex=${messageIndex}, entrySeq=${String((entry as any)?.seq)}`);
        return indeterminate(messageIndex, 'operation', 'mutation log entry 无法验证');
      }

      for (const [operationIndex, operation] of entry.operations.entries()) {
        const operationEvidence = scopedHistoryArtifactEvidence_ACU(operation, sheetKey, operationContainsOrCannotDisproveSheet_ACU);
        if (operationEvidence === 'present') return present(messageIndex, 'operation');
        if (operationEvidence === 'unattributable_global') {
          noteUnattributableGlobal(messageIndex, 'operation');
          continue;
        }
        if (operationEvidence === 'indeterminate') {
          logWarn_ACU(`[V2 Persist] introduction_history_operation_indeterminate: messageIndex=${messageIndex}, entrySeq=${String(entry.seq)}, operationIndex=${operationIndex}`);
          return indeterminate(messageIndex, 'operation', '目标相关 operation 无法验证');
        }
      }

      if (entry.patches === undefined) continue;
      if (!Array.isArray(entry.patches)) return indeterminate(messageIndex, 'patch', 'patch 列表无法解析');
      for (const [patchIndex, patch] of entry.patches.entries()) {
        const patchEvidence = scopedHistoryArtifactEvidence_ACU(patch, sheetKey, patchContainsOrCannotDisproveSheet_ACU);
        if (patchEvidence === 'present') return present(messageIndex, 'patch');
        if (patchEvidence === 'unattributable_global') {
          noteUnattributableGlobal(messageIndex, 'patch');
          continue;
        }
        if (patchEvidence === 'indeterminate') {
          logWarn_ACU(`[V2 Persist] introduction_history_patch_indeterminate: messageIndex=${messageIndex}, entrySeq=${String(entry.seq)}, patchIndex=${patchIndex}`);
          return indeterminate(messageIndex, 'patch', '目标相关 patch 无法验证');
        }
      }
    }
  }
  if (firstUnattributableGlobal !== null) {
    const note = firstUnattributableGlobal as { messageIndex: number; artifactKind: IntroductionHistoryEvidence_ACU['artifactKind'] };
    logDebug_ACU(`[V2 Persist] introduction_history_may_exist: sheetKey=${sheetKey}, messageIndex=${note.messageIndex}, artifact=${note.artifactKind || 'unknown'}。`);
    return {
      status: 'may_exist',
      sheetKey,
      messageIndex: note.messageIndex,
      artifactKind: note.artifactKind,
      reason: '仅存在归属未知的全局 artifact，无法证明或证伪目标表存在',
    };
  }
  return absent();
}

function scopedHistoryArtifactEvidence_ACU(
  artifact: unknown,
  sheetKey: string,
  containsOrCannotDisprove: (artifact: unknown, sheetKey: string) => boolean,
): 'absent' | 'present' | 'indeterminate' | 'unattributable_global' {
  const indeterminateWithDiagnostics = (branch: number, failedField: string): 'indeterminate' => {
    const artifactKind = isObjectRecord_ACU(artifact) ? String((artifact as any).kind) : typeof artifact;
    const hasSheetKey = isObjectRecord_ACU(artifact) && typeof (artifact as any).sheetKey === 'string';
    logWarn_ACU(
      `[V2 Persist] scoped_history_artifact_indeterminate: branch=${branch}, artifactKind=${artifactKind}, hasSheetKey=${hasSheetKey}, sheetKeyMatchesTarget=${hasSheetKey && (artifact as any).sheetKey === sheetKey}, failedField=${failedField}`,
    );
    return 'indeterminate';
  };
  if (!isObjectRecord_ACU(artifact)) return indeterminateWithDiagnostics(1, 'artifact');
  if (artifact.kind === 'data_replace') {
    if (!isObjectRecord_ACU(artifact.data)) return indeterminateWithDiagnostics(2, 'data');
    return recordContainsSheet_ACU(artifact.data, sheetKey) ? 'present' : 'absent';
  }
  if (HISTORY_GLOBAL_ARTIFACT_KINDS_ACU.has(artifact.kind as string)) {
    if ('sheetKey' in artifact) {
      return indeterminateWithDiagnostics(7, 'global_kind_with_forged_sheetKey');
    }
    logDebug_ACU(
      `[V2 Persist] scoped_history_artifact_unattributable_global: artifactKind=${String(artifact.kind)}, targetSheetKey=${sheetKey}`,
    );
    return 'unattributable_global';
  }
  if (typeof artifact.sheetKey !== 'string') return indeterminateWithDiagnostics(3, 'sheetKey');
  if (artifact.sheetKey !== sheetKey) {
    if (artifact.kind === 'sql_sheet_batch') {
      const structureIsValid = Array.isArray(artifact.statements)
        && artifact.statements.every(statement => typeof statement === 'string');
      if (!structureIsValid) return indeterminateWithDiagnostics(4, 'kind_unknown_or_unscoped');
      return 'absent';
    }
    if (['sheet_replace', 'sheet_schema_migrate', 'row_upsert', 'row_delete', 'meta_update'].includes(artifact.kind)) {
      return 'absent';
    }
    return indeterminateWithDiagnostics(4, 'kind_unknown_or_unscoped');
  }
  if (!containsOrCannotDisprove(artifact, sheetKey)) return 'absent';
  if (artifact.kind === 'sql_sheet_batch') {
    const structureIsValid = typeof artifact.sheetKey === 'string'
      && Array.isArray(artifact.statements)
      && artifact.statements.every(statement => typeof statement === 'string')
      && (artifact.params === undefined
        || (Array.isArray(artifact.params)
          && artifact.params.every(params => Array.isArray(params)
            && params.every(value => value === null || typeof value === 'string' || typeof value === 'number'))))
      && (artifact.tableName === undefined || typeof artifact.tableName === 'string');
    return structureIsValid ? 'present' : indeterminateWithDiagnostics(5, 'sql_sheet_batch_structure');
  }
  return containsOrCannotDisprove(artifact, '__acu_history_evidence_sentinel__')
    ? indeterminateWithDiagnostics(6, 'sentinel_unfalsifiable')
    : 'present';
}
type RevealSourceResolution_ACU =
  | { status: 'resolved'; sheetData: Sheet_ACU; sourceKind: 'bounded_replay' | 'current_sheet_checkpoint'; messageIndex: number }
  | { status: 'not_found' }
  | { status: 'indeterminate'; reason: string };

async function resolveRevealSource_ACU(
  chat: any[],
  isolationKey: string,
  maxMessageIndex: number,
  sheetKey: string,
  preferredHideCheckpoint?: unknown,
  currentSheetCheckpoint?: unknown,
): Promise<RevealSourceResolution_ACU> {
  if (isObjectRecord_ACU(preferredHideCheckpoint)) {
    const timeline = (preferredHideCheckpoint as any).timeline;
    const data = (preferredHideCheckpoint as any).data;
    if (isObjectRecord_ACU(timeline) && timeline.kind === 'sheet_hide' && isObjectRecord_ACU(data)) {
      return {
        status: 'resolved',
        sheetData: deepClone_ACU(data) as Sheet_ACU,
        sourceKind: 'current_sheet_checkpoint',
        messageIndex: maxMessageIndex,
      };
    }
  }
  let replayFailureCount = 0;
  for (let boundary = maxMessageIndex; boundary >= 0; boundary -= 1) {
    const tagData = readIsolatedTagData_ACU(chat[boundary], isolationKey);
    if (!hasV2HistoryMarker_ACU(tagData)) continue;
    let replayed: Awaited<ReturnType<typeof loadTableStateFromFramesV2Detailed_ACU>> = null;
    try {
      replayed = await loadTableStateFromFramesV2Detailed_ACU(chat, isolationKey, {
        maxMessageIndex: boundary,
        updateRuntimeState: false,
        compatibilityMode: 'disabled',
      });
    } catch {
      replayFailureCount += 1;
      continue;
    }
    if (replayed && Object.prototype.hasOwnProperty.call(replayed.data, sheetKey)) {
      const candidate = (replayed.data as Record<string, unknown>)[sheetKey];
      if (isObjectRecord_ACU(candidate)) {
        return {
          status: 'resolved',
          sheetData: deepClone_ACU(candidate) as Sheet_ACU,
          sourceKind: 'bounded_replay',
          messageIndex: boundary,
        };
      }
      return { status: 'indeterminate', reason: `bounded replay 返回了非对象 sheet：messageIndex=${boundary}` };
    }
  }
  if (isObjectRecord_ACU(currentSheetCheckpoint)) {
    const checkpointData = currentSheetCheckpoint.data;
    if (isObjectRecord_ACU(checkpointData)) {
      return {
        status: 'resolved',
        sheetData: deepClone_ACU(checkpointData) as Sheet_ACU,
        sourceKind: 'current_sheet_checkpoint',
        messageIndex: maxMessageIndex,
      };
    }
    return { status: 'indeterminate', reason: '当前目标 sheet checkpoint 缺少对象 data' };
  }
  if (replayFailureCount > 0) {
    return { status: 'indeterminate', reason: `无法完成 ${replayFailureCount} 个 bounded replay 边界` };
  }
  return { status: 'not_found' };
}



function validateSheetCheckpointInput_ACU(
  options: PersistTableSheetCheckpointV2Options_ACU,
): { createdAt: number; reason: TableCheckpointV2_ACU['reason'] } | { error: string } {
  if (typeof options.sheetKey !== 'string' || !options.sheetKey.startsWith('sheet_')) {
    return { error: 'V2 sheet checkpoint requires a sheetKey beginning with "sheet_".' };
  }
  if (!isObjectRecord_ACU(options.sheetData)) {
    return { error: `V2 sheet checkpoint requires object sheetData for ${options.sheetKey}.` };
  }
  if (!options.reason) {
    return { error: 'V2 sheet checkpoint requires an explicit checkpoint reason.' };
  }
  const createdAt = options.createdAt ?? Date.now();
  if (!Number.isFinite(createdAt) || createdAt < 0) {
    return { error: 'V2 sheet checkpoint requires a finite non-negative createdAt.' };
  }
  return { createdAt, reason: options.reason };
}

async function persistTableMutationLogV2Core_ACU(
  options: PersistTableMutationV2Options_ACU,
): Promise<{ saved: boolean; messageIndex?: number; entry?: TableMutationLogEntryV2_ACU; error?: string }> {
  const chat = getChatArray_ACU();
  if (!chat || chat.length === 0) {
    return { saved: false, error: 'chat history is empty' };
  }

  const target = findTargetAiMessage_ACU(chat, options.targetMessageIndex);
  if (!target) {
    return { saved: false, error: 'no AI message found' };
  }

  const preparationChatIdentity = getActiveChatStorageIdentity_ACU(chat);
  options.transactionContext?.assertFresh?.('persistTableMutationLogV2:before_persist');
  if (!chat[target.index] || chat[target.index] !== target.message || target.message.is_user) {
    return { saved: false, error: 'target AI message changed before persist; abort stale table write.' };
  }

  const isolationKey = options.isolationKey ?? getCurrentIsolationKey_ACU();
  const replacementValidation = normalizeIncrementalReplacement_ACU(options.replaceExistingIncremental, target.index, chat);
  if (replacementValidation && 'error' in replacementValidation) {
    return { saved: false, error: replacementValidation.error };
  }
  const replacement = replacementValidation as { targetMessageIndices: number[]; targetSheetKeys: string[] } | null;
  const hasExistingCheckpoint = hasAnyV2Checkpoint_ACU(chat, isolationKey, target.index);
  const hasCheckpointAnywhere = hasAnyV2Checkpoint_ACU(chat, isolationKey);
  const requiresFullAfterData = !hasCheckpointAnywhere
    || (options.source === 'import' && (!Array.isArray(options.operations) || options.operations.length === 0));
  const afterData = clonePersistAfterData_ACU(options, requiresFullAfterData);
  const normalization = normalizeCanonicalTableRows_ACU(afterData);
  if (normalization.errors.length > 0) {
    return { saved: false, error: `V2 operation log snapshot 行标识不合法：${formatCanonicalRowIssues_ACU(normalization.errors)}` };
  }
  if (normalization.removedRows.length > 0) {
    return { saved: false, error: `V2 operation log snapshot 包含空 row_id 行，拒绝静默删除：${formatCanonicalRowIssues_ACU(normalization.removedRows)}` };
  }
  const filledSheetKeys = normalizeKeys_ACU(options.filledSheetKeys, afterData);
  const candidateChangedSheetKeys = normalizeKeys_ACU(options.candidateChangedSheetKeys, afterData);
  const hasExistingV2Frame = hasAnyV2Frame_ACU(chat, isolationKey, target.index);
  const operations = normalizeOperations_ACU(options.operations, afterData, options.source, hasExistingCheckpoint);
  const effectiveChangedSheetKeys = candidateChangedSheetKeys;
  const hasMetadataOnlyFillEvent = filledSheetKeys.length > 0 || (Array.isArray(options.groupKeys) && options.groupKeys.length > 0);
  const hasManualRefillProgress = Boolean(options.manualRefillProgress || options.manualRefillSession);
  const isManualRefillProgressOnly = operations.length === 0 && !hasMetadataOnlyFillEvent && hasManualRefillProgress;
  const latestFullCheckpoint = findLatestFullCheckpoint_ACU(chat, isolationKey);
  const latestReplayRootIndex = findLatestReplayRootMessageIndex_ACU(chat, isolationKey);
  const writesReplayArtifact = operations.length > 0 || hasMetadataOnlyFillEvent || hasManualRefillProgress || replacement !== null;
  const bothBoundaryReplaysWillRun = hasExistingCheckpoint
    && writesReplayArtifact
    && operations.some(operation => typeof (operation as any)?.sheetKey === 'string'
      && (operation as any).sheetKey.startsWith('sheet_'));
  const boundaryReplayEvidence = bothBoundaryReplaysWillRun
    ? ({} as import('./v2-replay-session').V2ReplayEvidence_ACU)
    : null;
  if (writesReplayArtifact && latestReplayRootIndex !== null && latestReplayRootIndex > target.index) {
    return {
      saved: false,
      error: `V2 write target precedes the latest full checkpoint and would never replay: targetMessageIndex=${target.index}, latestFullCheckpointIndex=${latestReplayRootIndex}.`,
    };
  }
  const hasUnanchoredArtifacts = !hasCheckpointAnywhere
    && hasUnanchoredReplayArtifactsForChatV2_ACU(chat, isolationKey);
  let temporaryBaselineUpgrade = false;
  if (hasUnanchoredArtifacts && !isManualRefillProgressOnly) {
    const replay = await loadTableStateFromFramesV2Detailed_ACU(chat, isolationKey, {
      maxMessageIndex: target.index,
      updateRuntimeState: false,
      yieldBudgetMs: PERSIST_REPLAY_YIELD_BUDGET_MS_ACU,
      ...(options.performanceRunId ? { performanceRunId: options.performanceRunId } : {}),
      ...(options.performanceParentSpanId
        ? { performanceParentSpanId: options.performanceParentSpanId }
        : {}),
      allowTemporaryTemplateBaseline: true,
      compatibilityMode: 'disabled',
    });
    if (!replay || replay.baseKind !== 'temporary_template_baseline'
      || replay.requiresCheckpointConvergence || replay.compatibilityRepairs?.length) {
      return { saved: false, error: 'V2 boundary_replay_failed: 无锚点 artifacts 无法从当前聊天模板建立安全临时基线，已拒绝自动升级。' };
    }
    if (!await verifyTemporaryBaselineUpgrade_ACU(replay.data, operations, afterData)) {
      return { saved: false, error: 'V2 boundary_after_data_mismatch: 临时基线回放与本次 afterData 不一致，已拒绝建立 full checkpoint。' };
    }
    temporaryBaselineUpgrade = true;
  }
  const replacementIsolatedDataByMessageIndex = replacement
    ? buildReplacementPurgedIsolatedDataOverrides_ACU(
      chat,
      isolationKey,
      replacement.targetMessageIndices,
      replacement.targetSheetKeys,
      afterData,
    )
    : new Map<number, Record<string, any>>();
  const preWriteChat = replacementIsolatedDataByMessageIndex.size > 0
    ? buildCandidateChatWithIsolatedDataOverrides_ACU(chat, replacementIsolatedDataByMessageIndex)
    : chat;
  let provisionalConvergenceReplay: Awaited<ReturnType<typeof loadTableStateFromFramesV2Detailed_ACU>> | null = null;
  if (hasExistingCheckpoint && writesReplayArtifact) {
    let replay;
    try {
      replay = await loadTableStateFromFramesV2Detailed_ACU(preWriteChat, isolationKey, {
        maxMessageIndex: target.index,
        updateRuntimeState: false,
        yieldBudgetMs: PERSIST_REPLAY_YIELD_BUDGET_MS_ACU,
        ...(boundaryReplayEvidence ? { replayEvidence: boundaryReplayEvidence } : {}),
        ...(options.performanceRunId ? { performanceRunId: options.performanceRunId } : {}),
        ...(options.performanceParentSpanId
          ? { performanceParentSpanId: options.performanceParentSpanId }
          : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { saved: false, error: `V2 写入前无法验证 provisional replay：${message}` };
    }
    if (replay?.baseKind === 'compat_tolerant_replay') {
      return { saved: false, error: buildCompatReadonlyWriteRejectionMessage_ACU('V2 写入前', replay) };
    }
    if (replay?.requiresCheckpointConvergence || replay?.compatibilityRepairs?.length) {
      if (!replay || !replay.compatibilityRepairs?.length
        || hasStructuralReplayCompatibilityRepairs_ACU(replay.compatibilityRepairs)) {
        return { saved: false, error: 'V2 写入前检测到结构性 replay repair，不能自动收敛或继续写入。' };
      }
      provisionalConvergenceReplay = replay;
    }
  }
  if (!manualRefillProgressIsValidForIntroductionHistory_ACU(options.manualRefillProgress)) {
    return { saved: false, error: 'V2 manualRefillProgress 格式无效，已拒绝写入。' };
  }
  if (isManualRefillProgressOnly && !hasExistingCheckpoint) {
    return {
      saved: false,
      error: 'V2 manualRefillProgress-only write requires an existing full checkpoint anchor.',
    };
  }
  const usesImplicitMigrationCheckpoint = !hasCheckpointAnywhere
    && !temporaryBaselineUpgrade
    && options.checkpointReason === undefined
    && options.source !== 'import'
    && hasExistingV2Frame;
  if (usesImplicitMigrationCheckpoint) {
    return { saved: false, error: 'V2 storage contains frames but no full checkpoint anchor; refusing to create an implicit migration checkpoint at the current write target. Please run V2 recovery diagnostics first.' };
  }
  const initialCheckpointReason: TableCheckpointV2_ACU['reason'] = temporaryBaselineUpgrade
    ? 'integrity_repair'
    : (options.checkpointReason || (hasExistingV2Frame ? 'migration' : 'init'));
  const shouldCheckpoint = !hasCheckpointAnywhere
    && !isManualRefillProgressOnly
    && (temporaryBaselineUpgrade
      || initialCheckpointReason === 'init'
      || initialCheckpointReason === 'migration');
  if (shouldCheckpoint && operations.length > 0 && !temporaryBaselineUpgrade) {
    return { saved: false, error: 'V2 初始 full checkpoint 不接受 operations；请仅提交 afterData 快照。' };
  }

  const targetExistingTagData = cloneIsolatedData_ACU(target.message)?.[isolationKey];
  const targetExistingFrame = isV2TagData_ACU(targetExistingTagData)
    ? deepClone_ACU(targetExistingTagData.storageFrame)
    : null;
  const isolatedData = replacementIsolatedDataByMessageIndex.get(target.index)
    ?? cloneIsolatedData_ACU(target.message) as Record<string, any>;
  const frame = getOrInitV2Frame_ACU(isolatedData, isolationKey);
  const currentWriteSet = options.writeSet ?? options.transactionContext?.writeSet;
  const revisionWriteSet = options.revisionWriteSet;
  const requestedBaseRevision = options.baseRevision !== undefined
    ? options.baseRevision
    : options.transactionContext?.baseRevision;

  if (operations.length === 0 && !hasMetadataOnlyFillEvent && !hasManualRefillProgress && options.source !== 'import' && hasExistingCheckpoint) {
    return { saved: false, error: `V2 operation log requires explicit operations for source=${options.source}; snapshot diff fallback is not allowed.` };
  }

  if (options.forceCheckpoint && !shouldCheckpoint) {
    logWarn_ACU(`[V2 Persist] 单一保留边界 checkpoint 策略已忽略非初次 forceCheckpoint：reason=${options.checkpointReason || 'unspecified'}, source=${options.source}`);
  }

  if (options.manualRefillProgress) {
    frame.manualRefillProgress = deepClone_ACU(options.manualRefillProgress);
  }
  if (options.manualRefillSession) {
    const session = options.manualRefillSession;
    if (session.isolationKey !== isolationKey
        || getManualRefillChatFingerprint_ACU(chat, session.rangeEnd) !== session.chatFingerprint) {
      return { saved: false, error: '手动重填期间聊天内容已变化，已拒绝写入。' };
    }
    isolatedData[isolationKey].manualRefillSessionV1 = {
      ...session,
      dataFingerprint: getManualRefillDataFingerprint_ACU(options.afterData, session.sheetKeys),
    };
  }
  const shouldAppendLogEntry = operations.length > 0 || hasMetadataOnlyFillEvent;
  const now = Date.now();
  const aiFloor = countAiFloor_ACU(chat, target.index);
  const normalizedRestoreUpToAiFloor = normalizeRestoreUpToAiFloor_ACU(options.restoreUpToAiFloor, aiFloor);
  if (options.restoreUpToAiFloor !== undefined && normalizedRestoreUpToAiFloor === undefined) {
    logWarn_ACU(`[V2 Persist] 忽略无效的导入覆盖楼层声明: value=${String(options.restoreUpToAiFloor)}`);
  } else if (normalizedRestoreUpToAiFloor !== undefined && !shouldCheckpoint) {
    logWarn_ACU(`[V2 Persist] 导入覆盖楼层声明未能落地（本次未写 full checkpoint）: restoreUpToAiFloor=${normalizedRestoreUpToAiFloor}`);
  }
  let entry: TableMutationLogEntryV2_ACU | undefined;

  if (provisionalConvergenceReplay) {
    const invariantViolation = assertSingleActiveFullCheckpointV2_ACU(
      chat,
      isolationKey,
      'persistTableMutationLogV2:single_target_convergence',
    );
    if (invariantViolation) return { saved: false, error: invariantViolation };
    if (!latestFullCheckpoint) {
      return { saved: false, error: 'V2 临时补锚收敛缺少既有 full checkpoint 根，已拒绝。' };
    }
    const anchorData = resolveConvergenceAnchorSheetData_ACU(
      chat,
      isolationKey,
      provisionalConvergenceReplay.compatibilityRepairs || [],
    );
    if (anchorData.error) {
      return { saved: false, error: anchorData.error };
    }
    const recoveryBackup: TableV2RecoveryBackup_ACU = {
      version: 1,
      createdAt: now,
      recoveryKind: 'temporary_sheet_anchor_convergence',
      sourceMessageIndex: target.index,
      storageFrame: targetExistingFrame || frame,
    };
    const tagData = isolatedData[isolationKey];
    if (tagData && typeof tagData === 'object' && !Array.isArray(tagData)) {
      (tagData as Record<string, any>).recoveryBackup = recoveryBackup;
    }

    if (latestFullCheckpoint.index !== target.index) {
      const rootIsolatedData = cloneIsolatedData_ACU(latestFullCheckpoint.message) as Record<string, any>;
      const rootFrame = getOrInitV2Frame_ACU(rootIsolatedData, isolationKey);
      const rootWrite = writeSheetAnchorCheckpointsToFrame_ACU(
        rootFrame,
        anchorData.bySheetKey,
        now,
        undefined,
        { messageIndex: latestFullCheckpoint.index, aiFloor: countAiFloor_ACU(chat, latestFullCheckpoint.index), isolationKey },
      );
      if (rootWrite.ok === false) {
        return { saved: false, error: rootWrite.error };
      }
      replacementIsolatedDataByMessageIndex.set(latestFullCheckpoint.index, rootIsolatedData);
    } else {
      const write = writeSheetAnchorCheckpointsToFrame_ACU(
        frame,
        anchorData.bySheetKey,
        now,
        requestedBaseRevision,
        { messageIndex: target.index, aiFloor, isolationKey },
      );
      if (write.ok === false) {
        return { saved: false, error: write.error };
      }
    }
  }


  if (shouldCheckpoint) {
    const checkpointRevision = buildCommitRevision_ACU('checkpoint', generateEntryId_ACU());
    const checkpointEvent = {
      filledSheetKeys,
      changedSheetKeys: effectiveChangedSheetKeys,
      groupKeys: options.groupKeys || [],
      requestId: options.requestId,
      batchId: options.batchId,
      error: options.error,
    };
    const checkpointResult = buildCanonicalFullCheckpoint_ACU({
      createdAt: now,
      reason: initialCheckpointReason,
      data: afterData,
      scheduleSummary: collectScheduleSummaryFromFramesV2_ACU(chat, isolationKey, { maxMessageIndex: target.index }),
      event: checkpointEvent,
      restoreUpToAiFloor: normalizedRestoreUpToAiFloor,
      context: { messageIndex: target.index, aiFloor, isolationKey },
    });
    if (!checkpointResult.checkpoint) {
      return { saved: false, error: checkpointResult.error };
    }
    frame.checkpoint = checkpointResult.checkpoint;
    frame.headRevision = checkpointRevision;
    frame.logEntries = [];
    delete frame.perSheetCheckpoints;
    if (temporaryBaselineUpgrade && targetExistingFrame) {
      const recoveryBackup: TableV2RecoveryBackup_ACU = {
        version: 1,
        createdAt: now,
        recoveryKind: 'temporary_template_baseline_upgrade',
        sourceMessageIndex: target.index,
        storageFrame: targetExistingFrame,
      };
      const tagData = isolatedData[isolationKey];
      if (tagData && typeof tagData === 'object' && !Array.isArray(tagData)) {
        tagData.recoveryBackup = recoveryBackup;
      }
    }
    logDebug_ACU(`[V2 Persist] 写入 full checkpoint: messageIndex=${target.index}, revision=${checkpointRevision}, sheets=${Object.keys(afterData).filter(k => k.startsWith('sheet_')).length}${normalizedRestoreUpToAiFloor === undefined ? '' : `, restoreUpToAiFloor=${normalizedRestoreUpToAiFloor}`}`);
  } else if (shouldAppendLogEntry) {
    const operationSheetKeys = [...new Set(
      operations
        .map(operation => (operation as any)?.sheetKey)
        .filter((sheetKey: unknown): sheetKey is string => typeof sheetKey === 'string' && sheetKey.startsWith('sheet_')),
    )];
    if (operationSheetKeys.length > 0) {
      let replayBeforeAppend;
      try {
        replayBeforeAppend = await loadTableStateFromFramesV2Detailed_ACU(preWriteChat, isolationKey, {
          maxMessageIndex: target.index,
          updateRuntimeState: false,
          yieldBudgetMs: PERSIST_REPLAY_YIELD_BUDGET_MS_ACU,
          ...(boundaryReplayEvidence ? { replayEvidence: boundaryReplayEvidence } : {}),
          ...(options.performanceRunId ? { performanceRunId: options.performanceRunId } : {}),
          ...(options.performanceParentSpanId
            ? { performanceParentSpanId: options.performanceParentSpanId }
            : {}),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { saved: false, error: `V2 无法确认 operation 执行前的 active sheet state，已拒绝写入：${message}` };
      }
      const compatibilityOnlySheetKeys = provisionalConvergenceReplay
        ? new Set<string>()
        : new Set((replayBeforeAppend?.compatibilityRepairs || []).map(repair => repair.sheetKey));
      {
        const missingSheetKeys = operationSheetKeys.filter(
          sheetKey => Boolean((afterData as any)[sheetKey])
            && (!Object.prototype.hasOwnProperty.call(replayBeforeAppend?.data || {}, sheetKey)
              || compatibilityOnlySheetKeys.has(sheetKey)),
        );
        if (missingSheetKeys.length > 0) {
          const projectedActiveState: Record<string, unknown> = { ...(replayBeforeAppend?.data || {}) };
          for (const sheetKey of missingSheetKeys) projectedActiveState[sheetKey] = (afterData as any)[sheetKey];
          const introducedCollisions = detectPhysicalTableNameCollisions_ACU(projectedActiveState)
            .filter(collision => collision.sheetKeys.some(sheetKey => missingSheetKeys.includes(sheetKey)));
          if (introducedCollisions.length > 0) {
            const detail = introducedCollisions
              .map(collision => `物理表名「${collision.physicalTableName}」← ${collision.sheetNames.map((name, index) => `「${name}」(${collision.sheetKeys[index]})`).join(' / ')}；原因=${collision.reason}`)
              .join('；');
            return {
              saved: false,
              error: `V2 写入前检测到本次要新引入的表与既有活跃表物理表名冲突（双身份），已拒绝补写 per-sheet 锚点：${detail}。同名表应沿用既有 sheetKey；不同表拼音同名需先重命名。`,
            };
          }
        }
        const introduced: TableSheetCheckpointV2_ACU[] = [];
        for (const sheetKey of missingSheetKeys) {
          const anchorSheet = deepClone_ACU((afterData as any)[sheetKey]) as Sheet_ACU;
          if (Array.isArray(anchorSheet?.content) && anchorSheet.content.length > 0) {
            anchorSheet.content = [deepClone_ACU(anchorSheet.content[0])];
          }
          const sheetCheckpointResult = buildCanonicalSheetCheckpoint_ACU({
            createdAt: now,
            reason: 'schema_change',
            sheetKey,
            data: anchorSheet,
            event: { filledSheetKeys: [], changedSheetKeys: [sheetKey], groupKeys: [] },
            baseRevision: requestedBaseRevision,
            context: { messageIndex: target.index, aiFloor, isolationKey },
          });
          if (!sheetCheckpointResult.checkpoint) {
            return { saved: false, error: sheetCheckpointResult.error };
          }
          const historyEvidence = introductionHistoryEvidence_ACU(chat, isolationKey, target.index, sheetKey);
          if (historyEvidence.status === 'indeterminate') {
            return {
              saved: false,
              error: `V2 sheet introduction history is indeterminate: sheetKey=${sheetKey}, messageIndex=${historyEvidence.messageIndex ?? 'unknown'}, reason=${historyEvidence.reason || 'unknown'}.`,
            };
          }
          const timelineKind = historyEvidence.status === 'present' || historyEvidence.status === 'may_exist'
            ? 'sheet_reveal' as const
            : 'sheet_introduction' as const;
          introduced.push({
            ...sheetCheckpointResult.checkpoint,
            timeline: {
              kind: timelineKind,
              activateAtMessageIndex: target.index,
              afterSeq: Math.max(0, ...frame.logEntries.map(item => Number(item.seq) || 0)),
            },
          });
        }
        if (introduced.length > 0) {
          frame.perSheetCheckpoints = {
            ...(frame.perSheetCheckpoints || {}),
            ...Object.fromEntries(introduced.map(checkpoint => [checkpoint.sheetKey, checkpoint])),
          };
          logDebug_ACU(`[V2 Persist] 为本楼缺失的目标表补写 per-sheet checkpoint：${introduced.map(c => c.sheetKey).join('、')}（messageIndex=${target.index}）。`);
        }
      }
    }
    const nextSeq = Math.max(0, ...frame.logEntries.map(item => Number(item.seq) || 0)) + 1;
    const parentRevision = options.parentRevision !== undefined ? options.parentRevision : (frame.headRevision ?? null);
    entry = appendMutationLogEntry_ACU(frame, {
      seq: nextSeq,
      createdAt: now,
      source: options.source,
      targetMessageIndex: target.index,
      aiFloor,
      filledSheetKeys,
      changedSheetKeys: effectiveChangedSheetKeys,
      groupKeys: options.groupKeys || [],
      requestId: options.requestId,
      batchId: options.batchId,
      error: options.error,
      operations,
      baseRevision: requestedBaseRevision ?? parentRevision,
      parentRevision,
      writeSet: currentWriteSet,
    });
    logDebug_ACU(`[V2 Persist] 追加 operation log entry: messageIndex=${target.index}, seq=${entry.seq}, revision=${entry.commitRevision}, operations=${operations.length}`);
  }

  if (!shouldAppendLogEntry && !shouldCheckpoint && options.manualRefillProgress) {
    logDebug_ACU(`[V2 Persist] 仅更新 manualRefillProgress，不追加 mutation entry: messageIndex=${target.index}`);
  }

  const activeBridge = readActiveProvisionalBridge_ACU(chat, isolationKey);
  if (activeBridge && options.manualCatchUpRunId && activeBridge.runId === options.manualCatchUpRunId
    && target.index < activeBridge.originalFullCheckpointIndex) {
    const progress = advanceProvisionalBridgeCommitProgress_ACU(chat, isolationKey, target.index);
    if (progress.ok && progress.status === 'advanced') {
      replacementIsolatedDataByMessageIndex.set(progress.messageIndex, progress.isolatedData);
    } else if (progress.ok === false) {
      if (progress.code === 'root_missing') {
        return { saved: false, error: `provisional bridge 提交进度推进失败：${progress.error}` };
      }
    }
  }
  replacementIsolatedDataByMessageIndex.set(target.index, isolatedData);
  if (temporaryBaselineUpgrade || provisionalConvergenceReplay) {
    const candidateChat = buildCandidateChatWithIsolatedDataOverrides_ACU(chat, replacementIsolatedDataByMessageIndex);
    const candidateValidationError = temporaryBaselineUpgrade
      ? await validateTemporaryBaselineUpgradeCandidate_ACU(
        candidateChat,
        isolationKey,
        target.index,
        afterData,
      )
      : await validateProvisionalConvergenceCandidate_ACU(
        candidateChat,
        isolationKey,
        target.index,
      );
    if (candidateValidationError) {
      return { saved: false, error: candidateValidationError };
    }
    options.transactionContext?.assertFresh?.('persistTableMutationLogV2:before_boundary_checkpoint_save');
  } else if (!shouldCheckpoint && entry && operations.length > 0) {
    const candidateChat = buildCandidateChatWithIsolatedDataOverrides_ACU(chat, replacementIsolatedDataByMessageIndex);
    const candidateValidationError = await validateAppendedOperationsReplayCandidate_ACU(
      candidateChat,
      isolationKey,
      target.index,
    );
    if (candidateValidationError) {
      return { saved: false, error: candidateValidationError };
    }
    options.transactionContext?.assertFresh?.('persistTableMutationLogV2:before_appended_operations_save');
  }
  {
    const persistCandidateChat = buildCandidateChatWithIsolatedDataOverrides_ACU(chat, replacementIsolatedDataByMessageIndex);
    const mirrorViolation = assertSummaryVectorMirrorFrameInvariantsV2_ACU(
      persistCandidateChat,
      isolationKey,
      'persistTableMutationLogV2',
    );
    if (mirrorViolation) return { saved: false, error: mirrorViolation };
  }
  if (getChatArray_ACU() !== chat || getActiveChatStorageIdentity_ACU(chat) !== preparationChatIdentity) {
    throw new Error('目标聊天已切换，已拒绝旧的表格保存。');
  }
  if (chat[target.index] !== target.message || target.message.is_user) {
    throw new Error('保存目标楼层已变化，已拒绝旧的表格保存。');
  }
  options.transactionContext?.assertFresh?.('persistTableMutationLogV2:after_replay');
  const previousMessageState = [...replacementIsolatedDataByMessageIndex.keys()].map(messageIndex => {
    const message = chat[messageIndex];
    return {
      message,
      hadIsolatedData: Object.prototype.hasOwnProperty.call(message, 'TavernDB_ACU_IsolatedData'),
      isolatedData: message.TavernDB_ACU_IsolatedData,
      hadIdentity: Object.prototype.hasOwnProperty.call(message, 'TavernDB_ACU_Identity'),
      identity: message.TavernDB_ACU_Identity,
    };
  });
  try {
    for (const [messageIndex, nextIsolatedData] of replacementIsolatedDataByMessageIndex) {
      chat[messageIndex].TavernDB_ACU_IsolatedData = nextIsolatedData;
    }
    writeMessageIdentity_ACU(target.message, {
      enabled: settings_ACU.dataIsolationEnabled,
      code: settings_ACU.dataIsolationCode,
    });
    // 临时基线升级会替换 orphan frame、清空日志并写 recoveryBackup，必须确认宿主真实落盘。
    if (options.strictSave || options.manualRefillSession || replacement || temporaryBaselineUpgrade || provisionalConvergenceReplay) {
      await saveChatToHostStrict_ACU();
    } else {
      await saveChatToHostCoalesced_ACU();
    }
  } catch (error) {
    for (const state of previousMessageState) {
      if (state.hadIsolatedData) state.message.TavernDB_ACU_IsolatedData = state.isolatedData;
      else delete state.message.TavernDB_ACU_IsolatedData;
      if (state.hadIdentity) state.message.TavernDB_ACU_Identity = state.identity;
      else delete state.message.TavernDB_ACU_Identity;
    }
    throw error;
  }
  return { saved: true, messageIndex: target.index, entry };
}

export async function persistTableMutationLogV2_ACU(
  options: PersistTableMutationV2Options_ACU,
): Promise<{ saved: boolean; messageIndex?: number; entry?: TableMutationLogEntryV2_ACU; error?: string }> {
  const performanceSpan = startRuntimePerformanceSpan_ACU('v2-persist-mutation-log', {
    runId: options.performanceRunId,
    parentSpanId: options.performanceParentSpanId,
    settings: settings_ACU,
    metrics: {
      targetMessageIndex: options.targetMessageIndex,
      operationCount: Array.isArray(options.operations) ? options.operations.length : 0,
      changedSheetCount: Array.isArray(options.candidateChangedSheetKeys) ? options.candidateChangedSheetKeys.length : 0,
      source: options.source,
      strictSave: options.strictSave === true,
      replacement: Boolean(options.replaceExistingIncremental),
    },
  });
  if (!options.transactionContext) {
    const result = { saved: false, error: 'V2 operation log write requires TableWriteTransactionContext; direct unsafe writes are not allowed.' };
    performanceSpan.end({ success: false });
    return result;
  }
  try {
    const chat = getChatArray_ACU();
    const isolationKey = options.isolationKey ?? getCurrentIsolationKey_ACU();
    const bridge = readActiveProvisionalBridge_ACU(chat, isolationKey);
    if (bridge) {
      const targetIndex = options.targetMessageIndex ?? -1;
      const auth = authorizeManualCatchUpBucketWrite_ACU(
        bridge,
        options.manualCatchUpRunId,
        targetIndex,
        getActiveChatStorageIdentity_ACU(chat),
        isolationKey,
      );
      if (!auth.ok) {
        const result = { saved: false, error: `provisional bridge 写入被拒绝：${(auth as { ok: false; error: string }).error}` };
        performanceSpan.end({ success: false });
        return result;
      }
    }
  } catch (bridgeCheckError) {
    const result = { saved: false, error: `provisional bridge 准入检查失败：${bridgeCheckError instanceof Error ? bridgeCheckError.message : String(bridgeCheckError)}` };
    performanceSpan.end({ success: false });
    return result;
  }
  try {
    const hasPerformanceContext = Boolean(options.performanceRunId || options.performanceParentSpanId);
    const coreOptions = hasPerformanceContext
      ? { ...options, performanceParentSpanId: performanceSpan.id }
      : options;
    const result = options.assumeCommitLock
      ? await persistTableMutationLogV2Core_ACU(coreOptions)
      : await options.transactionContext.runCommit(() => persistTableMutationLogV2Core_ACU(coreOptions), options.revisionWriteSet);
    performanceSpan.end({ success: result.saved });
    if (result.saved && result.entry) {
      scheduleSummaryVectorMirrorFlushAfterPersist_ACU({
        changedSheetKeys: result.entry.changedSheetKeys,
        writeSet: result.entry.writeSet,
        reason: `persist:${result.entry.source || 'table_entry'}`,
      });
    }
    return result;
  } catch (error) {
    performanceSpan.end({ success: false });
    throw error;
  }
}

function validateBatchOperationScope_ACU(
  targetIndex: number,
  operations: TableMutationOperationV2_ACU[],
  changedSheetKeys: string[],
): string | null {
  const changedKeys = new Set(changedSheetKeys);
  for (const operation of operations) {
    if (!operation || typeof operation !== 'object') return `V2 batch write target ${targetIndex} has an invalid operation.`;
    if (operation.kind === 'data_replace' || operation.kind === 'sql_batch' || operation.kind === 'table_edit_dsl') {
      return `V2 batch write target ${targetIndex} contains unsupported unscoped operation: ${operation.kind}.`;
    }
    const sheetKey = typeof (operation as any).sheetKey === 'string' ? (operation as any).sheetKey.trim() : '';
    if (!sheetKey || !changedKeys.has(sheetKey)) {
      return `V2 batch write target ${targetIndex} operation scope is outside changed sheet keys.`;
    }
  }
  return null;
}

function mergeBatchTargetsByMessageIndex_ACU(
  targets: PersistTableMutationLogBatchTargetV2_ACU[],
  afterData: TableDataObject_ACU,
): Map<number, PersistTableMutationLogBatchTargetV2_ACU> | { error: string } {
  const targetByIndex = new Map<number, PersistTableMutationLogBatchTargetV2_ACU>();
  for (const target of targets) {
    const targetIndex = Number(target?.targetMessageIndex);
    if (!Number.isInteger(targetIndex)) return { error: `V2 batch write target index is invalid: ${targetIndex}.` };
    if (!Array.isArray(target.operations) || target.operations.length === 0) {
      return { error: `V2 batch write target ${targetIndex} has no operations.` };
    }
    const normalizedKeys = normalizeKeys_ACU(target.changedSheetKeys, afterData);
    if (normalizedKeys.length === 0) return { error: `V2 batch write target ${targetIndex} has no valid changed sheet keys.` };
    const scopeError = validateBatchOperationScope_ACU(targetIndex, target.operations, normalizedKeys);
    if (scopeError) return { error: scopeError };
    const existing = targetByIndex.get(targetIndex);
    if (!existing) {
      targetByIndex.set(targetIndex, {
        targetMessageIndex: targetIndex,
        operations: deepClone_ACU(target.operations),
        changedSheetKeys: normalizedKeys,
      });
      continue;
    }
    existing.operations.push(...deepClone_ACU(target.operations));
    existing.changedSheetKeys = [...new Set([...existing.changedSheetKeys, ...normalizedKeys])].sort();
  }
  return targetByIndex;
}



async function persistTableMutationLogBatchV2Core_ACU(
  options: PersistTableMutationLogBatchV2Options_ACU,
): Promise<{ saved: boolean; messageIndices?: number[]; error?: string }> {
  const chat = getChatArray_ACU();
  if (!Array.isArray(chat) || chat.length === 0) return { saved: false, error: 'chat history is empty' };
  if (!Array.isArray(options.targets) || options.targets.length === 0) return { saved: false, error: 'V2 batch write requires at least one target.' };

  const preparationChatIdentity = getActiveChatStorageIdentity_ACU(chat);
  const isolationKey = options.isolationKey ?? getCurrentIsolationKey_ACU();
  const latestCheckpoint = findLatestFullCheckpoint_ACU(chat, isolationKey);
  const latestReplayRootIndex = findLatestReplayRootMessageIndex_ACU(chat, isolationKey);
  if (latestReplayRootIndex === null) return { saved: false, error: 'V2 batch write requires an existing replay checkpoint anchor.' };
  options.transactionContext?.assertFresh?.('persistTableMutationLogBatchV2:before_persist');

  const mergedTargets = mergeBatchTargetsByMessageIndex_ACU(options.targets, options.afterData);
  if ('error' in mergedTargets) return { saved: false, error: mergedTargets.error };
  const targetByIndex = mergedTargets;
  const targetMessageByIndex = new Map([...targetByIndex.keys()].map(index => [index, chat[index]]));
  const latestCheckpointMessage = latestCheckpoint ? chat[latestCheckpoint.index] : undefined;
  const changedSheetKeys = new Set<string>();
  for (const [targetIndex, target] of targetByIndex) {
    if (!Number.isInteger(targetIndex) || targetIndex < latestReplayRootIndex || !chat[targetIndex] || chat[targetIndex].is_user) {
      return { saved: false, error: `V2 batch write target is invalid or precedes replay checkpoint: ${targetIndex}.` };
    }
    target.changedSheetKeys.forEach(sheetKey => changedSheetKeys.add(sheetKey));
  }

  const convergenceTargetIndex = Math.min(...targetByIndex.keys());
  let provisionalConvergenceReplay: Awaited<ReturnType<typeof loadTableStateFromFramesV2Detailed_ACU>> | null = null;
  try {
    const replay = await loadTableStateFromFramesV2Detailed_ACU(chat, isolationKey, {
      maxMessageIndex: convergenceTargetIndex,
      updateRuntimeState: false,
      yieldBudgetMs: PERSIST_REPLAY_YIELD_BUDGET_MS_ACU,
    });
    if (replay?.baseKind === 'compat_tolerant_replay') {
      return { saved: false, error: buildCompatReadonlyWriteRejectionMessage_ACU('V2 batch 写入前', replay) };
    }
    if (replay?.requiresCheckpointConvergence || replay?.compatibilityRepairs?.length) {
      if (!replay?.compatibilityRepairs?.length
        || hasStructuralReplayCompatibilityRepairs_ACU(replay.compatibilityRepairs)) {
        return { saved: false, error: 'V2 batch 写入前检测到结构性 replay repair，不能自动收敛或继续写入。' };
      }
      provisionalConvergenceReplay = replay;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { saved: false, error: `V2 batch 写入前无法验证 provisional replay：${message}` };
  }

  const candidateChat = chat.slice();
  const copiedCandidateIndices = new Set<number>();
  const candidateMessageForWrite = (index: number): any => {
    if (!copiedCandidateIndices.has(index) && candidateChat[index] && typeof candidateChat[index] === 'object') {
      candidateChat[index] = { ...candidateChat[index] };
      copiedCandidateIndices.add(index);
    }
    return candidateChat[index];
  };
  for (const [targetIndex, target] of targetByIndex) {
    const message = candidateMessageForWrite(targetIndex);
    let isolatedData = cloneIsolatedData_ACU(message) as Record<string, any>;
    let tagData = isolatedData[isolationKey];
    if (!isV2TagData_ACU(tagData)) return { saved: false, error: `V2 batch write target ${targetIndex} has no V2 storage frame.` };
    let frame = tagData.storageFrame as TableStorageFrameV2_ACU;
    if (provisionalConvergenceReplay && targetIndex === convergenceTargetIndex) {
      const invariantViolation = assertSingleActiveFullCheckpointV2_ACU(
        chat,
        isolationKey,
        'persistTableMutationLogBatchV2:convergence',
      );
      if (invariantViolation) return { saved: false, error: invariantViolation };
      const anchorData = resolveConvergenceAnchorSheetData_ACU(
        chat,
        isolationKey,
        provisionalConvergenceReplay.compatibilityRepairs || [],
      );
      if (anchorData.error) {
        return { saved: false, error: anchorData.error };
      }
      const rootMessage = candidateMessageForWrite(latestCheckpoint.index);
      if (!rootMessage) {
        return { saved: false, error: `V2 batch 收敛缺少既有 full checkpoint 根消息（index=${latestCheckpoint.index}），已拒绝。` };
      }
      const rootIsolatedData = cloneIsolatedData_ACU(rootMessage) as Record<string, any>;
      const rootFrame = getOrInitV2Frame_ACU(rootIsolatedData, isolationKey);
      const rootWrite = writeSheetAnchorCheckpointsToFrame_ACU(
        rootFrame,
        anchorData.bySheetKey,
        Date.now(),
        undefined,
        { messageIndex: latestCheckpoint.index, aiFloor: countAiFloor_ACU(candidateChat, latestCheckpoint.index), isolationKey },
      );
      if (rootWrite.ok === false) {
        return { saved: false, error: rootWrite.error };
      }
      const previousFrame = deepClone_ACU(frame);
      rootMessage.TavernDB_ACU_IsolatedData = rootIsolatedData;
      if (latestCheckpoint.index === targetIndex) {
        isolatedData = rootIsolatedData;
        tagData = isolatedData[isolationKey];
        frame = tagData.storageFrame as TableStorageFrameV2_ACU;
      }
      (tagData as Record<string, any>).recoveryBackup = {
        version: 1,
        createdAt: Date.now(),
        recoveryKind: 'temporary_sheet_anchor_convergence',
        sourceMessageIndex: targetIndex,
        storageFrame: previousFrame,
      } satisfies TableV2RecoveryBackup_ACU;
    }
    const nextSeq = Math.max(0, ...(frame.logEntries || []).map(item => Number(item.seq) || 0)) + 1;
    const entryId = generateEntryId_ACU();
    const parentRevision = frame.headRevision ?? null;
    const entry: TableMutationLogEntryV2_ACU = {
      seq: nextSeq,
      entryId,
      createdAt: Date.now(),
      source: options.source,
      targetMessageIndex: targetIndex,
      aiFloor: countAiFloor_ACU(candidateChat, targetIndex),
      filledSheetKeys: [],
      changedSheetKeys: target.changedSheetKeys,
      groupKeys: [],
      requestId: options.requestId,
      batchId: options.batchId,
      operations: deepClone_ACU(target.operations),
      baseRevision: options.transactionContext?.baseRevision ?? parentRevision,
      parentRevision,
      commitRevision: buildCommitRevision_ACU(nextSeq, entryId),
      writeSet: options.transactionContext?.writeSet,
    };
    frame.logEntries = [...(frame.logEntries || []), entry];
    frame.headRevision = entry.commitRevision;
    message.TavernDB_ACU_IsolatedData = isolatedData;
    writeMessageIdentity_ACU(message, {
      enabled: settings_ACU.dataIsolationEnabled,
      code: settings_ACU.dataIsolationCode,
    });
  }
  const targetMessageIndices = [...targetByIndex.keys()].sort((a, b) => a - b);
  const operationCount = [...targetByIndex.values()].reduce((sum, target) => sum + target.operations.length, 0);
  logDebug_ACU(
    `[V2 Persist] batch candidate 写入准备完成（已移除 afterData 相等性阻断）: source=${options.source}, targetMessageIndex=${targetMessageIndices.join(',')}, operations=${operationCount}, targets=${targetByIndex.size}, changedSheets=${changedSheetKeys.size}`,
  );

  if (provisionalConvergenceReplay) {
    const candidateValidationError = await validateProvisionalConvergenceCandidate_ACU(
      candidateChat,
      isolationKey,
      convergenceTargetIndex,
    );
    if (candidateValidationError) return { saved: false, error: candidateValidationError };
    options.transactionContext?.assertFresh?.('persistTableMutationLogBatchV2:before_convergence_save');
  } else if (operationCount > 0) {
    const candidateValidationError = await validateAppendedOperationsReplayCandidate_ACU(
      candidateChat,
      isolationKey,
      Math.max(...targetMessageIndices),
    );
    if (candidateValidationError) return { saved: false, error: candidateValidationError };
    options.transactionContext?.assertFresh?.('persistTableMutationLogBatchV2:before_appended_operations_save');
  }

  {
    const mirrorViolation = assertSummaryVectorMirrorFrameInvariantsV2_ACU(
      candidateChat,
      isolationKey,
      'persistTableMutationLogBatchV2',
    );
    if (mirrorViolation) return { saved: false, error: mirrorViolation };
  }

  if (getChatArray_ACU() !== chat || getActiveChatStorageIdentity_ACU(chat) !== preparationChatIdentity) {
    throw new Error('目标聊天已切换，已拒绝旧的批量表格保存。');
  }
  for (const index of targetByIndex.keys()) {
    if (!chat[index] || chat[index].is_user || chat[index] !== targetMessageByIndex.get(index)) throw new Error('批量保存目标已变化，已拒绝旧结果。');
  }
  if (provisionalConvergenceReplay && latestCheckpoint && chat[latestCheckpoint.index] !== latestCheckpointMessage) {
    throw new Error('批量保存的回放根楼层已变化，已拒绝旧结果。');
  }
  options.transactionContext?.assertFresh?.('persistTableMutationLogBatchV2:after_replay');

  const persistIndices = provisionalConvergenceReplay && !targetByIndex.has(latestCheckpoint.index)
    ? [...targetByIndex.keys(), latestCheckpoint.index]
    : [...targetByIndex.keys()];
  const snapshots = persistIndices.map(index => ({
    index,
    message: chat[index],
    hadIsolatedData: Object.prototype.hasOwnProperty.call(chat[index], 'TavernDB_ACU_IsolatedData'),
    isolatedData: chat[index].TavernDB_ACU_IsolatedData,
    hadIdentity: Object.prototype.hasOwnProperty.call(chat[index], 'TavernDB_ACU_Identity'),
    identity: chat[index].TavernDB_ACU_Identity,
  }));
  try {
    for (const { index } of snapshots) {
      chat[index].TavernDB_ACU_IsolatedData = candidateChat[index].TavernDB_ACU_IsolatedData;
      if (Object.prototype.hasOwnProperty.call(candidateChat[index], 'TavernDB_ACU_Identity')) {
        chat[index].TavernDB_ACU_Identity = candidateChat[index].TavernDB_ACU_Identity;
      } else {
        delete chat[index].TavernDB_ACU_Identity;
      }
    }
    await saveChatToHostStrict_ACU();
  } catch (error) {
    for (const snapshot of snapshots) {
      if (snapshot.hadIsolatedData) snapshot.message.TavernDB_ACU_IsolatedData = snapshot.isolatedData;
      else delete snapshot.message.TavernDB_ACU_IsolatedData;
      if (snapshot.hadIdentity) snapshot.message.TavernDB_ACU_Identity = snapshot.identity;
      else delete snapshot.message.TavernDB_ACU_Identity;
    }
    throw error;
  }

  return { saved: true, messageIndices: [...targetByIndex.keys()].sort((left, right) => left - right) };
}

export async function persistTableMutationLogBatchV2_ACU(
  options: PersistTableMutationLogBatchV2Options_ACU,
): Promise<{ saved: boolean; messageIndices?: number[]; error?: string }> {
  if (!options.transactionContext) {
    return { saved: false, error: 'V2 batch operation log write requires TableWriteTransactionContext; direct unsafe writes are not allowed.' };
  }
  const result = options.assumeCommitLock
    ? await persistTableMutationLogBatchV2Core_ACU(options)
    : await options.transactionContext.runCommit(
      () => persistTableMutationLogBatchV2Core_ACU(options),
      options.revisionWriteSet,
    );
  if (result.saved) {
    const changedSheetKeys = [...new Set(
      (options.targets || []).flatMap((target) => Array.isArray(target.changedSheetKeys) ? target.changedSheetKeys : []),
    )];
    scheduleSummaryVectorMirrorFlushAfterPersist_ACU({
      changedSheetKeys,
      writeSet: options.transactionContext?.writeSet,
      reason: `persist_batch:${options.source || 'table_entry'}`,
    });
  }
  return result;
}

async function persistTableSheetCheckpointV2Core_ACU(
  options: PersistTableSheetCheckpointV2Options_ACU,
): Promise<{ saved: boolean; messageIndex?: number; checkpoint?: TableSheetCheckpointV2_ACU; error?: string }> {
  const validation = validateSheetCheckpointInput_ACU(options);
  if ('error' in validation) return { saved: false, error: validation.error };
  const normalizedSheetData = deepClone_ACU(options.sheetData);
  const normalization = normalizeCanonicalTableRows_ACU({ [options.sheetKey]: normalizedSheetData });
  if (normalization.errors.length > 0) {
    return { saved: false, error: `V2 sheet checkpoint 行标识不合法：${formatCanonicalRowIssues_ACU(normalization.errors)}` };
  }
  if (normalization.removedRows.length > 0) {
    return { saved: false, error: `V2 sheet checkpoint 包含空 row_id 行，拒绝静默删除：${formatCanonicalRowIssues_ACU(normalization.removedRows)}` };
  }

  const chat = getChatArray_ACU();
  if (!chat || chat.length === 0) {
    return { saved: false, error: 'chat history is empty' };
  }
  const isolationKey = options.isolationKey ?? getCurrentIsolationKey_ACU();
  const latestFullCheckpoint = findLatestFullCheckpoint_ACU(chat, isolationKey);
  const latestReplayRootIndex = findLatestReplayRootMessageIndex_ACU(chat, isolationKey);
  if (latestReplayRootIndex === null) {
    return { saved: false, error: 'V2 sheet checkpoint requires an existing full checkpoint anchor.' };
  }

  const target = findTargetAiMessage_ACU(chat, options.targetMessageIndex);
  if (!target) {
    return { saved: false, error: 'no AI message found' };
  }
  if (target.index < latestReplayRootIndex) {
    return { saved: false, error: `V2 sheet checkpoint target precedes the latest full checkpoint and would never replay: targetMessageIndex=${target.index}, latestFullCheckpointIndex=${latestReplayRootIndex}.` };
  }

  options.transactionContext?.assertFresh?.('persistTableSheetCheckpointV2:before_persist');
  if (!chat[target.index] || chat[target.index] !== target.message || target.message.is_user) {
    return { saved: false, error: 'target AI message changed before persist; abort stale sheet checkpoint write.' };
  }

  const isolatedData = cloneIsolatedData_ACU(target.message) as Record<string, any>;
  const frame = getOrInitV2Frame_ACU(isolatedData, isolationKey);
  const conflictingEntry = (frame.logEntries || []).find(entry => logEntryConflictsWithSheetCheckpoint_ACU(entry, options.sheetKey));
  if (conflictingEntry) {
    return {
      saved: false,
      error: `V2 sheet checkpoint cannot be inserted before an existing target-sheet log entry: sheetKey=${options.sheetKey}, entryId=${conflictingEntry.entryId}.`,
    };
  }

  const existingCheckpoint = frame.perSheetCheckpoints?.[options.sheetKey];
  if (existingCheckpoint && Number(existingCheckpoint.createdAt) > validation.createdAt) {
    return {
      saved: false,
      error: `V2 sheet checkpoint cannot replace a newer checkpoint: sheetKey=${options.sheetKey}, existingCreatedAt=${existingCheckpoint.createdAt}, requestedCreatedAt=${validation.createdAt}.`,
    };
  }

  const scheduleSummary = collectScheduleSummaryFromFramesV2_ACU(chat, isolationKey, { maxMessageIndex: target.index })[options.sheetKey];
  const checkpointResult = buildCanonicalSheetCheckpoint_ACU({
    createdAt: validation.createdAt,
    reason: validation.reason,
    sheetKey: options.sheetKey,
    data: normalizedSheetData,
    ...(scheduleSummary ? { scheduleSummary } : {}),
    ...(options.event ? { event: options.event } : {}),
    ...(options.manualRefillProgress ? { manualRefillProgress: options.manualRefillProgress } : {}),
    baseRevision: options.baseRevision !== undefined ? options.baseRevision : options.transactionContext?.baseRevision,
    context: { messageIndex: target.index, isolationKey },
  });
  if (!checkpointResult.checkpoint) return { saved: false, error: checkpointResult.error };
  const checkpoint = checkpointResult.checkpoint;

  const hadIsolatedData = Object.prototype.hasOwnProperty.call(target.message, 'TavernDB_ACU_IsolatedData');
  const previousIsolatedData = target.message.TavernDB_ACU_IsolatedData;
  const hadIdentity = Object.prototype.hasOwnProperty.call(target.message, 'TavernDB_ACU_Identity');
  const previousIdentity = target.message.TavernDB_ACU_Identity;
  frame.perSheetCheckpoints = {
    ...(frame.perSheetCheckpoints || {}),
    [options.sheetKey]: checkpoint,
  };
  try {
    target.message.TavernDB_ACU_IsolatedData = isolatedData;
    writeMessageIdentity_ACU(target.message, {
      enabled: settings_ACU.dataIsolationEnabled,
      code: settings_ACU.dataIsolationCode,
    });
    await saveChatToHost_ACU();
  } catch (error) {
    if (hadIsolatedData) {
      target.message.TavernDB_ACU_IsolatedData = previousIsolatedData;
    } else {
      delete target.message.TavernDB_ACU_IsolatedData;
    }
    if (hadIdentity) {
      target.message.TavernDB_ACU_Identity = previousIdentity;
    } else {
      delete target.message.TavernDB_ACU_Identity;
    }
    throw error;
  }
  logDebug_ACU(`[V2 Persist] 写入单表 checkpoint: messageIndex=${target.index}, sheetKey=${options.sheetKey}, createdAt=${checkpoint.createdAt}`);
  return { saved: true, messageIndex: target.index, checkpoint };
}

export async function persistNullRowCleanupShards_ACU(
  options: PersistNullRowCleanupShardsOptions_ACU,
): Promise<PersistNullRowCleanupShardsResult_ACU> {
  const requestedEntries = Object.entries(options.sheetDataByKey || {})
    .filter(([sheetKey]) => sheetKey.startsWith('sheet_'));
  if (requestedEntries.length === 0) return { status: 'skipped_no_changes' };

  const sheetKeys = requestedEntries.map(([sheetKey]) => sheetKey);
  if (new Set(sheetKeys).size !== sheetKeys.length) {
    return { status: 'skipped_invalid_data', error: 'null-row cleanup contains duplicate sheetKey.' };
  }

  const createdAt = options.createdAt ?? Date.now();
  if (!Number.isFinite(createdAt) || createdAt < 0) {
    return { status: 'skipped_invalid_data', error: 'null-row cleanup requires a finite non-negative createdAt.' };
  }

  const isolationKey = options.isolationKey ?? getCurrentIsolationKey_ACU();
  try {
    return await runTableWriteTransaction_ACU({
      source: 'system_cleanup',
      reason: 'persistNullRowCleanupShards',
      isolationKey,
      writeSet: sheetKeys.map(sheetKey => ({ kind: 'schema' as const, sheetKey })),
      maintenanceMode: 'exclusive',
    }, async (transactionContext) => transactionContext.runCommit(async () => {
      const chat = getChatArray_ACU();
      const target = findTargetAiMessage_ACU(chat, undefined);
      if (!target) return { status: 'skipped_no_target' };

      const latestFullCheckpoint = findLatestFullCheckpoint_ACU(chat, isolationKey);
      const latestReplayRootIndex = findLatestReplayRootMessageIndex_ACU(chat, isolationKey);
      if (latestReplayRootIndex === null) return { status: 'skipped_no_anchor' };
      if (target.index < latestReplayRootIndex) {
        return {
          status: 'failed',
          error: `null-row cleanup target precedes full checkpoint: targetMessageIndex=${target.index}, latestFullCheckpointIndex=${latestReplayRootIndex}.`,
        };
      }

      transactionContext.assertFresh?.('persistNullRowCleanupShards:before_commit');
      if (chat[target.index] !== target.message || target.message.is_user) {
        return { status: 'failed', error: 'target AI message changed before null-row cleanup persist.' };
      }

      const normalizedSheets = new Map<string, Sheet_ACU>();
      for (const [sheetKey, sourceSheet] of requestedEntries) {
        if (!isObjectRecord_ACU(sourceSheet)) {
          return { status: 'skipped_invalid_data', error: `null-row cleanup requires object sheetData: ${sheetKey}.` };
        }
        const sheetData = deepClone_ACU(sourceSheet);
        const normalization = normalizeCanonicalTableRows_ACU({ [sheetKey]: sheetData });
        if (normalization.errors.length > 0) {
          return { status: 'skipped_invalid_data', error: `null-row cleanup sheet 行标识不合法：${formatCanonicalRowIssues_ACU(normalization.errors)}` };
        }
        if (!Array.isArray(sheetData.content?.[0]) || sheetData.content[0][0] !== 'row_id') {
          return { status: 'skipped_invalid_data', error: `null-row cleanup sheet 缺少 row_id 表头：${sheetKey}.` };
        }
        normalizedSheets.set(sheetKey, sheetData);
      }

      const targetTagData = readIsolatedTagData_ACU(target.message, isolationKey);
      if (!isV2TagData_ACU(targetTagData)) {
        return { status: 'skipped_no_v2_target' };
      }

      const isolatedData = cloneIsolatedData_ACU(target.message) as Record<string, any>;
      const frame = isolatedData[isolationKey]?.storageFrame;
      if (!isV2TagData_ACU(isolatedData[isolationKey]) || !frame) {
        return { status: 'failed', error: 'target V2 frame changed while preparing null-row cleanup persist.' };
      }
      const scheduleSummaryBySheet = collectScheduleSummaryFromFramesV2_ACU(chat, isolationKey, { maxMessageIndex: target.index });
      const checkpoints: TableSheetCheckpointV2_ACU[] = [];
      for (const sheetKey of sheetKeys) {
        const conflictingEntry = (frame.logEntries || []).find((entry: TableMutationLogEntryV2_ACU) => logEntryConflictsWithSheetCheckpoint_ACU(entry, sheetKey));
        if (conflictingEntry) {
          return { status: 'failed', error: `null-row cleanup conflicts with target-sheet log entry: sheetKey=${sheetKey}, entryId=${conflictingEntry.entryId}.` };
        }
        const existingCheckpoint = frame.perSheetCheckpoints?.[sheetKey];
        if (existingCheckpoint && Number(existingCheckpoint.createdAt) > createdAt) {
          return { status: 'failed', error: `null-row cleanup cannot replace newer checkpoint: sheetKey=${sheetKey}, existingCreatedAt=${existingCheckpoint.createdAt}, requestedCreatedAt=${createdAt}.` };
        }
        const scheduleSummary = scheduleSummaryBySheet[sheetKey];
        checkpoints.push({
          kind: 'sheet_full',
          createdAt,
          reason: 'integrity_repair',
          sheetKey,
          data: normalizedSheets.get(sheetKey)!,
          ...(scheduleSummary ? { scheduleSummary: deepClone_ACU(scheduleSummary) } : {}),
          event: { filledSheetKeys: [], changedSheetKeys: [sheetKey] },
          baseRevision: transactionContext.baseRevision,
        });
      }

      const hadIsolatedData = Object.prototype.hasOwnProperty.call(target.message, 'TavernDB_ACU_IsolatedData');
      const previousIsolatedData = target.message.TavernDB_ACU_IsolatedData;
      const hadIdentity = Object.prototype.hasOwnProperty.call(target.message, 'TavernDB_ACU_Identity');
      const previousIdentity = target.message.TavernDB_ACU_Identity;
      try {
        frame.perSheetCheckpoints = {
          ...(frame.perSheetCheckpoints || {}),
          ...Object.fromEntries(checkpoints.map(checkpoint => [checkpoint.sheetKey, checkpoint])),
        };
        target.message.TavernDB_ACU_IsolatedData = isolatedData;
        writeMessageIdentity_ACU(target.message, {
          enabled: settings_ACU.dataIsolationEnabled,
          code: settings_ACU.dataIsolationCode,
        });
        await saveChatToHostStrict_ACU();
        logDebug_ACU(`[V2 Persist] 空 row_id 自愈 shard 已保存: messageIndex=${target.index}, checkpoints=${checkpoints.length}, isolationKey=${isolationKey}`);
        return { status: 'persisted', messageIndex: target.index, checkpoints };
      } catch (error: any) {
        if (hadIsolatedData) target.message.TavernDB_ACU_IsolatedData = previousIsolatedData;
        else delete target.message.TavernDB_ACU_IsolatedData;
        if (hadIdentity) target.message.TavernDB_ACU_Identity = previousIdentity;
        else delete target.message.TavernDB_ACU_Identity;
        try {
          await saveChatToHostStrict_ACU();
        } catch (rollbackError: any) {
          return { status: 'failed', error: `${error?.message || String(error)}；回滚保存也失败：${rollbackError?.message || String(rollbackError)}` };
        }
        return { status: 'failed', error: error?.message || String(error) };
      }
    }, result => result.status === 'persisted'
      ? sheetKeys.map(sheetKey => ({ kind: 'schema' as const, sheetKey }))
      : []));
  } catch (error: any) {
    return { status: 'failed', error: error?.message || String(error) };
  }
}

function templateSheetPersistentProjection_ACU(sheet: Sheet_ACU): Record<string, unknown> {
  return {
    uid: sheet.uid,
    name: sheet.name,
    orderNo: sheet.orderNo,
    content: sheet.content,
    sourceData: sheet.sourceData,
    updateConfig: sheet.updateConfig,
    exportConfig: sheet.exportConfig,
  };
}

function canonicalJson_ACU(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson_ACU).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson_ACU(record[key])}`).join(',')}}`;
}

function templatePersistentProjectionMatches_ACU(
  baselineData: TableDataObject_ACU,
  candidateData: TableDataObject_ACU,
): boolean {
  const project = (data: TableDataObject_ACU): Record<string, unknown> => Object.fromEntries(
    Object.keys(data)
      .filter(key => key.startsWith('sheet_'))
      .sort()
      .map(key => [key, templateSheetPersistentProjection_ACU(data[key] as Sheet_ACU)]),
  );
  return canonicalJson_ACU(project(baselineData)) === canonicalJson_ACU(project(candidateData));
}

export async function commitCurrentFloorTemplateScopeOnly_ACU(
  options: CommitCurrentFloorTemplateScopeOnlyOptions_ACU,
): Promise<CommitCurrentFloorTemplateChangesResult_ACU> {
  if (!options.guideData || typeof options.guideData !== 'object' || Array.isArray(options.guideData)) {
    return { saved: false, error: 'scope-only 模板提交必须提供有效的 guideData。' };
  }
  if (options.pristineOverride !== true) {
    if (!options.baselineData || !options.candidateData
      || !templatePersistentProjectionMatches_ACU(options.baselineData, options.candidateData)) {
      return { saved: false, error: 'scope-only 模板提交要求 baseline 与 candidate 的持久化 Sheet 投影完全一致。' };
    }
  }
  const createdAt = options.createdAt ?? Date.now();
  if (!Number.isFinite(createdAt) || createdAt < 0) {
    return { saved: false, error: 'scope-only 模板提交 requires a finite non-negative createdAt.' };
  }
  const isolationKey = options.isolationKey ?? getCurrentIsolationKey_ACU();
  try {
    return await runTableWriteTransaction_ACU({
      source: 'template_assistant',
      reason: options.reason || 'commitCurrentFloorTemplateScopeOnly',
      isolationKey,
      writeSet: [{ kind: 'all' }],
      maintenanceMode: 'exclusive',
      ...(options.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
    }, async transactionContext => transactionContext.runCommit(async () => {
      const chat = getChatArray_ACU();
      if (!Array.isArray(chat) || chat.length === 0) throw new Error('chat history is empty');
      assertTemplateCommitChatContext_ACU(chat, options);
      transactionContext.assertFresh?.('commitCurrentFloorTemplateScopeOnly:before_commit');
      const previousScopeContainer = cloneOptionalJson_ACU(peekChatScopedConfigContainer_ACU(chat));
      const previousGuideContainer = cloneOptionalJson_ACU(peekChatSheetGuideContainer_ACU(chat));
      try {
        const guideUpdated = setChatSheetGuideDataForIsolationKey_ACU(isolationKey, options.guideData, {
          reason: options.reason || 'chat_template_scope_only',
          syncTemplateScope: true,
          templateSource: options.templateSource,
          presetName: options.presetName,
          source: options.source,
          updatedAt: createdAt,
        });
        if (!guideUpdated) throw new Error('scope-only 模板提交无法写入 guideData 与 template scope。');
        await saveChatToHostStrict_ACU();
        return { saved: true, mode: 'scope_only' as const };
      } catch (error: any) {
        if (!templateCommitChatStillCurrent_ACU(chat, options)) throw error;
        setChatScopedConfigContainer_ACU(chat, previousScopeContainer);
        setChatSheetGuideContainer_ACU(chat, previousGuideContainer);
        try {
          await saveChatToHostStrict_ACU();
        } catch (rollbackError: any) {
          throw new Error(`${error?.message || String(error)}；回滚保存也失败：${rollbackError?.message || String(rollbackError)}`);
        }
        throw error;
      }
    }, []));
  } catch (error: any) {
    const message = error?.message || String(error);
    if (/runtime revision conflict/i.test(message)) return { saved: false, error: `V2 stale_revision_conflict: ${message}` };
    return { saved: false, error: message };
  }
}

function assertValidTemplateMetaUpdate_ACU(operation: Record<string, any>, sheetKey: string): void {
  if (!isPlainObjectRecord_ACU(operation.meta)) {
    throw new Error(`当前楼层模板提交 meta_update.meta 必须是普通对象：${sheetKey}。`);
  }
  const allowedKeys = new Set(['name', 'orderNo', 'sourceData', 'updateConfig', 'exportConfig']);
  if (Object.keys(operation.meta).some(key => !allowedKeys.has(key))) {
    throw new Error(`当前楼层模板提交 meta_update 包含非法字段：${sheetKey}。`);
  }
  if (operation.meta.name !== undefined && typeof operation.meta.name !== 'string') {
    throw new Error(`当前楼层模板提交 meta_update.name 无效：${sheetKey}。`);
  }
  if (operation.meta.orderNo !== undefined && (typeof operation.meta.orderNo !== 'number' || !Number.isFinite(operation.meta.orderNo))) {
    throw new Error(`当前楼层模板提交 meta_update.orderNo 无效：${sheetKey}。`);
  }
  for (const key of ['sourceData', 'updateConfig', 'exportConfig'] as const) {
    if (operation.meta[key] !== undefined && !isPlainObjectRecord_ACU(operation.meta[key])) {
      throw new Error(`当前楼层模板提交 meta_update.${key} 必须是普通对象：${sheetKey}。`);
    }
  }
  if (operation.meta.sourceData && Object.prototype.hasOwnProperty.call(operation.meta.sourceData, 'ddl')) {
    throw new Error(`当前楼层模板提交禁止 meta_update 修改 sourceData.ddl：${sheetKey}。`);
  }
}

async function assertValidInitialTemplateSnapshot_ACU(
  data: Record<string, any>,
  guideData: Record<string, any>,
  storageMode: StorageMode,
): Promise<void> {
  const mate = data.mate;
  if (!isPlainObjectRecord_ACU(mate) || typeof mate.type !== 'string' || mate.type.length === 0) {
    throw new Error('V2 首次模板提交的 templateSource.mate 无效。');
  }
  if (mate.version !== undefined && (!Number.isFinite(mate.version) || mate.version < 0)) {
    throw new Error('V2 首次模板提交的 templateSource.mate.version 无效。');
  }
  if (mate.updateConfigUiSentinel !== undefined && !Number.isFinite(mate.updateConfigUiSentinel)) {
    throw new Error('V2 首次模板提交的 templateSource.mate.updateConfigUiSentinel 无效。');
  }
  mate.version = mate.version ?? 1;
  mate.updateConfigUiSentinel = mate.updateConfigUiSentinel ?? 0;
  mate.globalInjectionConfig = ensureGlobalInjectionConfigDefaults_ACU(mate.globalInjectionConfig);

  const invalidRootKey = Object.keys(data).find(key => key !== 'mate' && !key.startsWith('sheet_'));
  if (invalidRootKey) {
    throw new Error(`V2 首次模板提交的 templateSource 包含非法根字段：${invalidRootKey}。`);
  }
  const sheetKeys = Object.keys(data).filter(key => key.startsWith('sheet_')).sort();
  if (sheetKeys.length === 0) {
    throw new Error('V2 首次模板提交的 templateSource 不包含任何 Sheet。');
  }
  const normalizedGuideData = normalizeGuideData_ACU(deepClone_ACU(guideData));
  if (!normalizedGuideData) {
    throw new Error('V2 首次模板提交的 guideData 无法规范化。');
  }
  const guideSheetKeys = Object.keys(normalizedGuideData).filter(key => key.startsWith('sheet_')).sort();
  if (sheetKeys.length !== guideSheetKeys.length || sheetKeys.some((key, index) => key !== guideSheetKeys[index])) {
    throw new Error('V2 首次模板提交的 templateSource 与 guideData 的 Sheet 集合不一致。');
  }

  for (const sheetKey of sheetKeys) {
    const sheet = data[sheetKey];
    if (!sheetIsValidForIntroductionHistory_ACU(sheet)) {
      throw new Error(`V2 首次模板提交的 templateSource 包含无效 Sheet：${sheetKey}。`);
    }
    if (sheet.content.length === 0 || sheet.content[0].length === 0 || sheet.content[0][0] !== 'row_id') {
      throw new Error(`V2 首次模板提交的 templateSource Sheet 缺少 row_id 表头：${sheetKey}。`);
    }
    if (storageMode === 'sqlite') {
      if (!String(sheet.sourceData.ddl || '').trim()) {
        sheet.sourceData.ddl = generateDDL(sheet as Sheet_ACU, sheet.uid || sheetKey);
      }
      const ddlValidation = validateDDLTextAgainstHeaders_ACU(sheet.sourceData.ddl, sheet.content[0]);
      if (!ddlValidation.valid) {
        throw new Error(`V2 首次模板提交的 templateSource Sheet DDL 无法 strict hydrate：${sheetKey}：${ddlValidation.message}`);
      }
      try {
        createSheetInsertPlan(sheet as Sheet_ACU);
      } catch (error: any) {
        throw new Error(`V2 首次模板提交的 templateSource Sheet 无法 hydrate：${sheetKey}：${error?.message || String(error)}`);
      }
    }
  }
  if (storageMode === 'sqlite') {
    try {
      await hydrateTableDataStrict_ACU(data);
    } catch (error: any) {
      throw new Error(`V2 首次模板提交的完整 templateSource 无法通过 SQLite strict hydrate：${error?.message || String(error)}`);
    }
  }
}

const TEMPLATE_DELETE_MESSAGE_FIELDS_ACU = [
  'TavernDB_ACU_IsolatedData',
  'TavernDB_ACU_Identity',
  'TavernDB_ACU_IndependentData',
  'TavernDB_ACU_Data',
  'TavernDB_ACU_SummaryData',
  'TavernDB_ACU_ModifiedKeys',
  'TavernDB_ACU_UpdateGroupKeys',
] as const;

type TemplateDeleteMessageSnapshot_ACU = {
  message: Record<string, any>;
  fields: Map<string, { hadValue: boolean; value: unknown }>;
};

function normalizeDeletedTemplateSheetKeys_ACU(value: unknown): string[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error('当前楼层模板提交的 deletedSheetKeys 必须为数组。');
  const keys = value.map(key => String(key || ''));
  if (keys.some(key => !key.startsWith('sheet_'))) throw new Error('当前楼层模板提交包含非法 deletedSheetKey。');
  if (new Set(keys).size !== keys.length) throw new Error('当前楼层模板提交不能包含重复 deletedSheetKey。');
  return keys;
}

function snapshotTemplateDeleteMessages_ACU(chat: unknown[], deepCloneValues: boolean): TemplateDeleteMessageSnapshot_ACU[] {
  const snapshots: TemplateDeleteMessageSnapshot_ACU[] = [];
  for (const message of chat) {
    if (!message || (message as any).is_user || typeof message !== 'object') continue;
    const messageRecord = message as Record<string, any>;
    snapshots.push({
      message: messageRecord,
      fields: new Map(TEMPLATE_DELETE_MESSAGE_FIELDS_ACU.map(field => [field, {
        hadValue: Object.prototype.hasOwnProperty.call(messageRecord, field),
        value: deepCloneValues ? cloneOptionalJson_ACU(messageRecord[field]) : messageRecord[field],
      }])),
    });
  }
  return snapshots;
}

function restoreTemplateDeleteMessageSnapshots_ACU(snapshots: TemplateDeleteMessageSnapshot_ACU[]): void {
  for (const snapshot of snapshots) {
    for (const [field, previous] of snapshot.fields) {
      if (previous.hadValue) snapshot.message[field] = previous.value;
      else delete snapshot.message[field];
    }
  }
}

function assertValidTemplateSheetChanges_ACU(sheetChanges: TemplateSheetChange_ACU[], deletedSheetKeys: string[]): void {
  if (sheetChanges.length === 0 && deletedSheetKeys.length === 0) {
    throw new Error('当前楼层模板提交必须至少包含一个 sheet change 或 deletedSheetKey。');
  }
  const sheetKeys = sheetChanges.map(change => String(change?.sheetKey || ''));
  if (sheetKeys.some(sheetKey => !sheetKey.startsWith('sheet_'))) {
    throw new Error('当前楼层模板提交包含非法 sheetKey。');
  }
  if (new Set(sheetKeys).size !== sheetKeys.length) {
    throw new Error('当前楼层模板提交不能包含重复 sheetKey。');
  }
  if (sheetKeys.some(sheetKey => deletedSheetKeys.includes(sheetKey))) {
    throw new Error('当前楼层模板提交不能同时删除和变更同一 sheetKey。');
  }
  if (deletedSheetKeys.length > 0 && sheetChanges.some(change => change.kind === 'hide')) {
    throw new Error('当前楼层模板提交不能同时硬删表和隐藏其他表：硬删会以模板重写整库基底，隐藏快照不会写入。请分两次提交。');
  }
  for (const change of sheetChanges) {
    if (change.kind === 'introduction' || change.kind === 'rebase' || change.kind === 'reveal' || change.kind === 'hide') {
      if (!isObjectRecord_ACU(change.sheetData)) throw new Error(`当前楼层模板提交缺少可恢复 Sheet：${change.sheetKey}。`);
      continue;
    }
    if (change.kind !== 'operations' || !isObjectRecord_ACU(change.targetSheetData) || !Array.isArray(change.operations) || change.operations.length === 0) {
      throw new Error(`当前楼层模板提交 operations action 无效：${change.sheetKey}。`);
    }
    let migrationCount = 0;
    let metaUpdateCount = 0;
    for (const operation of change.operations) {
      if (!operation || (operation.kind !== 'sheet_schema_migrate' && operation.kind !== 'meta_update') || operation.sheetKey !== change.sheetKey) {
        throw new Error(`当前楼层模板提交包含不允许或归属错误的 operation：${change.sheetKey}。`);
      }
      if (operation.kind === 'sheet_schema_migrate') {
        migrationCount += 1;
        if (!migrationIsValidForIntroductionHistory_ACU(operation as Record<string, any>)) {
          throw new Error(`当前楼层模板提交包含畸形 sheet_schema_migrate：${change.sheetKey}。`);
        }
      }
      if (operation.kind === 'meta_update') {
        metaUpdateCount += 1;
        assertValidTemplateMetaUpdate_ACU(operation, change.sheetKey);
      }
    }
    if (migrationCount > 1 || metaUpdateCount > 1 || (migrationCount === 1 && change.operations[0].kind !== 'sheet_schema_migrate')) {
      throw new Error(`当前楼层模板提交 operation 顺序或数量无效：${change.sheetKey}。`);
    }
  }
}

export async function commitCurrentFloorTemplateChanges_ACU(
  options: CommitCurrentFloorTemplateChangesOptions_ACU,
): Promise<CommitCurrentFloorTemplateChangesResult_ACU> {
  if (!options.guideData || typeof options.guideData !== 'object' || Array.isArray(options.guideData)) {
    return { saved: false, error: '当前楼层模板提交必须提供有效的 guideData。' };
  }
  const requestedChanges = Array.isArray(options.sheetChanges) ? options.sheetChanges : [];
  let deletedSheetKeys: string[];
  try {
    deletedSheetKeys = normalizeDeletedTemplateSheetKeys_ACU(options.deletedSheetKeys);
    assertValidTemplateSheetChanges_ACU(requestedChanges, deletedSheetKeys);
  } catch (error: any) {
    return { saved: false, error: error?.message || String(error) };
  }
  const sheetKeys = [...new Set([...requestedChanges.map(change => change.sheetKey), ...deletedSheetKeys])];
  const storageMode = options.storageMode === 'native' ? 'native' : 'sqlite';
  const createdAt = options.createdAt ?? Date.now();
  if (!Number.isFinite(createdAt) || createdAt < 0) {
    return { saved: false, error: '当前楼层模板提交 requires a finite non-negative createdAt.' };
  }

  const isolationKey = options.isolationKey ?? getCurrentIsolationKey_ACU();
  const writeSet = sheetKeys.map(sheetKey => ({ kind: 'schema' as const, sheetKey }));
  try {
    return await runTableWriteTransaction_ACU({
    source: 'template_assistant',
    reason: options.reason || 'commitCurrentFloorTemplateChanges',
    isolationKey,
    writeSet,
    maintenanceMode: 'exclusive',
    baseRevision: options.baseRevision,
  }, async (transactionContext) => transactionContext.runCommit(async () => {
    const chat = getChatArray_ACU();
    if (!Array.isArray(chat) || chat.length === 0) {
      throw new Error('chat history is empty');
    }
    assertTemplateCommitChatContext_ACU(chat, options);

    const latestAiTarget = findTargetAiMessage_ACU(chat, undefined);
    const target = findTargetAiMessage_ACU(chat, options.targetMessageIndex);
    if (!latestAiTarget || !target) {
      throw new Error('当前聊天不存在可提交的 AI 楼层。');
    }
    if (target.index !== latestAiTarget.index) {
      throw new Error(`当前楼层模板提交只能写入最新 AI 楼层：requested=${target.index}, latest=${latestAiTarget.index}。`);
    }

    let storageState = classifyTemplateCommitStorageState_ACU(chat, isolationKey);
    if (storageState.kind === 'legacy_persisted_data') {
      const storageStateAfterDeletedSheets = classifyTemplateCommitStorageStateAfterDeletedSheets_ACU(chat, isolationKey, deletedSheetKeys);
      if (storageStateAfterDeletedSheets.kind === 'legacy_persisted_data') {
        throw new Error(`当前楼层模板提交检测到 legacy 持久化数据，必须先完成迁移：${storageStateAfterDeletedSheets.details.join(', ')}。`);
      }
      storageState = storageStateAfterDeletedSheets;
    }
    if (storageState.kind === 'orphan_v2_artifacts') {
      throw new Error(`当前楼层模板提交检测到缺少 full checkpoint 的 V2 存储痕迹，已拒绝覆盖：${storageState.details.join(', ')}。`);
    }
    const latestFullCheckpoint = storageState.kind === 'existing_full_checkpoint'
      ? storageState.checkpoint
      : null;
    if (latestFullCheckpoint && target.index < latestFullCheckpoint.index) {
      throw new Error(`V2 当前楼层模板提交目标早于最近 full checkpoint：targetMessageIndex=${target.index}, latestFullCheckpointIndex=${latestFullCheckpoint.index}。`);
    }

    transactionContext.assertFresh?.('commitCurrentFloorTemplateChanges:before_commit');

    if (storageState.kind === 'pristine_without_checkpoint') {
      if (!isObjectRecord_ACU(options.templateSource)) {
        throw new Error('预填表模板提交必须提供完整有效的 templateSource。');
      }
      const templateSnapshot = deepClone_ACU(options.templateSource);
      const staleDeletedSheetKeys = deletedSheetKeys.filter(sheetKey => sheetKey in templateSnapshot);
      if (staleDeletedSheetKeys.length > 0) {
        throw new Error(`预填表模板提交的 templateSource 仍包含已删除 Sheet：${staleDeletedSheetKeys.join(', ')}。`);
      }
      await assertValidInitialTemplateSnapshot_ACU(templateSnapshot, options.guideData, storageMode);
      assertTemplateCommitChatContext_ACU(chat, options);
      for (const change of requestedChanges) {
        if (change.kind === 'hide') continue;
        const snapshotSheet: unknown = templateSnapshot[change.sheetKey];
        if (!isObjectRecord_ACU(snapshotSheet) || !Array.isArray(snapshotSheet.content)) {
          throw new Error(`预填表模板提交的 templateSource 缺少变更 Sheet：${change.sheetKey}。`);
        }
        const expectedSheet = deepClone_ACU(change.kind === 'operations' ? change.targetSheetData : change.sheetData);
        const expectedNormalization = normalizeCanonicalTableRows_ACU({ [change.sheetKey]: expectedSheet });
        if (expectedNormalization.errors.length > 0) {
          throw new Error(`预填表模板提交目标 Sheet 行标识不合法：${formatCanonicalRowIssues_ACU(expectedNormalization.errors)}`);
        }
        if (storageMode === 'sqlite') {
          if (!expectedSheet.sourceData || typeof expectedSheet.sourceData !== 'object') expectedSheet.sourceData = {} as any;
          if (!String(expectedSheet.sourceData.ddl || '').trim()) {
            expectedSheet.sourceData.ddl = generateDDL(expectedSheet, expectedSheet.uid || change.sheetKey);
          }
        }
        if (canonicalJson_ACU(templateSheetPersistentProjection_ACU(snapshotSheet as Sheet_ACU)) !== canonicalJson_ACU(templateSheetPersistentProjection_ACU(expectedSheet))) {
          throw new Error(`预填表模板提交的 templateSource 与目标 Sheet 不一致：${change.sheetKey}。`);
        }
      }
      const previousScopeContainer = cloneOptionalJson_ACU(peekChatScopedConfigContainer_ACU(chat));
      const previousGuideContainer = cloneOptionalJson_ACU(peekChatSheetGuideContainer_ACU(chat));
      const messageSnapshots = snapshotTemplateDeleteMessages_ACU(chat, true);
      try {
        const checkpointData = deepClone_ACU(templateSnapshot);
        const checkpointSheets = Object.keys(checkpointData).filter(key => key.startsWith('sheet_')).sort();
        for (const sheetKey of checkpointSheets) {
          const sheet = checkpointData[sheetKey] as Sheet_ACU;
          sheet.content = [deepClone_ACU(sheet.content[0])];
        }
        const checkpointResult = buildCanonicalFullCheckpoint_ACU({
          createdAt,
          reason: 'init',
          data: checkpointData as TableDataObject_ACU,
          event: { filledSheetKeys: [], changedSheetKeys: checkpointSheets, groupKeys: [] },
          context: { messageIndex: target.index, aiFloor: countAiFloor_ACU(chat, target.index), isolationKey },
        });
        if (!checkpointResult.checkpoint) throw new Error(checkpointResult.error);

        const initialSheetCheckpoints: TableSheetCheckpointV2_ACU[] = [];
        for (const sheetKey of checkpointSheets) {
          const sheetCheckpointResult = buildCanonicalSheetCheckpoint_ACU({
            createdAt,
            reason: 'schema_change',
            sheetKey,
            data: checkpointData[sheetKey] as Sheet_ACU,
            event: { filledSheetKeys: [], changedSheetKeys: [sheetKey], groupKeys: [] },
            baseRevision: options.baseRevision !== undefined ? options.baseRevision : transactionContext.baseRevision,
            context: { messageIndex: target.index, aiFloor: countAiFloor_ACU(chat, target.index), isolationKey },
          });
          if (!sheetCheckpointResult.checkpoint) throw new Error(sheetCheckpointResult.error);
          initialSheetCheckpoints.push(sheetCheckpointResult.checkpoint);
        }

        const isolatedData = cloneIsolatedData_ACU(target.message) as Record<string, any>;
        const frame = getOrInitV2Frame_ACU(isolatedData, isolationKey);
        frame.checkpoint = checkpointResult.checkpoint;
        frame.perSheetCheckpoints = Object.fromEntries(initialSheetCheckpoints.map(checkpoint => [checkpoint.sheetKey, checkpoint]));
        frame.logEntries = [];
        frame.headRevision = buildCommitRevision_ACU('checkpoint', generateEntryId_ACU());
        target.message.TavernDB_ACU_IsolatedData = isolatedData;
        writeMessageIdentity_ACU(target.message, {
          enabled: settings_ACU.dataIsolationEnabled,
          code: settings_ACU.dataIsolationCode,
        });
        const guideUpdated = setChatSheetGuideDataForIsolationKey_ACU(isolationKey, options.guideData, {
          reason: options.reason || 'visualizer_v2_template_only',
          syncTemplateScope: true,
          templateSource: templateSnapshot,
          presetName: options.presetName,
          source: options.source,
          updatedAt: createdAt,
        });
        if (!guideUpdated) throw new Error('预填表模板提交无法原子写入 guideData 与 template scope。');
        await saveChatToHostStrict_ACU();
        return { saved: true, mode: 'v2_commit', messageIndex: target.index, checkpoints: initialSheetCheckpoints, removedNullRowCount: 0 };
      } catch (error: any) {
        restoreTemplateDeleteMessageSnapshots_ACU(messageSnapshots);
        if (!templateCommitChatStillCurrent_ACU(chat, options)) throw error;
        setChatScopedConfigContainer_ACU(chat, previousScopeContainer);
        setChatSheetGuideContainer_ACU(chat, previousGuideContainer);
        try {
          await saveChatToHostStrict_ACU();
        } catch (rollbackError: any) {
          throw new Error(`${error?.message || String(error)}；回滚保存也失败：${rollbackError?.message || String(rollbackError)}`);
        }
        throw error;
      }
    }

    const targetTagData = readIsolatedTagData_ACU(target.message, isolationKey);
    if (targetTagData !== null
      && !isV2TagData_ACU(targetTagData)
      && hasV2TableHistoryEvidence_ACU(targetTagData)) {
      throw new Error('当前楼层模板提交检测到目标 AI 楼层存在损坏的 V2 storage frame；请先完成修复迁移。');
    }

    const messageSnapshots = snapshotTemplateDeleteMessages_ACU(chat, deletedSheetKeys.length > 0);
    const previousScopeContainer = cloneOptionalJson_ACU(peekChatScopedConfigContainer_ACU(chat));
    const previousGuideContainer = cloneOptionalJson_ACU(peekChatSheetGuideContainer_ACU(chat));
    let primarySaveAttempted = false;
    let sharedStateMutated = false;
    let convergenceRootSnapshot: { message: any; hadIsolatedData: boolean; isolatedData: unknown } | null = null;
    let purgedMessageCount = 0;
    let hardDeleteCheckpointCreated = false;

    try {
    const introductionSheets = new Map<string, Sheet_ACU>();
    const rebaseSheets = new Map<string, Sheet_ACU>();
    const revealSheets = new Map<string, Sheet_ACU>();
    const hideSheetKeys = new Set<string>();
    let removedNullRowCount = 0;
    for (const change of requestedChanges) {
      if (change.kind === 'hide') {
        hideSheetKeys.add(change.sheetKey);
        continue;
      }
      const targetSheetData = deepClone_ACU(change.kind === 'operations' ? change.targetSheetData : change.sheetData);
      if (change.kind === 'introduction' && !Array.isArray(targetSheetData.content?.[0])) {
        throw new Error(`V2 sheet introduction requires a header row: sheetKey=${change.sheetKey}.`);
      }
      const normalization = normalizeCanonicalTableRows_ACU({ [change.sheetKey]: targetSheetData });
      removedNullRowCount += normalization.removedRows.length;
      if (normalization.errors.length > 0) {
        throw new Error(`V2 当前楼层模板提交行标识不合法：${formatCanonicalRowIssues_ACU(normalization.errors)}`);
      }
      const headers = targetSheetData.content?.[0];
      if (!Array.isArray(headers) || headers[0] !== 'row_id') {
        throw new Error(`V2 当前楼层模板提交缺少 row_id 表头：${change.sheetKey}。`);
      }
      if (storageMode === 'sqlite') {
        if (!targetSheetData.sourceData || typeof targetSheetData.sourceData !== 'object') targetSheetData.sourceData = {} as any;
        if (!String(targetSheetData.sourceData.ddl || '').trim()) {
          targetSheetData.sourceData.ddl = generateDDL(targetSheetData, targetSheetData.uid || change.sheetKey);
        }
        const ddlValidation = validateDDLTextAgainstHeaders_ACU(targetSheetData.sourceData.ddl, headers);
        if (!ddlValidation.valid) {
          throw new Error(`V2 当前楼层模板提交 DDL 无法 strict hydrate：${change.sheetKey}：${ddlValidation.message}`);
        }
        createSheetInsertPlan(targetSheetData);
      }
      if (change.kind === 'introduction') introductionSheets.set(change.sheetKey, targetSheetData);
      else if (change.kind === 'rebase') rebaseSheets.set(change.sheetKey, targetSheetData);
      else if (change.kind === 'reveal') revealSheets.set(change.sheetKey, targetSheetData);
    }

    let isolatedData = cloneIsolatedData_ACU(target.message) as Record<string, any>;
    const frame = getOrInitV2Frame_ACU(isolatedData, isolationKey);
    if (!isV2TagData_ACU(isolatedData[isolationKey])) {
      throw new Error('目标 V2 storage frame 在模板提交准备期间发生变化。');
    }
    const activeReplay = await loadTableStateFromFramesV2Detailed_ACU(chat, isolationKey, { maxMessageIndex: target.index, updateRuntimeState: false });
    assertTemplateCommitChatContext_ACU(chat, options);
    if (!activeReplay) {
      throw new Error('V2 当前楼层模板提交无法解析 active full checkpoint replay state。');
    }
    const revealCheckpointSources = new Map<string, unknown>();
    for (const change of requestedChanges.filter(item => item.kind === 'introduction')) {
      const checkpoint = frame.perSheetCheckpoints?.[change.sheetKey];
      if (checkpoint !== undefined) revealCheckpointSources.set(change.sheetKey, deepClone_ACU(checkpoint));
    }
    if (activeReplay.requiresCheckpointConvergence || activeReplay.compatibilityRepairs?.length) {
      if (!activeReplay.compatibilityRepairs?.length
        || hasStructuralReplayCompatibilityRepairs_ACU(activeReplay.compatibilityRepairs)) {
        const affectedSheetKeys = [...new Set((activeReplay.compatibilityRepairs || []).map(repair => repair.sheetKey))];
        throw new Error(
          `V2 当前楼层模板提交检测到结构性 replay repair，不能自动收敛或继续写入：${affectedSheetKeys.join('、') || '未知 Sheet'}。`,
        );
      }
      const invariantViolation = assertSingleActiveFullCheckpointV2_ACU(
        chat,
        isolationKey,
        'commitCurrentFloorTemplateChanges_ACU:convergence',
      );
      if (invariantViolation) throw new Error(invariantViolation);
      if (!latestFullCheckpoint) {
        throw new Error('V2 当前楼层模板提交收敛缺少既有 full checkpoint 根，已拒绝。');
      }
      const anchorData = resolveConvergenceAnchorSheetData_ACU(
        chat,
        isolationKey,
        activeReplay.compatibilityRepairs || [],
      );
      if (anchorData.error) {
        throw new Error(anchorData.error);
      }
      const previousFrame = deepClone_ACU(frame);
      const rootIsolatedData = latestFullCheckpoint.index === target.index
        ? isolatedData
        : cloneIsolatedData_ACU(chat[latestFullCheckpoint.index]) as Record<string, any>;
      const rootFrame = getOrInitV2Frame_ACU(rootIsolatedData, isolationKey);
      const rootWrite = writeSheetAnchorCheckpointsToFrame_ACU(
        rootFrame,
        anchorData.bySheetKey,
        createdAt,
        undefined,
        { messageIndex: latestFullCheckpoint.index, aiFloor: countAiFloor_ACU(chat, latestFullCheckpoint.index), isolationKey },
      );
      if (rootWrite.ok === false) {
        throw new Error(rootWrite.error);
      }
      if (latestFullCheckpoint.index !== target.index) {
        const rootMessage = chat[latestFullCheckpoint.index];
        convergenceRootSnapshot = { message: rootMessage, hadIsolatedData: Object.prototype.hasOwnProperty.call(rootMessage, 'TavernDB_ACU_IsolatedData'), isolatedData: rootMessage.TavernDB_ACU_IsolatedData };
        chat[latestFullCheckpoint.index].TavernDB_ACU_IsolatedData = rootIsolatedData;
        sharedStateMutated = true;
      } else {
        isolatedData = rootIsolatedData;
      }
      const tagData = isolatedData[isolationKey];
      if (!isV2TagData_ACU(tagData)) {
        throw new Error('V2 当前楼层模板提交在 provisional 收敛准备期间缺少有效 storage frame。');
      }
      tagData.recoveryBackup = {
        version: 1,
        createdAt,
        recoveryKind: 'temporary_sheet_anchor_convergence',
        sourceMessageIndex: target.index,
        storageFrame: previousFrame,
      } satisfies TableV2RecoveryBackup_ACU;
      logDebug_ACU(`[V2 Persist] 当前楼层模板提交已在既有 full 根帧收敛 provisional Sheet 补锚：messageIndex=${target.index}, rootIndex=${latestFullCheckpoint.index}。`);

    }
    const activeReplayState = activeReplay.data;
    const checkpoints: TableSheetCheckpointV2_ACU[] = [];
    const scheduleSummaryBySheet = collectScheduleSummaryFromFramesV2_ACU(chat, isolationKey, { maxMessageIndex: target.index });
    const targetFrameLastLogSeq = getValidatedFrameLastLogSeq_ACU(frame);
    const revealDataBySheet = new Map<string, Sheet_ACU>();
    for (const change of requestedChanges.filter(item => item.kind === 'introduction')) {
      const activeHas = Object.prototype.hasOwnProperty.call(activeReplayState, change.sheetKey);
      const historyEvidence = introductionHistoryEvidence_ACU(chat, isolationKey, target.index, change.sheetKey);
      logDebug_ACU(`[V2 Persist] introduction_lifecycle_decision: requestId=${options.requestId || 'unknown'}, sheetKey=${change.sheetKey}, activeHas=${activeHas}, history=${historyEvidence.status}, historyMessageIndex=${historyEvidence.messageIndex ?? 'none'}, historyArtifact=${historyEvidence.artifactKind || 'none'}。`);
      if (activeHas) {
        logDebug_ACU(`[V2 Persist] active_introduction_conflict: requestId=${options.requestId || 'unknown'}, sheetKey=${change.sheetKey}, messageIndex=${target.index}, baseRevision=${options.baseRevision ?? transactionContext.baseRevision ?? 'unknown'}。`);
        throw new Error(
          `V2 active_introduction_conflict: 当前模板计划尝试将仍在使用的表作为新表引入，已拒绝覆盖已有数据：sheetKey=${change.sheetKey}，requestId=${options.requestId || 'unknown'}。请重新读取当前表格后重试。`,
        );
      }
      if (historyEvidence.status === 'indeterminate') {
        logDebug_ACU(`[V2 Persist] history_indeterminate: requestId=${options.requestId || 'unknown'}, sheetKey=${change.sheetKey}, messageIndex=${historyEvidence.messageIndex ?? 'unknown'}, artifact=${historyEvidence.artifactKind || 'unknown'}, reason=${historyEvidence.reason || 'unknown'}。`);
        throw new Error(
          `V2 history_indeterminate: sheetKey=${change.sheetKey}, messageIndex=${historyEvidence.messageIndex ?? 'unknown'}, `
          + `artifact=${historyEvidence.artifactKind || 'unknown'}, reason=${historyEvidence.reason || 'unknown'}.`,
        );
      }
      if (historyEvidence.status === 'present' || historyEvidence.status === 'may_exist') {
        const preferredHideCheckpoint = frame.perSheetCheckpoints?.[change.sheetKey];
        const revealSource = await resolveRevealSource_ACU(
          chat,
          isolationKey,
          target.index,
          change.sheetKey,
          preferredHideCheckpoint,
          revealCheckpointSources.get(change.sheetKey),
        );
        if (revealSource.status === 'resolved') {
          logDebug_ACU(`[V2 Persist] reveal_source_resolved: requestId=${options.requestId || 'unknown'}, sheetKey=${change.sheetKey}, sourceKind=${revealSource.sourceKind}, sourceMessageIndex=${revealSource.messageIndex}。`);
          revealDataBySheet.set(change.sheetKey, revealSource.sheetData);
          continue;
        }
        if (revealSource.status === 'indeterminate') {
          logDebug_ACU(`[V2 Persist] reveal_source_indeterminate: requestId=${options.requestId || 'unknown'}, sheetKey=${change.sheetKey}, historyMessageIndex=${historyEvidence.messageIndex ?? 'unknown'}, reason=${revealSource.reason}。`);
          throw new Error(`V2 reveal_source_indeterminate: sheetKey=${change.sheetKey}, reason=${revealSource.reason}。`);
        }
        if (historyEvidence.status === 'present') {
          logDebug_ACU(`[V2 Persist] reveal_source_missing: requestId=${options.requestId || 'unknown'}, sheetKey=${change.sheetKey}, historyMessageIndex=${historyEvidence.messageIndex ?? 'unknown'}。`);
          throw new Error(`V2 reveal_source_missing: sheetKey=${change.sheetKey} 有历史存在证据但无法定位可信恢复来源，已拒绝写入。`);
        }
        logDebug_ACU(`[V2 Persist] may_exist_falls_back_to_introduction: requestId=${options.requestId || 'unknown'}, sheetKey=${change.sheetKey}, historyMessageIndex=${historyEvidence.messageIndex ?? 'unknown'}。`);
      }
      const existingCheckpoint = frame.perSheetCheckpoints?.[change.sheetKey];
      if (existingCheckpoint && Number(existingCheckpoint.createdAt) > createdAt) {
        throw new Error(`V2 sheet checkpoint cannot replace a newer checkpoint: sheetKey=${change.sheetKey}, existingCreatedAt=${existingCheckpoint.createdAt}, requestedCreatedAt=${createdAt}.`);
      }
      const scheduleSummary = scheduleSummaryBySheet[change.sheetKey];
      checkpoints.push({
        kind: 'sheet_full',
        createdAt,
        reason: 'schema_change',
        sheetKey: change.sheetKey,
        data: introductionSheets.get(change.sheetKey)!,
        ...(scheduleSummary ? { scheduleSummary: deepClone_ACU(scheduleSummary) } : {}),
        event: { filledSheetKeys: [], changedSheetKeys: [change.sheetKey] },
        timeline: {
          kind: 'sheet_introduction' as const,
          activateAtMessageIndex: target.index,
          afterSeq: targetFrameLastLogSeq,
        },
        baseRevision: options.baseRevision !== undefined ? options.baseRevision : transactionContext.baseRevision,
      });
    }

    for (const change of requestedChanges.filter(item => item.kind === 'reveal')) {
      const preferredHideCheckpoint = frame.perSheetCheckpoints?.[change.sheetKey];
      const revealSource = await resolveRevealSource_ACU(
        chat,
        isolationKey,
        target.index,
        change.sheetKey,
        preferredHideCheckpoint,
        revealCheckpointSources.get(change.sheetKey),
      );
      if (revealSource.status === 'resolved') {
        logDebug_ACU(`[V2 Persist] reveal_source_resolved: requestId=${options.requestId || 'unknown'}, sheetKey=${change.sheetKey}, sourceKind=${revealSource.sourceKind}, sourceMessageIndex=${revealSource.messageIndex}。`);
        revealDataBySheet.set(change.sheetKey, revealSource.sheetData);
        continue;
      }
      if (revealSource.status === 'indeterminate') {
        logDebug_ACU(`[V2 Persist] reveal_source_indeterminate: requestId=${options.requestId || 'unknown'}, sheetKey=${change.sheetKey}, reason=${revealSource.reason}。`);
        throw new Error(`V2 reveal_source_indeterminate: sheetKey=${change.sheetKey}, reason=${revealSource.reason}。`);
      }
      logDebug_ACU(`[V2 Persist] reveal_source_missing_fallback: requestId=${options.requestId || 'unknown'}, sheetKey=${change.sheetKey}, 使用 caller 模板结构作为全新表。`);
      revealDataBySheet.set(change.sheetKey, revealSheets.get(change.sheetKey)!);
    }

    for (const [sheetKey, revealData] of revealDataBySheet) {
      if (Object.prototype.hasOwnProperty.call(activeReplayState, sheetKey)) {
        throw new Error(`V2 sheet reveal requires a hidden sheet: sheetKey=${sheetKey} 仍存在于 active checkpoint state。`);
      }
      const existingCheckpoint = frame.perSheetCheckpoints?.[sheetKey];
      if (existingCheckpoint && Number(existingCheckpoint.createdAt) > createdAt) {
        throw new Error(`V2 sheet checkpoint cannot replace a newer checkpoint: sheetKey=${sheetKey}, existingCreatedAt=${existingCheckpoint.createdAt}, requestedCreatedAt=${createdAt}.`);
      }
      const revealTemplateStructure = revealSheets.get(sheetKey) ?? introductionSheets.get(sheetKey);
      let effectiveRevealData = revealData;
      if (revealTemplateStructure && revealTemplateStructure !== revealData) {
        const rebase = reconcileRevealedSheetWithTemplate_ACU(revealData, revealTemplateStructure, sheetKey, storageMode);
        effectiveRevealData = rebase.sheet;
        if (storageMode === 'sqlite') createSheetInsertPlan(effectiveRevealData);
        logDebug_ACU(`[V2 Persist] reveal_rebase: requestId=${options.requestId || 'unknown'}, sheetKey=${sheetKey}, inherited=${rebase.audit.inheritedColumns.length}, added=${rebase.audit.addedColumns.length}, hidden=${rebase.audit.hiddenColumns.length}, changed=${rebase.changed}。`);
      }
      const scheduleSummary = scheduleSummaryBySheet[sheetKey];
      checkpoints.push({
        kind: 'sheet_full',
        createdAt,
        reason: 'schema_change',
        sheetKey,
        data: effectiveRevealData,
        ...(scheduleSummary ? { scheduleSummary: deepClone_ACU(scheduleSummary) } : {}),
        event: { filledSheetKeys: [], changedSheetKeys: [sheetKey] },
        timeline: {
          kind: 'sheet_reveal' as const,
          activateAtMessageIndex: target.index,
          afterSeq: targetFrameLastLogSeq,
        },
        baseRevision: options.baseRevision !== undefined ? options.baseRevision : transactionContext.baseRevision,
      });
    }

    for (const change of requestedChanges.filter(item => item.kind === 'rebase')) {
      if (
        !Object.prototype.hasOwnProperty.call(activeReplayState, change.sheetKey)
      ) {
        throw new Error(`V2 sheet rebase requires an existing sheet: sheetKey=${change.sheetKey} is absent from the active checkpoint state.`);
      }
      if (deletedSheetKeys.includes(change.sheetKey)) {
        throw new Error(`V2 sheet rebase 不能与删除同一 sheetKey 组合：${change.sheetKey}。`);
      }
      const existingCheckpoint = frame.perSheetCheckpoints?.[change.sheetKey];
      if (existingCheckpoint && Number(existingCheckpoint.createdAt) > createdAt) {
        throw new Error(`V2 sheet checkpoint cannot replace a newer checkpoint: sheetKey=${change.sheetKey}, existingCreatedAt=${existingCheckpoint.createdAt}, requestedCreatedAt=${createdAt}.`);
      }
      const scheduleSummary = scheduleSummaryBySheet[change.sheetKey];
      checkpoints.push({
        kind: 'sheet_full',
        createdAt,
        reason: 'schema_change',
        sheetKey: change.sheetKey,
        data: rebaseSheets.get(change.sheetKey)!,
        ...(scheduleSummary ? { scheduleSummary: deepClone_ACU(scheduleSummary) } : {}),
        event: { filledSheetKeys: [], changedSheetKeys: [change.sheetKey] },
        timeline: {
          kind: 'sheet_rebase' as const,
          activateAtMessageIndex: target.index,
          afterSeq: targetFrameLastLogSeq,
        },
        baseRevision: options.baseRevision !== undefined ? options.baseRevision : transactionContext.baseRevision,
      });
    }

    for (const sheetKey of hideSheetKeys) {
      if (deletedSheetKeys.includes(sheetKey)) {
        throw new Error(`V2 sheet hide 不能与删除同一 sheetKey 组合：${sheetKey}。`);
      }
      let hideSource: RevealSourceResolution_ACU;
      const activeSheetData = (activeReplayState as Record<string, unknown>)[sheetKey];
      if (isObjectRecord_ACU(activeSheetData)) {
        hideSource = {
          status: 'resolved',
          sheetData: deepClone_ACU(activeSheetData) as Sheet_ACU,
          sourceKind: 'bounded_replay',
          messageIndex: target.index,
        };
      } else {
        hideSource = await resolveRevealSource_ACU(chat, isolationKey, target.index, sheetKey);
      }
      if (hideSource.status === 'indeterminate') {
        throw new Error(`V2 sheet hide 数据来源无法确认：sheetKey=${sheetKey}，reason=${hideSource.reason}。`);
      }
      if (hideSource.status === 'not_found') {
        throw new Error(`V2 sheet hide 无法定位待隐藏表的当前数据：sheetKey=${sheetKey}。`);
      }
      const existingCheckpoint = frame.perSheetCheckpoints?.[sheetKey];
      if (existingCheckpoint && Number(existingCheckpoint.createdAt) > createdAt) {
        throw new Error(`V2 sheet checkpoint cannot replace a newer checkpoint: sheetKey=${sheetKey}, existingCreatedAt=${existingCheckpoint.createdAt}, requestedCreatedAt=${createdAt}.`);
      }
      const scheduleSummary = scheduleSummaryBySheet[sheetKey];
      const hideSourcePresetName = typeof options.hideSourcePresetName === 'string' && options.hideSourcePresetName.trim().length > 0
        ? options.hideSourcePresetName
        : undefined;
      checkpoints.push({
        kind: 'sheet_full',
        createdAt,
        reason: 'schema_change',
        sheetKey,
        data: hideSource.sheetData,
        ...(scheduleSummary ? { scheduleSummary: deepClone_ACU(scheduleSummary) } : {}),
        ...(hideSourcePresetName ? { hideSourcePresetName } : {}),
        event: { filledSheetKeys: [], changedSheetKeys: [sheetKey] },
        timeline: {
          kind: 'sheet_hide' as const,
          activateAtMessageIndex: target.index,
          afterSeq: targetFrameLastLogSeq + 1,
        },
        baseRevision: options.baseRevision !== undefined ? options.baseRevision : transactionContext.baseRevision,
      });
    }


    const operationChanges = requestedChanges.filter((change): change is Extract<TemplateSheetChange_ACU, { kind: 'operations' }> => change.kind === 'operations');
    const operations = operationChanges.flatMap(change => change.operations.map(operation => deepClone_ACU(operation)));

    const entryOptions: AppendMutationLogEntryOptions_ACU | undefined = operations.length === 0 ? undefined : (() => {
      const seq = targetFrameLastLogSeq + 1;
      const parentRevision = frame.headRevision ?? null;
      return {
        seq,
        createdAt,
        source: 'template_assistant' as const,
        targetMessageIndex: target.index,
        aiFloor: countAiFloor_ACU(chat, target.index),
        filledSheetKeys: [] as string[],
        changedSheetKeys: operationChanges.map(change => change.sheetKey),
        groupKeys: [] as string[],
        operations,
        baseRevision: options.baseRevision !== undefined ? options.baseRevision : (transactionContext.baseRevision ?? parentRevision),
        parentRevision,
        writeSet,
      };
    })();

      let persistedCheckpoints = checkpoints;
      if (deletedSheetKeys.length > 0) {
        const terminalData = isObjectRecord_ACU(options.templateSource)
          ? deepClone_ACU(options.templateSource as TableDataObject_ACU)
          : deepClone_ACU(activeReplayState);
        deletedSheetKeys.forEach(sheetKey => delete (terminalData as Record<string, unknown>)[sheetKey]);
        for (const checkpoint of checkpoints) {
          const timelineKind = (checkpoint as any)?.timeline?.kind;
          if (timelineKind === 'sheet_reveal' || timelineKind === 'sheet_rebase') {
            (terminalData as Record<string, unknown>)[checkpoint.sheetKey] = deepClone_ACU(checkpoint.data);
          }
        }
        const terminalScheduleSummary = Object.fromEntries(
          Object.entries(scheduleSummaryBySheet).filter(([sheetKey]) => !deletedSheetKeys.includes(sheetKey)),
        );
        const terminalCheckpoint = buildCanonicalFullCheckpoint_ACU({
          createdAt,
          reason: 'schema_change',
          data: terminalData,
          scheduleSummary: terminalScheduleSummary,
          event: {
            filledSheetKeys: [],
            changedSheetKeys: [...new Set([
              ...requestedChanges.map(change => change.sheetKey),
              ...deletedSheetKeys,
            ])],
            groupKeys: [],
          },
          context: { messageIndex: target.index, aiFloor: countAiFloor_ACU(chat, target.index), isolationKey },
        });
        if (!terminalCheckpoint.checkpoint) throw new Error(terminalCheckpoint.error);
        frame.checkpoint = terminalCheckpoint.checkpoint;
        frame.logEntries = [];
        delete frame.perSheetCheckpoints;
        frame.headRevision = buildCommitRevision_ACU('checkpoint', generateEntryId_ACU());
        persistedCheckpoints = [];
        hardDeleteCheckpointCreated = true;

        const candidateChat = cloneChatWithTableFields_ACU(chat);
        for (const message of candidateChat) {
          if (isDataBearingMessage_ACU(message)) purgeSheetKeysFromMessage_ACU(message, deletedSheetKeys);
        }
        candidateChat[target.index].TavernDB_ACU_IsolatedData = isolatedData;
        downgradeOtherFullCheckpoints_ACU(candidateChat, isolationKey, target.index);
        const candidateValidationError = await validateHardDeleteCandidate_ACU(
          candidateChat, isolationKey, target.index, deletedSheetKeys, terminalData,
        );
        if (candidateValidationError) throw new Error(candidateValidationError);
      } else {
        frame.perSheetCheckpoints = {
          ...(frame.perSheetCheckpoints || {}),
          ...Object.fromEntries(checkpoints.map(checkpoint => [checkpoint.sheetKey, checkpoint])),
        };
        if (entryOptions) appendMutationLogEntry_ACU(frame, entryOptions);
      }
      if (activeReplay.requiresCheckpointConvergence || activeReplay.compatibilityRepairs?.length) {
        const candidateChat = buildCandidateChatWithIsolatedDataOverrides_ACU(
          chat,
          new Map([[target.index, isolatedData]]),
        );
        const candidateValidationError = await validateProvisionalConvergenceCandidate_ACU(
          candidateChat,
          isolationKey,
          target.index,
        );
        if (candidateValidationError) throw new Error(candidateValidationError);
        transactionContext.assertFresh?.('commitCurrentFloorTemplateChanges:before_convergence_save');
      }
      assertTemplateCommitChatContext_ACU(chat, options);
      sharedStateMutated = true;
      purgedMessageCount = deletedSheetKeys.length === 0 ? 0 : messageSnapshots.reduce((count, snapshot) => (
        purgeSheetKeysFromMessage_ACU(snapshot.message, deletedSheetKeys) ? count + 1 : count
      ), 0);
      target.message.TavernDB_ACU_IsolatedData = isolatedData;
      if (deletedSheetKeys.length > 0) {
        purgeSheetKeysFromMessage_ACU(target.message, deletedSheetKeys);
        downgradeOtherFullCheckpoints_ACU(chat, isolationKey, target.index);
      }
      writeMessageIdentity_ACU(target.message, {
        enabled: settings_ACU.dataIsolationEnabled,
        code: settings_ACU.dataIsolationCode,
      });
      const guideUpdated = setChatSheetGuideDataForIsolationKey_ACU(isolationKey, options.guideData, {
        reason: options.reason || 'visualizer_v2_schema_change',
        syncTemplateScope: options.syncTemplateScope === true,
        templateSource: options.templateSource,
        presetName: options.presetName,
        source: options.source,
        updatedAt: createdAt,
      });
      if (!guideUpdated) throw new Error('当前楼层模板提交无法写入 guideData。');
      primarySaveAttempted = true;
      await saveChatToHostStrict_ACU();
      logDebug_ACU(`[V2 Persist] 当前楼层模板提交完成: requestId=${options.requestId || 'unknown'}, messageIndex=${target.index}, checkpoints=${checkpoints.length}, checkpointTimelines=${checkpoints.map(checkpoint => `${checkpoint.sheetKey}:${checkpoint.timeline?.kind || 'none'}@${checkpoint.timeline?.afterSeq ?? 'none'}`).join(',') || 'none'}, operations=${operations.length}, baseRevision=${options.baseRevision ?? transactionContext.baseRevision ?? 'unknown'}, commitRevision=${frame.headRevision ?? 'unknown'}, isolationKey=${isolationKey}`);
      return {
        saved: true,
        mode: 'v2_commit',
        messageIndex: target.index,
        checkpoints: persistedCheckpoints,
        removedNullRowCount,
        ...(deletedSheetKeys.length > 0 ? { deletedSheetKeys, purgedMessageCount, hardDeleteCheckpointCreated } : {}),
      };
    } catch (error: any) {
      const stillCurrentChat = templateCommitChatStillCurrent_ACU(chat, options);
      if (sharedStateMutated) {
        restoreTemplateDeleteMessageSnapshots_ACU(messageSnapshots);
        if (convergenceRootSnapshot) {
          if (convergenceRootSnapshot.hadIsolatedData) convergenceRootSnapshot.message.TavernDB_ACU_IsolatedData = convergenceRootSnapshot.isolatedData;
          else delete convergenceRootSnapshot.message.TavernDB_ACU_IsolatedData;
        }
        if (stillCurrentChat) {
          setChatScopedConfigContainer_ACU(chat, previousScopeContainer);
          setChatSheetGuideContainer_ACU(chat, previousGuideContainer);
        }
      }
      if (primarySaveAttempted && stillCurrentChat) {
        try {
          await saveChatToHostStrict_ACU();
        } catch (rollbackError: any) {
          throw new Error(`${error?.message || String(error)}；回滚保存也失败：${rollbackError?.message || String(rollbackError)}`);
        }
      }
      throw error;
    }
  }, writeSet));
  } catch (error: any) {
    const message = error?.message || String(error);
    if (/runtime revision conflict/i.test(message)) {
      logDebug_ACU(`[V2 Persist] stale_revision_conflict: requestId=${options.requestId || 'unknown'}, baseRevision=${options.baseRevision ?? 'unknown'}。`);
      return { saved: false, error: `V2 stale_revision_conflict: ${message}` };
    }
    return { saved: false, error: message };
  }
}

export async function persistTableSheetCheckpointV2_ACU(
  options: PersistTableSheetCheckpointV2Options_ACU,
): Promise<{ saved: boolean; messageIndex?: number; checkpoint?: TableSheetCheckpointV2_ACU; error?: string }> {
  if (!options.transactionContext) {
    return { saved: false, error: 'V2 sheet checkpoint write requires TableWriteTransactionContext; direct unsafe writes are not allowed.' };
  }
  if (options.assumeCommitLock) return persistTableSheetCheckpointV2Core_ACU(options);
  return options.transactionContext.runCommit(() => persistTableSheetCheckpointV2Core_ACU(options), []);
}
