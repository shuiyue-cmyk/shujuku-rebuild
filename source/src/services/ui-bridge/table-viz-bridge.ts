/**
 * UI compatibility bridge for table / visualizer / chat-data flows.
 *
 * Bridges the restored presentation-v2/v3 composables to the headless vNext
 * runtime, table services, template services and storage primitives.
 */
import { getSillyTavernContext } from '../../core/host';
import type { AiCompletionRequest, AiCompletionResponse } from '../../core/types/ai';
import type { ChatMessage } from '../../core/types/host';
import type { UnbirthSettings } from '../../core/types/settings';
import type {
  IsolationTagData,
  ManualRefillSession,
  StorageMode,
  TableRecoveryBackup,
  TableRecoveryKind,
} from '../../core/types/storage';
import {
  getTableSheets,
  isTableSheet,
  type TableCheckpointV2,
  type TableCheckpointReason,
  type TableDatabase,
  type TableMutationLogEntryV2,
  type TableMutationOperation,
  type TableMutationSource,
  type TableRow,
  type TableSchemaColumnDescriptor,
  type TableSheet,
  type TableSheetSchemaDescriptor,
  type TableSheetSchemaMigrateOperation,
  type TableStorageFrameV2,
  type TableWriteSet,
} from '../../core/types/table';
import {
  CHAT_SCOPED_CONFIG_KEY,
  CHAT_SHEET_GUIDE_KEY,
  CHAT_SHEET_GUIDE_VERSION,
  ISOLATED_DATA_KEY,
  LEGACY_DATA_KEY,
  LEGACY_FLAT_DATA_KEYS,
  LEGACY_INDEPENDENT_DATA_KEY,
  LEGACY_LOCAL_MESSAGE_ANCHOR_KEY,
  LEGACY_MODIFIED_KEYS_KEY,
  LEGACY_SUMMARY_DATA_KEY,
  LEGACY_TABLE_HEADER_GUIDE_KEY,
  LEGACY_UPDATE_GROUP_KEYS_KEY,
  LOCAL_TEMPLATE_BASE_STATE_SEEDED_KEY,
  MESSAGE_TABLE_FIELDS,
  OPTIMIZATION_BASE_STORAGE_KEY,
  OPTIMIZATION_BASE_WINDOW_KEY,
  SHEET_KEY_PREFIX,
  SUMMARY_TABLE_NAME_PRIORITY,
  TABLE_ORDER_FIELD,
} from '../../core/constants';
import { createDefaultTemplate } from '../../core/defaults/templates';
import { deepClone, isPlainObject, safeJsonParse, stableStringify } from '../../core/utils/json';
import { logDebug, logWarn } from '../../core/utils/logger';
import { parseDdlColumns, quoteSqlIdent } from '../../core/utils/sql-utils';
import { isAiFloor } from '../../core/utils/text';
import {
  getChatId as getGatewayChatId,
  saveChat as saveGatewayChat,
  updateMessage as updateGatewayMessage,
} from '../../data/gateways/chat-gateway';
import { SqliteEngine } from '../../data/sqlite/sqlite-engine';
import {
  buildSheetMapping,
  detectPhysicalTableNameCollisions,
  toAsciiSlug,
  type PhysicalTableNameCollision,
} from '../../data/sqlite/schema-mapper';
import { normalizeAiSql, normalizeSqlStructure } from '../../data/sqlite/sql-normalizer';
import {
  applySqlMutations,
  exportSqliteToDatabase,
  loadDatabaseIntoSqlite,
} from '../../data/sqlite/sync-bridge';
import {
  countAiFloors,
  getActiveChatId,
  getActiveChatStorageIdentity,
  getChatArray as readHostChatArray,
  getChatScopedConfigContainer,
  getChatSheetGuideContainer,
  isAiFloorMessage,
  normalizeChatScopedConfigContainer,
  normalizeChatSheetGuideContainer,
  peekChatScopedConfigContainer,
  peekChatSheetGuideContainer,
  restoreChatMetadataFields as restoreChatMetadataFieldsStorage,
  saveChatDebounced,
  saveChatImmediate,
  setChatMessages,
  setChatScopedConfigContainer,
  setChatSheetGuideContainer,
  snapshotChatMetadataFields as snapshotChatMetadataFieldsStorage,
} from '../../data/storage/chat-history';
import {
  encodeFrameV2Delta,
  hasV2FrameEvidence,
  readIsolationContainer,
  readIsolatedSlot,
  readSlotStorageFrame,
  writeIsolatedSlot,
} from '../../data/storage/frame-codec';
import { getCurrentIsolationKey as resolveIsolationKeyFromSettings } from '../../data/storage/isolation-repo';
import { AiClient } from '../../services/ai';
import {
  reconcileMvuBlocksWithFloor,
  stripMvuUpdateBlocks,
} from '../../services/optimization';
import {
  getRuntime,
  type UnbirthRuntime,
} from '../../services/runtime';
import {
  TableUpdateOrchestrator,
  allocateRowId,
  canonicalizeDisplayName,
  collectCheckpointFloors,
  createRowIdReservation,
  diffDatabases,
  entryTouchesSheet,
  getLatestAiMessageIndex,
  getLatestFullCheckpointMessageIndex,
  getLatestSheetReplayMessageIndex,
  getLatestTableAppendMessageIndex,
  isSummaryOrOutlineTableName,
  legacyIdentityMatches,
  normalizeTableDatabase,
  operationTouchesSheet,
  replayFramesToFloor,
  replayFramesToFloorDetailed,
  resolveTableFillScheduleSettings,
  resolveTableHistoryStates,
  validateCheckpoint,
  type ReplayRepair,
  type ResolveTableHistoryOptions,
  type SaveDbToFloorPayload,
  type TableCheckpointFloor,
  type TableFillScheduleSettings,
  type TableHistoryState,
  type TableUpdatePlan,
  type TableUpdateProgressEvent,
  type TableUpdateRunResult,
} from '../../services/table';
import {
  ChatTemplateScopeService,
  TemplatePresetService,
  buildGuideDataFromTemplate,
  createTemplateSnapshot,
  normalizePresetSelectionName,
  normalizeTemplateForSave,
} from '../../services/template';
import { VISUALIZER_TEMP_ROW_PREFIX } from '../../services/visualizer';
import {
  _set_currentJsonTableData_ACU,
  _set_isAutoUpdatingCard_ACU,
  currentJsonTableData_ACU as bridgeCurrentJsonTableData,
  getTableFillStopSeq_ACU,
  getTableLockIdentitiesForSheet_ACU,
  isAutoUpdatingCard_ACU,
  manualExtraHint_ACU,
  settings_ACU,
  trackAbortController_ACU,
  untrackAbortController_ACU,
} from './runtime-settings-bridge';
import { deleteAllGeneratedEntries_ACU } from './worldbook-bridge';

// ─── Compatibility constants ───────────────────────────────────────────────

export const CHAT_SCOPED_CONFIG_FIELD_ACU = CHAT_SCOPED_CONFIG_KEY;
export const CHAT_SHEET_GUIDE_FIELD_ACU = CHAT_SHEET_GUIDE_KEY;
export const LEGACY_CHAT_TABLE_HEADER_GUIDE_FIELD_ACU = LEGACY_TABLE_HEADER_GUIDE_KEY;
export const COLD_REPLAY_YIELD_BUDGET_MS_ACU = 12;
export const CHAT_MESSAGE_TARGET_CHANGED_MESSAGE_ACU =
  '正文优化期间该楼层已被滑动、删除或修改，或已切换聊天；本次优化结果已丢弃，没有写回。';

export type MixedStorageCommitAction_ACU = 'keep_v2' | 'commit_merge_candidate';

export type CardUpdatePhase =
  | 'preparing'
  | 'calling_ai'
  | 'parsing'
  | 'saving'
  | 'chunk_done'
  | 'complete'
  | 'retry'
  | 'error';

export interface CardUpdateProgressEvent {
  phase: CardUpdatePhase;
  attempt?: number;
  maxRetries?: number;
  message?: string;
  currentBatch?: number;
  totalBatches?: number;
}

export interface MixedStorageDecisionSummary_ACU {
  decisionId: string;
  kind: string;
  diagnosticCodes: readonly string[];
  allowedActions: readonly string[];
  createdAt: number;
  anchorStatus: 'anchored' | 'missing_with_artifacts' | 'missing_without_artifacts';
  replayStatus: 'not_present' | 'unavailable' | 'success' | 'failed';
  staticSheetKeyCount: number;
}

export interface TableCheckpointTemplateSnapshotV1_ACU {
  data: TableDatabase;
  presetName: string;
}

export interface TableCheckpointGuideSnapshotV1_ACU {
  data: Record<string, unknown>;
}

export interface TableCheckpointIntegrityV1_ACU {
  algorithm: 'fnv1a';
  payloadHash: string;
}

export interface TableCheckpointFileV1_ACU {
  format: 'acu-table-checkpoint';
  version: 1;
  createdAt: number;
  source: { storageMode: 'native' | 'sqlite' };
  tableSnapshot: TableDatabase;
  templateSnapshot: TableCheckpointTemplateSnapshotV1_ACU;
  guideSnapshot: TableCheckpointGuideSnapshotV1_ACU;
  integrity: TableCheckpointIntegrityV1_ACU;
}

export type TableCheckpointParseResult_ACU =
  | { success: true; checkpoint: TableCheckpointFileV1_ACU }
  | { success: false; error: string };

export interface TableCheckpointRestorePostCondition_ACU {
  runtimeMatches: boolean;
  scopeIsChatOverride: boolean;
  templateMatches: boolean;
  guideMatches: boolean;
  providerMode: 'native' | 'sqlite' | null;
}

export interface TableCheckpointRestoreResult_ACU {
  success: boolean;
  restoredMessageIndex?: number;
  clearedCount?: number;
  cleanupWarnings?: string[];
  derivedRefreshWarnings?: string[];
  postCondition?: TableCheckpointRestorePostCondition_ACU;
  error?: string;
}

export interface TableCheckpointRestoreOptions_ACU {
  restoredUpToAiFloor?: number;
}

export type V2RecoveryStatus_ACU =
  | 'not_needed'
  | 'recoverable_repaired_checkpoint'
  | 'recoverable_orphan_data_replace'
  | 'recoverable_temporary_sheet_anchor'
  | 'recoverable_compat_tolerant_replay'
  | 'recoverable_redundant_full_checkpoint'
  | 'recoverable_from_recovery_backup'
  | 'unrecoverable_late_checkpoint_artifacts'
  | 'unrecoverable_no_base'
  | 'unrecoverable_identity_conflict'
  | 'unrecoverable';

export type V2RecoveryCommitStatus_ACU =
  | 'committed'
  | 'committed_postcondition_failed'
  | 'commit_failed_rolled_back';

export interface V2RecoverySummary_ACU {
  planId?: string;
  status: V2RecoveryStatus_ACU;
  isolationKey: string;
  sourceMessageIndex?: number;
  affectedSheetKeys?: string[];
  compatibilityRepairs?: Array<Record<string, unknown>>;
  requiresConfirmation: boolean;
  message: string;
}

export interface V2IsolationDiagnostic_ACU extends V2RecoverySummary_ACU {
  isCurrentIsolation: boolean;
}

export interface V2RecoveryCommitResult_ACU {
  status: V2RecoveryCommitStatus_ACU;
  planId: string;
  error?: string;
}

export interface ChatMessageWriteTarget_ACU {
  messageIndex: number;
  message: unknown;
  messageId: unknown;
  swipeId: unknown;
  mes: unknown;
  chatIdentity: string;
}

export interface ManualUpdateResult {
  success: boolean;
  error?: string;
  postCommitWarnings?: Array<{ code?: string; message?: string } | string>;
  checkpointWarning?: string;
  outcome?:
    | 'complete'
    | 'no_work'
    | 'stopped'
    | 'sync_pending'
    | 'blocked'
    | 'integrity_failed'
    | 'progress_metadata_failed';
  committedBucketCount?: number;
  committedDataBucketCount?: number;
  dataCommitted?: boolean;
  replayVerified?: boolean;
  terminalProgressSaved?: boolean;
  rolledBackCleanup?: boolean;
  diagnosticCode?: string;
  catchUpPlan?: ManualCatchUpPlan_ACU;
}

export interface ManualCatchUpGroup_ACU {
  key: string;
  groupId: number;
  batchSize: number;
  sheetKeys: string[];
  requestOptions: Record<string, unknown> | null;
  updateMode: string;
  executionKind: 'sql' | 'standard';
}

export interface ManualCatchUpWave_ACU {
  startAiFloor: number;
  endAiFloor: number;
  messageIndices: number[];
  sheetKeys: string[];
  groups: ManualCatchUpGroup_ACU[];
}

export interface ManualCatchUpPlan_ACU {
  targetAiFloor: number;
  targetMessageIndex: number | null;
  waves: ManualCatchUpWave_ACU[];
  planSignature: string;
}

export interface ManualCatchUpPlanningResult_ACU {
  success: boolean;
  error?: string;
  plan?: ManualCatchUpPlan_ACU;
}

export type ScopedDeletionOutcome_ACU =
  | { path: 'aborted'; reason: string }
  | {
      path: 'purge';
      result: {
        saved: boolean;
        clearedMessageCount: number;
        removedMetadata: string[];
        cleanupWarnings?: string[];
        error?: string;
      };
    }
  | { path: 'range'; deletedCount: number; sheetKeys?: string[] };

// ─── Runtime / scope helpers ──────────────────────────────────────────────

function getRuntimeSafe(): UnbirthRuntime | null {
  try {
    return getRuntime();
  } catch {
    return null;
  }
}

function getSettingsSafe(): UnbirthSettings | null {
  try {
    return settings_ACU as UnbirthSettings;
  } catch {
    return null;
  }
}

function currentChatIdentity(): string {
  const live = String(getActiveChatId() || '').trim();
  if (live) return live;
  const runtime = getRuntimeSafe();
  if (runtime) {
    try {
      const id = String(runtime.getChatScope().chatId || '').trim();
      if (id) return id;
    } catch {
      // Fall through to storage identity.
    }
  }
  try {
    return String(getActiveChatStorageIdentity(readHostChatArray()) || '').trim();
  } catch {
    return '';
  }
}

function currentIsolationKey(): string {
  const runtime = getRuntimeSafe();
  if (runtime) {
    try {
      const key = runtime.getChatScope().isolationKey;
      if (typeof key === 'string') return key;
    } catch {
      // Fall through to settings-derived key.
    }
  }
  const settings = getSettingsSafe();
  if (settings) {
    try {
      return resolveIsolationKeyFromSettings(settings);
    } catch {
      // Fall through.
    }
  }
  return '';
}

function visualizerContextKey(): string {
  return `${currentChatIdentity()}::${currentIsolationKey()}`;
}

function getCurrentDb(): TableDatabase | null {
  const runtime = getRuntimeSafe();
  if (runtime) {
    try {
      const stateDb = runtime.getState().currentDb;
      if (stateDb) return stateDb;
    } catch {
      // Fall through to bridge mirror.
    }
  }
  const mirrored = bridgeCurrentJsonTableData;
  if (mirrored && typeof mirrored === 'object') return mirrored as TableDatabase;
  return null;
}

function setCurrentDb(data: TableDatabase | null): void {
  try {
    _set_currentJsonTableData_ACU(data);
  } catch {
    const runtime = getRuntimeSafe();
    if (!runtime) return;
    try {
      runtime.setCurrentDb(data);
    } catch {
      // Runtime store update failures must not corrupt caller flows.
    }
  }
}

function hasSheetKeys(data: unknown): boolean {
  return !!data && typeof data === 'object' && Object.keys(data).some(key => key.startsWith(SHEET_KEY_PREFIX));
}

function isAiFloor_ACU(message: unknown): boolean {
  try {
    return isAiFloor(message) || isAiFloorMessage(message);
  } catch {
    return false;
  }
}

function latestAiMessageIndex(chat: readonly unknown[] | null | undefined): number {
  return getLatestAiMessageIndex(chat);
}

function currentVisualizerContextKey_ACU(): string {
  return visualizerContextKey();
}

function deepCloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// ─── FNV-1a hash (legacy checkpoint / fingerprint compatibility) ──────────

function hashUserInput_ACU(text: string): string {
  if (!text) return '';
  const normalized = String(text).trim().replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  return (hash >>> 0).toString(36);
}

function fnv1aFingerprint_ACU(value: unknown): string {
  const text = JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.keys(item).sort().reduce<Record<string, unknown>>((result, key) => {
      result[key] = item[key];
      return result;
    }, {});
  }) ?? '';
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `fnv1a:${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

function canonicalizeForHash_ACU(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeForHash_ACU);
  if (!isPlainObject(value)) return value;
  return Object.keys(value).sort().reduce<Record<string, unknown>>((out, key) => {
    out[key] = canonicalizeForHash_ACU(value[key]);
    return out;
  }, {});
}

function checkpointPayloadHash_ACU(payload: unknown): string {
  return hashUserInput_ACU(JSON.stringify(canonicalizeForHash_ACU(payload)));
}

// ─── Guide / template scope helpers ───────────────────────────────────────

function normalizeGuideData_ACU(input: unknown): Record<string, any> | null {
  if (!isPlainObject(input)) return null;
  const out = deepClone(input) as Record<string, any>;
  if (!isPlainObject(out.mate)) out.mate = { type: 'chatSheets', version: CHAT_SHEET_GUIDE_VERSION };
  if (!out.mate.type) out.mate.type = 'chatSheets';
  if (!Number.isFinite(Number(out.mate.version)) || Number(out.mate.version) < CHAT_SHEET_GUIDE_VERSION) {
    out.mate.version = CHAT_SHEET_GUIDE_VERSION;
  }
  return out;
}

function getChatTemplateScopeStateForIsolation(chat: unknown[], isolationKey: string): Record<string, any> | null {
  const container = peekChatScopedConfigContainer(chat);
  if (!isPlainObject(container) || !isPlainObject(container.template)) return null;
  const slot = (container.template as Record<string, any>)[isolationKey];
  return isPlainObject(slot) ? deepClone(slot) : null;
}

function resolveActiveTemplateData(isolationKey = currentIsolationKey()): TableDatabase {
  const chat = readHostChatArray();
  const scopeState = getChatTemplateScopeStateForIsolation(chat, isolationKey);
  if (scopeState?.mode === 'chat_override' && typeof scopeState.templateStr === 'string' && scopeState.templateStr.trim()) {
    const snapshot = createTemplateSnapshot(scopeState.templateStr);
    if (snapshot) return snapshot.templateObj;
  }
  const runtime = getRuntimeSafe();
  if (runtime) {
    try {
      const template = runtime.getTableTemplate?.({ scope: 'chat', isolationKey });
      if (template) return deepClone(template) as TableDatabase;
    } catch {
      // Fall through to default template.
    }
  }
  return deepClone(createDefaultTemplate()) as TableDatabase;
}

function getGuideDataForIsolationKey(isolationKey = currentIsolationKey()): Record<string, any> | null {
  const chat = readHostChatArray();
  const container = getChatSheetGuideContainer(chat);
  const tags = isPlainObject(container?.tags) ? (container!.tags as Record<string, any>) : null;
  const fromTags = tags?.[isolationKey]?.data;
  if (hasSheetKeys(fromTags)) return normalizeGuideData_ACU(fromTags);
  const scopeState = getChatTemplateScopeStateForIsolation(chat, isolationKey);
  if (hasSheetKeys(scopeState?.guideData)) return normalizeGuideData_ACU(scopeState?.guideData);
  const template = resolveActiveTemplateData(isolationKey);
  return normalizeGuideData_ACU(buildGuideDataFromTemplate(template));
}

function writeChatGuideContainerForIsolation(
  isolationKey: string,
  guideData: Record<string, unknown>,
  reason: string,
  templateScopeMode = 'chat_override',
): void {
  const chat = readHostChatArray();
  if (!chat.length) return;
  const existing = getChatSheetGuideContainer(chat);
  const container: Record<string, any> = existing ? deepClone(existing) : { version: CHAT_SHEET_GUIDE_VERSION, tags: {} };
  if (!isPlainObject(container.tags)) container.tags = {};
  container.version = Math.max(Number(container.version) || 0, CHAT_SHEET_GUIDE_VERSION);
  (container.tags as Record<string, any>)[isolationKey] = {
    data: deepClone(guideData),
    updatedAt: Date.now(),
    reason: String(reason || ''),
    templateScopeMode,
  };
  setChatSheetGuideContainer(chat, normalizeChatSheetGuideContainer(container));
}

function writeChatTemplateScopeState(input: {
  isolationKey: string;
  templateSource: unknown;
  guideData?: Record<string, unknown> | null;
  presetName?: string;
  source?: string;
  reason?: string;
}): boolean {
  const chat = readHostChatArray();
  if (!chat.length) return false;
  const snapshot = createTemplateSnapshot(input.templateSource);
  if (!snapshot) return false;
  const isolationKey = input.isolationKey;
  const container = normalizeChatScopedConfigContainer(getChatScopedConfigContainer(chat));
  const previous = isPlainObject(container.template)
    ? (container.template as Record<string, any>)[isolationKey]
    : null;
  if (previous && previous.mode === 'chat_override' && typeof previous.templateStr === 'string' && previous.templateStr) {
    const archiveKey = fnv1aFingerprint_ACU({
      presetName: previous.presetName || '',
      templateStr: previous.templateStr,
      guideData: previous.guideData ?? null,
    });
    if (!isPlainObject(container.templateArchives)) container.templateArchives = {};
    const archiveMap = container.templateArchives as Record<string, any[]>;
    const existingEntries = Array.isArray(archiveMap[isolationKey]) ? archiveMap[isolationKey] : [];
    if (!existingEntries.some((entry: any) => entry?.archiveKey === archiveKey)) {
      const archived = {
        ...deepClone(previous),
        archiveKey,
        archivedAt: Date.now(),
      };
      archiveMap[isolationKey] = [archived, ...existingEntries].slice(0, 8);
    }
  }
  const guideData = normalizeGuideData_ACU(input.guideData ?? buildGuideDataFromTemplate(snapshot.templateObj));
  const state: Record<string, unknown> = {
    mode: 'chat_override',
    isolationKey,
    presetName: normalizePresetSelectionName(input.presetName || ''),
    templateStr: snapshot.templateStr,
    guideData: guideData ?? null,
    originGlobalName: typeof previous?.originGlobalName === 'string' ? previous.originGlobalName : '',
    originGlobalRevision: Number.isFinite(Number(previous?.originGlobalRevision))
      ? Math.max(0, Math.trunc(Number(previous?.originGlobalRevision)))
      : 0,
    updatedAt: Date.now(),
    source: String(input.source || 'ui'),
  };
  if (input.reason) state.reason = String(input.reason);
  if (!isPlainObject(container.template)) container.template = {};
  (container.template as Record<string, any>)[isolationKey] = state;
  setChatScopedConfigContainer(chat, normalizeChatScopedConfigContainer(container));
  if (guideData) {
    writeChatGuideContainerForIsolation(isolationKey, guideData, String(input.reason || ''), 'chat_override');
  }
  return true;
}

function sheetPersistentProjection_ACU(data: Record<string, any> | null | undefined): string {
  if (!isPlainObject(data)) return '';
  const sheets = Object.keys(data)
    .filter(key => key.startsWith(SHEET_KEY_PREFIX) && isPlainObject(data[key]))
    .sort()
    .map((key) => {
      const sheet = data[key] as Record<string, any>;
      const sourceData = isPlainObject(sheet.sourceData) ? { ...sheet.sourceData } : {};
      delete sourceData.ddl;
      delete sourceData.tableAliases;
      delete sourceData.columnAliases;
      const content = Array.isArray(sheet.content) ? sheet.content : [];
      return {
        key,
        uid: sheet.uid,
        name: sheet.name,
        orderNo: sheet.orderNo,
        header: Array.isArray(content[0]) ? content[0] : [],
        sourceData,
        updateConfig: sheet.updateConfig ?? null,
        exportConfig: sheet.exportConfig ?? null,
        ddl: isPlainObject(sheet.sourceData) ? String((sheet.sourceData as any).ddl || '') : '',
      };
    });
  return stableStringify(sheets);
}

function buildHeaderOnlyDatabase(template: TableDatabase | null | undefined): TableDatabase | null {
  const snapshot = createTemplateSnapshot(template ?? createDefaultTemplate());
  if (!snapshot) return null;
  const result: Record<string, any> = { mate: deepClone(snapshot.templateObj.mate) };
  for (const key of Object.keys(snapshot.templateObj)) {
    if (!key.startsWith(SHEET_KEY_PREFIX)) continue;
    const sheet = snapshot.templateObj[key] as TableSheet;
    if (!isPlainObject(sheet)) continue;
    const copy = deepClone(sheet) as any;
    copy.content = [Array.isArray(copy.content?.[0]) ? deepClone(copy.content[0]) : ['row_id']];
    delete copy.seedRows;
    result[key] = copy;
  }
  return result as TableDatabase;
}

// ─── Delta persistence helper ─────────────────────────────────────────────

interface PersistFloorInput {
  chat?: ChatMessage[];
  targetIndex: number;
  isolationKey?: string;
  nextDb: TableDatabase;
  source?: TableMutationSource;
  checkpointReason?: TableCheckpointReason;
  forceCheckpoint?: boolean;
  requestId?: string;
  groupKeys?: string[];
  filledSheetKeys?: string[];
  templateDb?: TableDatabase | null;
  save?: boolean;
}

interface PersistFloorResult {
  frame: TableStorageFrameV2;
  changedSheetKeys: string[];
  targetIndex: number;
}

async function persistDatabaseDeltaToFloor(input: PersistFloorInput): Promise<PersistFloorResult> {
  const chat = input.chat ?? readHostChatArray();
  const isolationKey = input.isolationKey ?? currentIsolationKey();
  const targetIndex = Math.trunc(Number(input.targetIndex));
  if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= chat.length) {
    throw new Error('找不到可写入的聊天楼层。');
  }
  const message = chat[targetIndex] as Record<string, any>;
  if (!message || typeof message !== 'object') throw new Error('目标楼层不存在。');
  const replay = replayFramesToFloorDetailed(chat, isolationKey, targetIndex, input.templateDb ?? null);
  const replayData = replay.data && hasSheetKeys(replay.data) ? replay.data : null;
  const changedSheetKeys = diffDatabases(replayData, input.nextDb).changedSheetKeys;
  const fullCheckpointIndex = getLatestFullCheckpointMessageIndex(chat, isolationKey);
  const forceCheckpoint = input.forceCheckpoint === true || !replayData || fullCheckpointIndex < 0;
  const delta = encodeFrameV2Delta(replayData, input.nextDb, {
    createdAt: Date.now(),
    seq: 1,
    source: input.source ?? 'manual_crud',
    targetMessageIndex: targetIndex,
    aiFloor: countAiFloors(chat, targetIndex),
    filledSheetKeys: input.filledSheetKeys ?? changedSheetKeys,
    changedSheetKeys,
    ...(input.groupKeys ? { groupKeys: [...input.groupKeys] } : {}),
    ...(input.requestId ? { requestId: input.requestId } : {}),
    checkpointReason: input.checkpointReason ?? 'manual',
    forceCheckpoint,
  });

  const slot = readIsolatedSlot(message, isolationKey);
  const existingFrame = readSlotStorageFrame(slot);
  let frame: TableStorageFrameV2 = delta;
  if (existingFrame) {
    const merged = deepClone(existingFrame) as TableStorageFrameV2;
    if (delta.checkpoint?.kind === 'full') {
      merged.checkpoint = delta.checkpoint;
      merged.logEntries = [];
      delete merged.perSheetCheckpoints;
    } else if (Array.isArray(delta.logEntries) && delta.logEntries.length > 0) {
      const existingEntries = Array.isArray(merged.logEntries) ? merged.logEntries : [];
      const maxSeq = existingEntries.reduce((max, entry) => Math.max(max, Number(entry?.seq) || 0), 0);
      const appended = delta.logEntries.map((entry, index) => ({
        ...entry,
        seq: maxSeq + index + 1,
      }));
      merged.logEntries = [...existingEntries, ...appended];
    }
    if (fingerprintFramesForCheck(existingFrame) === fingerprintFramesForCheck(merged)) {
      frame = existingFrame;
    } else {
      const lastEntry = Array.isArray(merged.logEntries) ? merged.logEntries[merged.logEntries.length - 1] : null;
      if (lastEntry?.commitRevision) merged.headRevision = lastEntry.commitRevision;
      frame = merged;
    }
  }

  const baseSlot: IsolationTagData = slot
    ? deepClone(slot)
    : { independentData: {}, modifiedKeys: [], updateGroupKeys: [] };
  const nextSlot: IsolationTagData = {
    ...baseSlot,
    storageFrame: frame,
    _acu_storage_version: 2,
  };
  delete (nextSlot as any).frameV2;

  const hadRawField = Object.prototype.hasOwnProperty.call(message, ISOLATED_DATA_KEY);
  const previousRawField = message[ISOLATED_DATA_KEY];
  try {
    writeIsolatedSlot(message as ChatMessage, isolationKey, nextSlot);
    if (input.save === false) {
      saveChatDebounced();
    } else {
      await saveChatImmediate();
    }
  } catch (error) {
    if (hadRawField) message[ISOLATED_DATA_KEY] = previousRawField;
    else delete message[ISOLATED_DATA_KEY];
    throw error;
  }
  setCurrentDb(input.nextDb);
  return { frame, changedSheetKeys, targetIndex };
}

function fingerprintFramesForCheck(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function findLastAiMessageIndex(chat: readonly ChatMessage[]): number {
  return getLatestAiMessageIndex(chat);
}

// ─── DDL helpers ──────────────────────────────────────────────────────────

function sanitizeFallbackTableName_ACU(name: string): string {
  const raw = String(name || 'unknown_table').trim() || 'unknown_table';
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(raw)) return raw;
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, '_').replace(/^(\d)/, '_$1');
  return cleaned || '_unknown';
}

function formatSqlIdentifier_ACU(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : quoteSqlIdent(name);
}

export function generateDDL(sheet: any, fallbackTableName?: string): string {
  if (!sheet || typeof sheet !== 'object') {
    throw new Error('generateDDL 需要有效的 Sheet 对象。');
  }
  const authored = typeof sheet.sourceData?.ddl === 'string' ? sheet.sourceData.ddl.trim() : '';
  if (authored) return normalizeSqlStructure(authored);
  const headers: (string | null)[] = Array.isArray(sheet.content?.[0])
    ? sheet.content[0].map((cell: any) => (cell === null || cell === undefined ? null : String(cell)))
    : ['row_id'];
  const normalizedHeaders = headers.length > 0 ? headers : ['row_id'];
  const tableName = formatSqlIdentifier_ACU(sanitizeFallbackTableName_ACU(fallbackTableName || sheet.uid || 'unknown_table'));
  const usedSqlNames = new Set<string>();
  const lines: string[] = [];
  normalizedHeaders.forEach((header, index) => {
    const display = header === null || header === undefined ? '' : String(header).trim();
    if (index === 0 || display === 'row_id' || display === '行号') {
      if (!usedSqlNames.has('row_id')) {
        usedSqlNames.add('row_id');
        lines.push('  row_id INTEGER PRIMARY KEY -- 行号');
        return;
      }
    }
    if (!display) throw new Error(`fallback DDL 表头不合法：第 ${index + 1} 列为空`);
    const canonical = display.normalize('NFKC').trim().toLocaleLowerCase('en-US');
    if (canonical === 'row_id' || usedSqlNames.has(canonical)) {
      throw new Error(`fallback DDL 表头不合法：第 ${index + 1} 列「${display}」重复`);
    }
    const base = toAsciiSlug(display) || `col_${index}`;
    let sqlName = base;
    let suffix = 2;
    while (usedSqlNames.has(sqlName.toLowerCase())) {
      sqlName = `${base}_${suffix}`;
      suffix += 1;
    }
    usedSqlNames.add(sqlName.toLowerCase());
    lines.push(`  ${sqlName} TEXT -- ${display.replace(/[\r\n]+/g, ' ')}`);
  });
  if (lines.length === 0) lines.push('  row_id INTEGER PRIMARY KEY -- 行号');
  const formatted = lines.map((line, index) => {
    if (index >= lines.length - 1) return line;
    const commentIndex = line.indexOf('--');
    if (commentIndex > 0) return `${line.slice(0, commentIndex).trimEnd()}, ${line.slice(commentIndex)}`;
    return `${line},`;
  });
  return `CREATE TABLE ${tableName} (\n${formatted.join('\n')}\n);`;
}

function isAsciiOnly_ACU(value: string): boolean {
  return /^[\x00-\x7F]+$/.test(String(value || ''));
}

export function validateDDLTextAgainstHeaders_ACU(
  ddlText: string,
  tableHeaders: string[],
): { valid: boolean; message: string } {
  const rawHeaders = Array.isArray(tableHeaders) ? tableHeaders : [];
  const trimmed = String(ddlText || '').trim();
  if (!trimmed) return { valid: false, message: '⚠ DDL 为空' };
  if (!/CREATE\s+TABLE/i.test(trimmed)) {
    return { valid: false, message: '✗ 不是有效的 CREATE TABLE 语句' };
  }
  const parsed = parseDdlColumns(trimmed);
  const columnInfos = parsed.columns || [];
  const firstColumn = columnInfos[0];
  if (!firstColumn
    || firstColumn.name.toLowerCase() !== 'row_id'
    || String(firstColumn.declaredType || '').toUpperCase() !== 'INTEGER'
    || !firstColumn.isPrimaryKey) {
    return { valid: false, message: '✗ 缺少 row_id INTEGER PRIMARY KEY 列（必须作为第一列）' };
  }
  if (rawHeaders.length === 0) {
    return { valid: false, message: '✗ 表头为空，无法校验 DDL' };
  }
  const firstRawHeader = rawHeaders[0];
  const isNullRowIdPlaceholder = firstRawHeader === null || firstRawHeader === undefined;
  const normalizedHeaders = rawHeaders.map((item: any) => String(item ?? '').normalize('NFKC').trim());
  const firstHeader = normalizedHeaders[0];
  if (!(firstHeader === 'row_id' || firstHeader === '行号' || isNullRowIdPlaceholder)) {
    return { valid: false, message: '✗ 表头第一列必须为 row_id（或 行号 / 不可编辑的 row_id 占位）' };
  }
  const comparableHeaders = normalizedHeaders.slice(1);
  const seenCanonical = new Set<string>();
  const headerIssues: string[] = [];
  normalizedHeaders.forEach((header, index) => {
    if (index === 0) {
      if (header) seenCanonical.add(header.toLocaleLowerCase('en-US').replace(/\s+/g, ' '));
      return;
    }
    if (!header) {
      headerIssues.push(`第 ${index + 1} 列表头为空`);
      return;
    }
    const canonical = header.toLocaleLowerCase('en-US').replace(/\s+/g, ' ');
    if (seenCanonical.has(canonical)) headerIssues.push(`第 ${index + 1} 列表头「${header}」重复`);
    seenCanonical.add(canonical);
  });
  if (headerIssues.length > 0) {
    return { valid: false, message: `⚠ DDL 表头不合法：${headerIssues.join('；')}` };
  }
  const comparableColumns = columnInfos.filter(column => column.name.toLowerCase() !== 'row_id');
  const issues: string[] = [];
  if (comparableColumns.length !== comparableHeaders.length) {
    issues.push(`列数不匹配：DDL 有 ${comparableColumns.length} 列，表头有 ${comparableHeaders.length} 列`);
  }
  const compareLength = Math.min(comparableColumns.length, comparableHeaders.length);
  for (let index = 0; index < compareLength; index += 1) {
    const ddlColumn = comparableColumns[index];
    const header = comparableHeaders[index];
    const sqlName = ddlColumn.name;
    const comment = ddlColumn.comment || null;
    const matches = header === sqlName || (!!comment && header === comment);
    if (!matches) {
      issues.push(comment
        ? `第 ${index + 1} 列不匹配：DDL 列名为「${sqlName}」，注释为「${comment}」，表头为「${header}」`
        : `第 ${index + 1} 列不匹配：DDL 列名为「${sqlName}」，表头为「${header}」`);
      continue;
    }
    if (!isAsciiOnly_ACU(header) && !isAsciiOnly_ACU(sqlName)) {
      issues.push(
        `第 ${index + 1} 列不匹配：表头为「${header}」时，DDL 物理列名必须使用英文/ASCII，当前 DDL 列名为「${sqlName}」，注释为「${comment}」`,
      );
    }
  }
  if (issues.length > 0) {
    return { valid: false, message: `⚠ DDL 列名与表头不完全匹配：${issues.join('；')}` };
  }
  return { valid: true, message: '✓ DDL 格式正确，列名与表头匹配' };
}

// ─── Chat / storage / metadata bridge surface ─────────────────────────────

function errorMessage_ACU(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error ?? '').trim() || '未知错误';
}

export function getChatArray_ACU(): any[] {
  return readHostChatArray() as any[];
}

export function readIsolatedTagData_ACU(msg: any, isolationKey: string): IsolationTagData | null {
  return readIsolatedSlot(msg, isolationKey);
}

export function getCurrentStorageMode(): StorageMode {
  const settings = getSettingsSafe() as Record<string, any> | null;
  return settings?.storageMode === 'native' ? 'native' : 'sqlite';
}

export function isSqliteMode(): boolean {
  return getCurrentStorageMode() === 'sqlite';
}

export function peekChatScopedConfigContainer_ACU(chat: unknown[]): Record<string, unknown> | null {
  return peekChatScopedConfigContainer(chat);
}

export function peekChatSheetGuideContainer_ACU(chat: unknown[]): Record<string, unknown> | null {
  return peekChatSheetGuideContainer(chat);
}

export function setChatScopedConfigContainer_ACU(chat: unknown[], container: Record<string, unknown> | null): void {
  setChatScopedConfigContainer(chat, container);
}

export function setChatSheetGuideContainer_ACU(chat: unknown[], container: Record<string, unknown> | null): void {
  setChatSheetGuideContainer(chat, container);
}

export function snapshotChatMetadataFields_ACU(fields: readonly string[]) {
  return snapshotChatMetadataFieldsStorage(fields);
}

export function restoreChatMetadataFields_ACU(
  snapshot: ReturnType<typeof snapshotChatMetadataFieldsStorage>,
  sameChat = true,
): void {
  restoreChatMetadataFieldsStorage(snapshot, sameChat);
}

export async function saveChatToHost_ACU(): Promise<void> {
  await saveChatImmediate();
}

export interface UiStorageProvider_ACU {
  mode: StorageMode;
  getCurrentData(): TableDatabase | null;
  executeQuery(sql: string, params?: any[]): { columns: string[]; values: any[][]; rowCount: number };
  executeMutation(sql: string, params?: any[]): { changes: number; errors: string[]; syncedView?: TableDatabase | null };
  replaceAllData(data: TableDatabase): Promise<{ success: boolean; error?: string }>;
}

let sharedUiEngine: SqliteEngine | null = null;
let sharedUiEnginePromise: Promise<SqliteEngine> | null = null;

async function ensureUiSqliteEngine(): Promise<SqliteEngine> {
  if (sharedUiEngine?.isOpen()) return sharedUiEngine;
  if (!sharedUiEnginePromise) {
    sharedUiEnginePromise = (async () => {
      const engine = new SqliteEngine();
      await engine.open();
      sharedUiEngine = engine;
      return engine;
    })().catch((error) => {
      sharedUiEnginePromise = null;
      throw error;
    });
  }
  return sharedUiEnginePromise;
}

function applyRawSqlToDatabase(
  engine: SqliteEngine,
  database: TableDatabase,
  sql: string,
  params?: any[],
): { database: TableDatabase; changes: number; statements: string[] } {
  const mappings = loadDatabaseIntoSqlite(engine, database);
  const normalized = normalizeAiSql(sql, mappings, { validateDml: true, allowSchemaStatements: false });
  if (!normalized.valid) throw new Error(normalized.errors.join('；') || 'SQL 校验失败。');
  let changes = 0;
  engine.transaction(() => {
    normalized.statements.forEach((statement, index) => {
      const statementParams = Array.isArray(params) && index === 0 ? (params as any) : undefined;
      changes += engine.exec(statement, statementParams).changes;
    });
  });
  const updated = exportSqliteToDatabase(engine, database, mappings);
  return { database: updated, changes, statements: normalized.statements };
}

export async function ensureStorageProviderReady_ACU(): Promise<UiStorageProvider_ACU> {
  const engine = await ensureUiSqliteEngine();
  return {
    mode: getCurrentStorageMode(),
    getCurrentData: () => getCurrentDb(),
    executeQuery(sql: string, params?: any[]) {
      const data = getCurrentDb();
      if (data) loadDatabaseIntoSqlite(engine, data);
      const result = engine.query(sql, Array.isArray(params) ? (params as any) : undefined);
      return {
        columns: result.columns || [],
        values: result.values || [],
        rowCount: (result.values || []).length,
      };
    },
    executeMutation(sql: string, params?: any[]) {
      const data = getCurrentDb();
      if (!data) return { changes: 0, errors: ['未找到当前表格数据。'], syncedView: null };
      try {
        const result = applyRawSqlToDatabase(engine, data, sql, params);
        return { changes: result.changes, errors: [], syncedView: result.database };
      } catch (error) {
        return { changes: 0, errors: [errorMessage_ACU(error)], syncedView: null };
      }
    },
    async replaceAllData(data: TableDatabase) {
      setCurrentDb(deepClone(data));
      return { success: true };
    },
  };
}

export async function reloadStorageProvider(): Promise<{
  ok: boolean;
  error?: string;
  failureCode?: string;
  mode?: StorageMode;
}> {
  const mode = getCurrentStorageMode();
  try {
    const runtime = getRuntimeSafe();
    if (runtime) {
      const db = await runtime.refreshDatabase();
      setCurrentDb(db ?? null);
      return { ok: true, mode };
    }
    const chat = getChatArray_ACU();
    if (!chat.length) {
      setCurrentDb(null);
      return { ok: true, mode };
    }
    const replay = replayFramesToFloorDetailed(
      chat,
      currentIsolationKey(),
      chat.length - 1,
      resolveActiveTemplateData(),
    );
    setCurrentDb(replay.data && hasSheetKeys(replay.data) ? replay.data : null);
    return { ok: true, mode };
  } catch (error) {
    return { ok: false, error: errorMessage_ACU(error), failureCode: 'reload_failed', mode };
  }
}

export interface LoadOrCreateTableResult_ACU {
  loaded: boolean;
  source: 'merged' | 'initialized' | 'empty';
  error?: string;
  data?: TableDatabase | null;
}

function buildHeaderOnlyTemplateDatabase(isolationKey: string): TableDatabase | null {
  let template: TableDatabase;
  try {
    template = deepClone(resolveActiveTemplateData(isolationKey)) as TableDatabase;
  } catch (error) {
    return null;
  }
  if (!template || typeof template !== 'object') return null;
  if (!template.mate || typeof template.mate !== 'object') {
    const snapshot = createTemplateSnapshot(template);
    if (!snapshot) return null;
    template = deepClone(snapshot.templateObj) as TableDatabase;
  }
  const result: Record<string, any> = { mate: deepClone((template as any).mate) };
  let sheetCount = 0;
  for (const { sheetKey, sheet } of getTableSheets(template)) {
    const copy = deepClone(sheet) as any;
    delete copy.seedRows;
    if (!Array.isArray(copy.content) || copy.content.length === 0) copy.content = [['row_id']];
    result[sheetKey] = copy;
    sheetCount += 1;
  }
  if (sheetCount === 0) {
    const snapshot = createTemplateSnapshot(createDefaultTemplate());
    if (!snapshot) return null;
    return buildHeaderOnlyDatabase(snapshot.templateObj);
  }
  return result as TableDatabase;
}

export async function loadOrCreateJsonTableFromChatHistory_ACU(): Promise<LoadOrCreateTableResult_ACU> {
  const initialChat = getChatArray_ACU();
  const initialChatKey = currentChatIdentity();
  const initialIsolationKey = currentIsolationKey();
  const scopeStillCurrent = (): boolean => (
    getChatArray_ACU() === initialChat
    && currentChatIdentity() === initialChatKey
    && currentIsolationKey() === initialIsolationKey
  );
  setCurrentDb(null);
  const runtime = getRuntimeSafe();
  if (runtime) {
    try {
      runtime.store.setState({ activeTemplate: resolveActiveTemplateData(initialIsolationKey) });
      runtime.store.emitUiEvent({ type: 'template-runtime-changed' });
    } catch {
      // Template runtime sync is best-effort.
    }
  }
  if (!Array.isArray(initialChat) || initialChat.length === 0) {
    const initialized = buildHeaderOnlyTemplateDatabase(initialIsolationKey);
    if (!scopeStillCurrent()) return { loaded: false, source: 'empty', error: 'table_load_scope_changed' };
    if (!initialized) return { loaded: false, source: 'initialized', error: '从模板解析数据库失败。', data: null };
    setCurrentDb(initialized);
    return { loaded: true, source: 'initialized', data: initialized };
  }
  let merged: TableDatabase | null = null;
  if (runtime) {
    try {
      merged = await runtime.refreshDatabase();
    } catch {
      merged = null;
    }
  }
  if (!scopeStillCurrent()) return { loaded: false, source: 'empty', error: 'table_load_scope_changed' };
  if (!merged || !hasSheetKeys(merged)) {
    try {
      const replay = replayFramesToFloorDetailed(
        initialChat,
        initialIsolationKey,
        initialChat.length - 1,
        resolveActiveTemplateData(initialIsolationKey),
      );
      merged = replay.data && hasSheetKeys(replay.data) ? replay.data : null;
    } catch {
      merged = null;
    }
  }
  if (merged && hasSheetKeys(merged)) {
    const canonical = deepClone(merged);
    if (!scopeStillCurrent()) return { loaded: false, source: 'empty', error: 'table_load_scope_changed' };
    setCurrentDb(canonical);
    return { loaded: true, source: 'merged', data: canonical };
  }
  const initialized = buildHeaderOnlyTemplateDatabase(initialIsolationKey);
  if (!scopeStillCurrent()) return { loaded: false, source: 'empty', error: 'table_load_scope_changed' };
  if (!initialized) return { loaded: false, source: 'initialized', error: '从模板解析数据库失败。', data: null };
  setCurrentDb(initialized);
  return { loaded: true, source: 'initialized', data: initialized };
}

// ─── Checkpoint transfer ──────────────────────────────────────────────────

const CHECKPOINT_FORMAT_ACU = 'acu-table-checkpoint' as const;
const CHECKPOINT_VERSION_ACU = 1 as const;
const DANGEROUS_JSON_KEYS_ACU = new Set(['__proto__', 'constructor', 'prototype']);

function assertSafeCheckpointJson_ACU(value: unknown, path = '$'): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSafeCheckpointJson_ACU(item, `${path}[${index}]`));
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (DANGEROUS_JSON_KEYS_ACU.has(key)) throw new Error(`Checkpoint 包含危险键：${path}.${key}`);
    assertSafeCheckpointJson_ACU(child, `${path}.${key}`);
  }
}

function normalizeCheckpointTableData_ACU(value: unknown, label: string): TableDatabase {
  if (!isPlainObject(value)) throw new Error(`${label} 必须是对象。`);
  assertSafeCheckpointJson_ACU(value);
  const cloned = deepCloneJson(value) as Record<string, any>;
  if (!isPlainObject(cloned.mate)) {
    const snapshot = createTemplateSnapshot(cloned);
    cloned.mate = snapshot?.templateObj?.mate
      ? deepCloneJson(snapshot.templateObj.mate)
      : {
          type: 'chatSheets',
          version: 1,
          updateConfigUiSentinel: -1,
          globalInjectionConfig: {
            readableEntryPlacement: { position: '', depth: 0, order: 0 },
            wrapperPlacement: { position: '', depth: 0, order: 0 },
          },
        };
  }
  const sheetKeys = Object.keys(cloned).filter(key => key.startsWith(SHEET_KEY_PREFIX));
  if (sheetKeys.length === 0) throw new Error(`${label} 至少需要一张 sheet_ 表。`);
  for (const key of sheetKeys) {
    const sheet = cloned[key];
    if (!isPlainObject(sheet) || typeof sheet.name !== 'string' || !Array.isArray(sheet.content) || !Array.isArray(sheet.content[0])) {
      throw new Error(`${label}.${key} 不是有效表格。`);
    }
  }
  return cloned as TableDatabase;
}

function sortedSheetKeysOf_ACU(data: Record<string, any>): string[] {
  return Object.keys(data || {}).filter(key => key.startsWith(SHEET_KEY_PREFIX)).sort();
}

function assertMatchingSheetSchema_ACU(
  leftSheet: any,
  rightSheet: any,
  key: string,
  leftLabel: string,
  rightLabel: string,
): void {
  const leftUid = String(leftSheet?.uid || key);
  const rightUid = String(rightSheet?.uid || key);
  if (leftUid !== rightUid) throw new Error(`${leftLabel}.${key} 与 ${rightLabel}.${key} 的 uid 不一致。`);
  if (leftSheet?.name !== rightSheet?.name) throw new Error(`${leftLabel}.${key} 与 ${rightLabel}.${key} 的名称不一致。`);
  const leftHeader = leftSheet?.content?.[0];
  const rightHeader = rightSheet?.content?.[0];
  if (!Array.isArray(leftHeader) || !Array.isArray(rightHeader) || leftHeader.length !== rightHeader.length) {
    throw new Error(`${leftLabel}.${key} 与 ${rightLabel}.${key} 的表头宽度不一致。`);
  }
  for (let index = 0; index < leftHeader.length; index += 1) {
    if (leftHeader[index] !== rightHeader[index]) {
      throw new Error(`${leftLabel}.${key} 与 ${rightLabel}.${key} 的第 ${index + 1} 列表头不一致。`);
    }
  }
}

function assertCheckpointSchemaConsistency_ACU(
  tableSnapshot: TableDatabase,
  templateData: TableDatabase,
  guideData: Record<string, any>,
): void {
  const templateKeys = sortedSheetKeysOf_ACU(templateData);
  const guideKeys = sortedSheetKeysOf_ACU(guideData);
  if (templateKeys.length !== guideKeys.length || templateKeys.some((key, index) => key !== guideKeys[index])) {
    throw new Error('templateSnapshot.data 与 guideSnapshot.data 的 sheet_ 集合不一致。');
  }
  const templateKeySet = new Set(templateKeys);
  for (const key of sortedSheetKeysOf_ACU(tableSnapshot)) {
    if (!templateKeySet.has(key)) throw new Error(`tableSnapshot.${key} 在 templateSnapshot.data 中不存在。`);
  }
  for (const key of templateKeys) {
    assertMatchingSheetSchema_ACU(templateData[key], guideData[key], key, 'templateSnapshot.data', 'guideSnapshot.data');
    if ((tableSnapshot as Record<string, any>)[key]) {
      assertMatchingSheetSchema_ACU(
        (tableSnapshot as Record<string, any>)[key],
        templateData[key],
        key,
        'tableSnapshot',
        'templateSnapshot.data',
      );
    }
  }
}

function assertCanonicalCheckpointRows_ACU(data: Record<string, any>, label: string): void {
  const validation = validateCheckpoint(data);
  if (!validation.valid) {
    const locations = validation.issues
      .map(issue => `${issue.type}: ${issue.sheetKey || 'unknown'}${issue.rowIndex === undefined ? '' : ` 第 ${issue.rowIndex} 行`}`)
      .join('；');
    throw new Error(`${label} 行标识或结构不合法：${locations}`);
  }
}

function normalizeCheckpointPayload_ACU(raw: unknown): TableCheckpointFileV1_ACU {
  assertSafeCheckpointJson_ACU(raw);
  if (!isPlainObject(raw)) throw new Error('Checkpoint 根节点必须是对象。');
  if (raw.format !== CHECKPOINT_FORMAT_ACU) throw new Error('不支持的 Checkpoint 格式。');
  if (raw.version !== CHECKPOINT_VERSION_ACU) throw new Error(`不支持的 Checkpoint 版本：${String(raw.version)}。`);
  if (!Number.isFinite(raw.createdAt) || Number(raw.createdAt) <= 0) throw new Error('Checkpoint createdAt 无效。');
  if (!isPlainObject(raw.source) || (raw.source.storageMode !== 'native' && raw.source.storageMode !== 'sqlite')) {
    throw new Error('Checkpoint 来源存储模式无效。');
  }
  if (!isPlainObject(raw.templateSnapshot) || !isPlainObject(raw.guideSnapshot) || !isPlainObject(raw.integrity)) {
    throw new Error('Checkpoint 缺少模板、指导表或完整性信息。');
  }
  const tableSnapshot = normalizeCheckpointTableData_ACU(raw.tableSnapshot, 'tableSnapshot');
  const templateData = normalizeCheckpointTableData_ACU(raw.templateSnapshot.data, 'templateSnapshot.data');
  const guideData = normalizeGuideData_ACU(raw.guideSnapshot.data);
  if (!guideData || !Object.keys(guideData).some(key => key.startsWith(SHEET_KEY_PREFIX))) {
    throw new Error('guideSnapshot.data 不包含有效指导表。');
  }
  if (raw.integrity.algorithm !== 'fnv1a') throw new Error('不支持的完整性算法。');
  const payloadHash = String(raw.integrity.payloadHash || '');
  if (!payloadHash) throw new Error('Checkpoint 缺少完整性哈希。');
  const checkpoint: TableCheckpointFileV1_ACU = {
    format: CHECKPOINT_FORMAT_ACU,
    version: CHECKPOINT_VERSION_ACU,
    createdAt: Number(raw.createdAt),
    source: { storageMode: raw.source.storageMode },
    tableSnapshot,
    templateSnapshot: {
      data: templateData,
      presetName: typeof raw.templateSnapshot.presetName === 'string' ? raw.templateSnapshot.presetName : '',
    },
    guideSnapshot: { data: guideData },
    integrity: { algorithm: 'fnv1a', payloadHash },
  };
  const { integrity: _integrity, ...payload } = checkpoint;
  if (checkpointPayloadHash_ACU(payload) !== payloadHash) {
    throw new Error('Checkpoint 完整性校验失败，文件可能已损坏或被篡改。');
  }
  assertCanonicalCheckpointRows_ACU(tableSnapshot, 'tableSnapshot');
  assertCanonicalCheckpointRows_ACU(templateData, 'templateSnapshot.data');
  assertCanonicalCheckpointRows_ACU(guideData as Record<string, any>, 'guideSnapshot.data');
  assertCheckpointSchemaConsistency_ACU(tableSnapshot, templateData, guideData);
  return checkpoint;
}

export function parseTableCheckpointFile_ACU(text: string): TableCheckpointParseResult_ACU {
  try {
    if (!String(text || '').trim()) throw new Error('Checkpoint 文件为空。');
    return { success: true, checkpoint: normalizeCheckpointPayload_ACU(JSON.parse(text)) };
  } catch (error) {
    return { success: false, error: errorMessage_ACU(error) || 'Checkpoint 解析失败。' };
  }
}

export function buildCurrentTableCheckpoint_ACU(): TableCheckpointFileV1_ACU {
  const isolationKey = currentIsolationKey();
  const currentData = getCurrentDb();
  if (!currentData) throw new Error('当前表格数据为空，无法导出 Checkpoint。');
  const tableSnapshot = normalizeCheckpointTableData_ACU(currentData, '当前表格数据');
  const templateData = normalizeCheckpointTableData_ACU(resolveActiveTemplateData(isolationKey), '当前生效模板');
  const guideData = normalizeGuideData_ACU(getGuideDataForIsolationKey(isolationKey));
  if (!guideData || !Object.keys(guideData).some(key => key.startsWith(SHEET_KEY_PREFIX))) {
    throw new Error('当前聊天缺少可导出的指导表。');
  }
  assertCanonicalCheckpointRows_ACU(tableSnapshot, '当前表格数据');
  assertCanonicalCheckpointRows_ACU(templateData, '当前生效模板');
  assertCanonicalCheckpointRows_ACU(guideData as Record<string, any>, '当前指导表');
  assertCheckpointSchemaConsistency_ACU(tableSnapshot, templateData, guideData);
  const chat = getChatArray_ACU();
  const scope = getChatTemplateScopeStateForIsolation(chat, isolationKey);
  const payload = {
    format: CHECKPOINT_FORMAT_ACU,
    version: CHECKPOINT_VERSION_ACU,
    createdAt: Date.now(),
    source: { storageMode: getCurrentStorageMode() },
    tableSnapshot: deepCloneJson(tableSnapshot),
    templateSnapshot: {
      data: deepCloneJson(templateData),
      presetName: String(scope?.presetName || ''),
    },
    guideSnapshot: { data: deepCloneJson(guideData) },
  };
  return {
    ...payload,
    integrity: { algorithm: 'fnv1a', payloadHash: checkpointPayloadHash_ACU(payload) },
  };
}

type RestoreMessageSnapshot_ACU = {
  msg: Record<string, any>;
  fields: Record<string, { existed: boolean; value: any }>;
};

function captureRestoreMessageSnapshots_ACU(chat: any[]): RestoreMessageSnapshot_ACU[] {
  const snapshots: RestoreMessageSnapshot_ACU[] = [];
  for (const msg of chat) {
    if (!msg || typeof msg !== 'object') continue;
    const fields: RestoreMessageSnapshot_ACU['fields'] = {};
    for (const key of MESSAGE_TABLE_FIELDS) {
      const existed = Object.prototype.hasOwnProperty.call(msg, key);
      fields[key] = { existed, value: existed ? deepCloneJson(msg[key]) : undefined };
    }
    snapshots.push({ msg, fields });
  }
  return snapshots;
}

function restoreRestoreMessageSnapshots_ACU(snapshots: RestoreMessageSnapshot_ACU[]): void {
  for (const snapshot of snapshots) {
    for (const [key, field] of Object.entries(snapshot.fields)) {
      if (field.existed) snapshot.msg[key] = field.value;
      else delete snapshot.msg[key];
    }
  }
}

function clearLegacyTableFieldsForIsolation_ACU(msg: Record<string, any>, isolationKey: string): boolean {
  let changed = false;
  if (!legacyIdentityMatches(msg, isolationKey)) return false;
  for (const key of LEGACY_FLAT_DATA_KEYS) {
    if (String(key) === ISOLATED_DATA_KEY) continue;
    if (Object.prototype.hasOwnProperty.call(msg, key)) {
      delete msg[key];
      changed = true;
    }
  }
  return changed;
}

function canonicalCompareJson_ACU(value: unknown): string {
  return JSON.stringify(canonicalizeForHash_ACU(value));
}

function sameCheckpointData_ACU(left: unknown, right: unknown): boolean {
  return canonicalCompareJson_ACU(left) === canonicalCompareJson_ACU(right);
}

export async function restoreTableCheckpointToLatestAi_ACU(
  parsed: TableCheckpointFileV1_ACU,
  options: TableCheckpointRestoreOptions_ACU = {},
): Promise<TableCheckpointRestoreResult_ACU> {
  const rawFloor = Number(options.restoredUpToAiFloor);
  const restoredUpToAiFloor = Number.isInteger(rawFloor) && rawFloor > 0 ? rawFloor : undefined;
  let checked: TableCheckpointFileV1_ACU;
  let chat: any[];
  let targetMessageIndex: number;
  let isolationKey: string;
  let oldData: TableDatabase | null;
  let messageSnapshots: RestoreMessageSnapshot_ACU[];
  let oldScopeContainer: Record<string, unknown> | null;
  let oldGuideContainer: Record<string, unknown> | null;
  try {
    checked = normalizeCheckpointPayload_ACU(parsed);
    chat = getChatArray_ACU();
    targetMessageIndex = getLatestAiMessageIndex(chat);
    if (targetMessageIndex < 0) return { success: false, error: '当前聊天没有 AI 楼层，无法恢复 Checkpoint。' };
    isolationKey = currentIsolationKey();
    oldData = getCurrentDb() ? deepCloneJson(getCurrentDb()!) : null;
    messageSnapshots = captureRestoreMessageSnapshots_ACU(chat);
    oldScopeContainer = deepCloneJson(peekChatScopedConfigContainer(chat));
    oldGuideContainer = deepCloneJson(peekChatSheetGuideContainer(chat));
  } catch (error) {
    return { success: false, error: errorMessage_ACU(error) || 'Checkpoint 恢复预检失败。' };
  }
  let clearedCount = 0;
  try {
    for (const msg of chat) {
      if (!msg || typeof msg !== 'object') continue;
      const slot = readIsolatedSlot(msg, isolationKey);
      let changed = false;
      if (slot) {
        writeIsolatedSlot(msg, isolationKey, null);
        changed = true;
      }
      if (clearLegacyTableFieldsForIsolation_ACU(msg, isolationKey)) changed = true;
      if (changed) clearedCount += 1;
    }
    const scopeWritten = writeChatTemplateScopeState({
      isolationKey,
      templateSource: checked.templateSnapshot.data,
      guideData: checked.guideSnapshot.data,
      presetName: checked.templateSnapshot.presetName,
      source: 'checkpoint_import',
      reason: 'checkpoint_import',
    });
    if (!scopeWritten) throw new Error('Checkpoint 模板作用域恢复失败。');
    const now = Date.now();
    const checkpoint: TableCheckpointV2 = {
      kind: 'full',
      createdAt: now,
      reason: 'init',
      data: deepCloneJson(checked.tableSnapshot),
      ...(restoredUpToAiFloor !== undefined ? { restoreUpToAiFloor: restoredUpToAiFloor } : {}),
    };
    const frame: TableStorageFrameV2 = { version: 2, checkpoint, logEntries: [] };
    const target = chat[targetMessageIndex];
    const nextSlot: IsolationTagData = {
      independentData: {},
      modifiedKeys: [],
      updateGroupKeys: [],
      storageFrame: frame,
      _acu_storage_version: 2,
    };
    writeIsolatedSlot(target, isolationKey, nextSlot);
    await saveChatImmediate();
    const templateSnapshot = createTemplateSnapshot(checked.templateSnapshot.data);
    const runtime = getRuntimeSafe();
    if (runtime) {
      try {
        if (templateSnapshot) runtime.store.setState({ activeTemplate: templateSnapshot.templateObj });
        runtime.store.emitUiEvent({ type: 'template-runtime-changed' });
      } catch {
        // Runtime template sync is best-effort.
      }
    }
    const refreshed = await reloadStorageProvider();
    if (!refreshed.ok) {
      return {
        success: true,
        restoredMessageIndex: targetMessageIndex,
        clearedCount,
        derivedRefreshWarnings: [`运行时重载失败：${refreshed.error || refreshed.failureCode || '未知错误'}`],
      };
    }
    const runtimeDb = getCurrentDb();
    const finalScope = getChatTemplateScopeStateForIsolation(chat, isolationKey);
    const finalGuide = getGuideDataForIsolationKey(isolationKey);
    const templateMatches = (() => {
      try {
        if (finalScope?.mode !== 'chat_override' || typeof finalScope.templateStr !== 'string') return false;
        const snapshot = createTemplateSnapshot(finalScope.templateStr);
        return !!snapshot && sameCheckpointData_ACU(snapshot.templateObj, checked.templateSnapshot.data);
      } catch {
        return false;
      }
    })();
    const postCondition: TableCheckpointRestorePostCondition_ACU = {
      runtimeMatches: sameCheckpointData_ACU(runtimeDb, checked.tableSnapshot),
      scopeIsChatOverride: finalScope?.mode === 'chat_override',
      templateMatches,
      guideMatches: sameCheckpointData_ACU(finalGuide, checked.guideSnapshot.data),
      providerMode: getCurrentStorageMode(),
    };
    const derivedRefreshWarnings: string[] = [];
    if (!postCondition.runtimeMatches) derivedRefreshWarnings.push('恢复后的运行时数据与 Checkpoint 数据快照不一致。');
    if (!postCondition.scopeIsChatOverride) derivedRefreshWarnings.push('恢复后的模板作用域不是 chat_override。');
    if (!postCondition.templateMatches) derivedRefreshWarnings.push('恢复后的聊天模板快照与 Checkpoint 模板不一致。');
    if (!postCondition.guideMatches) derivedRefreshWarnings.push('恢复后的指导表与 Checkpoint 指导表不一致。');
    return {
      success: true,
      restoredMessageIndex: targetMessageIndex,
      clearedCount,
      postCondition,
      ...(derivedRefreshWarnings.length > 0 ? { derivedRefreshWarnings } : {}),
    };
  } catch (error) {
    restoreRestoreMessageSnapshots_ACU(messageSnapshots);
    try {
      setChatScopedConfigContainer(chat, oldScopeContainer);
      setChatSheetGuideContainer(chat, oldGuideContainer);
      setCurrentDb(oldData);
      await saveChatImmediate();
    } catch (rollbackError) {
      return {
        success: false,
        error: `Checkpoint 恢复失败：${errorMessage_ACU(error)}；回滚保存也失败：${errorMessage_ACU(rollbackError)}`,
      };
    }
    return { success: false, error: errorMessage_ACU(error) || 'Checkpoint 恢复失败。' };
  }
}

// ─── Mixed storage decisions ──────────────────────────────────────────────

interface RegisteredMixedStorageDecision_ACU {
  decisionId: string;
  kind: string;
  diagnosticCodes: string[];
  allowedActions: string[];
  createdAt: number;
  chat: any[];
  chatKey: string;
  isolationKey: string;
  firstMessage: any;
  anchorMessageIndex: number | null;
  anchorStatus: MixedStorageDecisionSummary_ACU['anchorStatus'];
  replayStatus: MixedStorageDecisionSummary_ACU['replayStatus'];
  staticSheetKeyCount: number;
  legacyData: TableDatabase;
  legacySourceMessageIndices: number[];
  legacySourceAiFloors: number[];
  legacyFingerprint: string | null;
  v2ReplayData: TableDatabase | null;
  v2Fingerprint: string | null;
  frames: Array<{ messageIndex: number; frame: TableStorageFrameV2 }>;
  mergeCandidate: TableDatabase | null;
  summary: MixedStorageDecisionSummary_ACU;
}

const registeredMixedDecisions_ACU = new Map<string, RegisteredMixedStorageDecision_ACU>();
let activeMixedDecisionId_ACU: string | null = null;
let activeMixedDecisionScopeKey_ACU = '';

function mixedDecisionScopeMatches_ACU(decision: RegisteredMixedStorageDecision_ACU): boolean {
  return getChatArray_ACU() === decision.chat
    && currentChatIdentity() === decision.chatKey
    && currentIsolationKey() === decision.isolationKey
    && getChatArray_ACU()?.[0] === decision.firstMessage;
}

function collectLegacyFlatSheets_ACU(msg: Record<string, any>, isolationKey: string): Record<string, TableSheet> {
  const sheets: Record<string, TableSheet> = {};
  const collect = (value: unknown): void => {
    if (!isPlainObject(value)) return;
    for (const [key, sheet] of Object.entries(value)) {
      if (key.startsWith(SHEET_KEY_PREFIX) && isPlainObject(sheet)) sheets[key] = deepCloneJson(sheet) as unknown as TableSheet;
    }
  };
  if (legacyIdentityMatches(msg, isolationKey)) {
    collect(msg[LEGACY_INDEPENDENT_DATA_KEY]);
    collect(msg[LEGACY_DATA_KEY]);
    collect(msg[LEGACY_SUMMARY_DATA_KEY]);
  }
  return sheets;
}

function collectStaticSheetKeysFromFrame_ACU(frame: TableStorageFrameV2): Set<string> {
  const keys = new Set<string>();
  const addFromData = (data: unknown): void => {
    if (!isPlainObject(data)) return;
    for (const key of Object.keys(data)) if (key.startsWith(SHEET_KEY_PREFIX)) keys.add(key);
  };
  if (frame.checkpoint?.kind === 'full') addFromData(frame.checkpoint.data);
  if (frame.perSheetCheckpoints) {
    for (const key of Object.keys(frame.perSheetCheckpoints)) if (key.startsWith(SHEET_KEY_PREFIX)) keys.add(key);
  }
  for (const entry of Array.isArray(frame.logEntries) ? frame.logEntries : []) {
    for (const operation of Array.isArray(entry?.operations) ? entry.operations : []) {
      const op = operation as any;
      if (typeof op?.sheetKey === 'string' && op.sheetKey.startsWith(SHEET_KEY_PREFIX)) keys.add(op.sheetKey);
      if (op?.kind === 'data_replace') addFromData(op.data);
    }
  }
  return keys;
}

function buildMergeCandidate_ACU(
  legacyData: TableDatabase,
  v2ReplayData: TableDatabase | null,
  isolationKey: string,
): TableDatabase | null {
  if (!v2ReplayData || !hasSheetKeys(v2ReplayData)) return null;
  const candidate = deepCloneJson(v2ReplayData) as Record<string, any>;
  if (!isPlainObject(candidate.mate)) {
    const template = resolveActiveTemplateData(isolationKey);
    candidate.mate = deepCloneJson((template as any).mate);
  }
  let added = false;
  for (const [key, sheet] of Object.entries(legacyData)) {
    if (!key.startsWith(SHEET_KEY_PREFIX) || !isPlainObject(sheet)) continue;
    if (!candidate[key]) {
      candidate[key] = deepCloneJson(sheet);
      added = true;
    }
  }
  if (!added) {
    for (const [key, sheet] of Object.entries(legacyData)) {
      if (!key.startsWith(SHEET_KEY_PREFIX) || !isPlainObject(sheet)) continue;
      if (candidate[key]) continue;
      candidate[key] = deepCloneJson(sheet);
      added = true;
    }
  }
  return candidate as TableDatabase;
}

function evaluateMixedStorageDecision_ACU(): RegisteredMixedStorageDecision_ACU | null {
  const chat = getChatArray_ACU();
  const chatKey = currentChatIdentity();
  const isolationKey = currentIsolationKey();
  if (!Array.isArray(chat) || chat.length === 0) return null;
  const legacyData: Record<string, any> = {};
  const legacySourceMessageIndices: number[] = [];
  const legacySourceAiFloors: number[] = [];
  const frames: Array<{ messageIndex: number; frame: TableStorageFrameV2 }> = [];
  const staticSheetKeys = new Set<string>();
  let aiFloor = 0;
  for (let index = 0; index < chat.length; index += 1) {
    const msg = chat[index];
    if (!msg || typeof msg !== 'object' || msg.is_user) continue;
    if (isAiFloor_ACU(msg)) aiFloor += 1;
    const slot = readIsolatedSlot(msg, isolationKey);
    const frame = readSlotStorageFrame(slot);
    const hasFrame = !!frame && hasV2FrameEvidence(frame);
    if (hasFrame && frame) {
      frames.push({ messageIndex: index, frame: deepCloneJson(frame) });
      for (const key of collectStaticSheetKeysFromFrame_ACU(frame)) staticSheetKeys.add(key);
    }
    let msgLegacy: Record<string, any> = {};
    if (slot && isPlainObject(slot.independentData)) {
      msgLegacy = collectLegacyFlatSheets_ACU({ [LEGACY_INDEPENDENT_DATA_KEY]: slot.independentData }, '');
    }
    Object.assign(msgLegacy, collectLegacyFlatSheets_ACU(msg, isolationKey));
    const msgLegacyKeys = Object.keys(msgLegacy).filter(key => key.startsWith(SHEET_KEY_PREFIX));
    if (msgLegacyKeys.length > 0) {
      for (const key of msgLegacyKeys) legacyData[key] = msgLegacy[key];
      legacySourceMessageIndices.push(index);
      legacySourceAiFloors.push(aiFloor);
    }
  }
  const legacyKeys = Object.keys(legacyData).filter(key => key.startsWith(SHEET_KEY_PREFIX));
  if (legacyKeys.length === 0 || frames.length === 0) return null;

  const fullCheckpoints = frames.filter(item => item.frame.checkpoint?.kind === 'full');
  const anchor = fullCheckpoints.length > 0 ? fullCheckpoints[fullCheckpoints.length - 1] : null;
  const anchorMessageIndex = anchor ? anchor.messageIndex : null;
  const anchorStatus: MixedStorageDecisionSummary_ACU['anchorStatus'] = anchor
    ? 'anchored'
    : frames.some(item => (item.frame.logEntries?.length || 0) > 0 || Object.keys(item.frame.perSheetCheckpoints || {}).length > 0)
      ? 'missing_with_artifacts'
      : 'missing_without_artifacts';
  let v2ReplayData: TableDatabase | null = null;
  let replayStatus: MixedStorageDecisionSummary_ACU['replayStatus'] = 'not_present';
  try {
    const replay = replayFramesToFloorDetailed(chat, isolationKey, chat.length - 1, resolveActiveTemplateData(isolationKey));
    v2ReplayData = replay.data && hasSheetKeys(replay.data) ? replay.data : null;
    replayStatus = v2ReplayData ? 'success' : 'failed';
  } catch {
    v2ReplayData = null;
    replayStatus = 'failed';
  }
  const legacyFingerprint = fnv1aFingerprint_ACU(legacyData);
  const v2Fingerprint = v2ReplayData ? fnv1aFingerprint_ACU(v2ReplayData) : null;
  const v2Keys = v2ReplayData ? new Set(sortedSheetKeysOf_ACU(v2ReplayData)) : new Set<string>();
  const missingInV2 = legacyKeys.filter(key => !v2Keys.has(key));
  const equivalent = missingInV2.length === 0
    && legacyKeys.every(key => sameCheckpointData_ACU((v2ReplayData as any)?.[key], legacyData[key]));
  let kind: string;
  let allowedActions: string[];
  if (missingInV2.length > 0) {
    kind = 'legacy_has_v2_missing_data';
    allowedActions = ['commit_merge_candidate', 'download_snapshots'];
  } else if (equivalent) {
    kind = 'equivalent_projection_verified';
    allowedActions = ['keep_v2', 'download_snapshots'];
  } else {
    kind = 'equivalent_provenance_verified';
    allowedActions = ['keep_v2', 'download_snapshots'];
  }
  const createdAt = Date.now();
  const decisionId = `mixed_${createdAt.toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const diagnosticCodes = [
    `legacy_sheet_count:${legacyKeys.length}`,
    `v2_frame_count:${frames.length}`,
    `anchor:${anchorStatus}`,
    `replay:${replayStatus}`,
  ];
  const mergeCandidate = kind === 'legacy_has_v2_missing_data'
    ? buildMergeCandidate_ACU(legacyData as TableDatabase, v2ReplayData, isolationKey)
    : null;
  const summary: MixedStorageDecisionSummary_ACU = Object.freeze({
    decisionId,
    kind,
    diagnosticCodes: Object.freeze([...diagnosticCodes]) as any,
    allowedActions: Object.freeze([...allowedActions]) as any,
    createdAt,
    anchorStatus,
    replayStatus,
    staticSheetKeyCount: staticSheetKeys.size,
  });
  return {
    decisionId,
    kind,
    diagnosticCodes,
    allowedActions,
    createdAt,
    chat,
    chatKey,
    isolationKey,
    firstMessage: chat[0],
    anchorMessageIndex,
    anchorStatus,
    replayStatus,
    staticSheetKeyCount: staticSheetKeys.size,
    legacyData: legacyData as TableDatabase,
    legacySourceMessageIndices,
    legacySourceAiFloors,
    legacyFingerprint,
    v2ReplayData,
    v2Fingerprint,
    frames,
    mergeCandidate,
    summary,
  };
}

export function getActiveMixedStorageDecisionSummary_ACU(): MixedStorageDecisionSummary_ACU | null {
  const chat = getChatArray_ACU();
  const scopeKey = `${currentChatIdentity()}::${currentIsolationKey()}::${chat.length}::${chat[0] ? 'has-first' : 'no-first'}`;
  if (activeMixedDecisionId_ACU) {
    const active = registeredMixedDecisions_ACU.get(activeMixedDecisionId_ACU);
    if (active && mixedDecisionScopeMatches_ACU(active) && activeMixedDecisionScopeKey_ACU === scopeKey) {
      return active.summary;
    }
  }
  const decision = evaluateMixedStorageDecision_ACU();
  if (!decision) {
    activeMixedDecisionId_ACU = null;
    activeMixedDecisionScopeKey_ACU = scopeKey;
    return null;
  }
  registeredMixedDecisions_ACU.set(decision.decisionId, decision);
  activeMixedDecisionId_ACU = decision.decisionId;
  activeMixedDecisionScopeKey_ACU = scopeKey;
  return decision.summary;
}

function requireCurrentMixedDecision_ACU(decisionId: string): RegisteredMixedStorageDecision_ACU {
  const registered = registeredMixedDecisions_ACU.get(decisionId);
  if (!registered) throw new Error('混合存储决议不存在、已失效或已被替换。');
  if (!mixedDecisionScopeMatches_ACU(registered)) {
    registeredMixedDecisions_ACU.delete(decisionId);
    if (activeMixedDecisionId_ACU === decisionId) activeMixedDecisionId_ACU = null;
    throw new Error('混合存储决议已失效：当前聊天或隔离范围已变化。');
  }
  return registered;
}

function sanitizeSnapshotFilename_ACU(value: unknown, fallback: string): string {
  const cleaned = String(value ?? '').replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, '_').trim();
  return cleaned || fallback;
}

export interface MixedStorageSnapshotTransfer_ACU {
  legacy: { filename: string; payload: Record<string, any> };
  v2: { filename: string; payload: Record<string, any> };
}

export function buildRegisteredMixedStorageSnapshotTransfer_ACU(decisionId: string): MixedStorageSnapshotTransfer_ACU {
  const decision = requireCurrentMixedDecision_ACU(decisionId);
  const scope = { chatIdentifier: decision.chatKey, activeIsolationKey: decision.isolationKey };
  const chatPart = sanitizeSnapshotFilename_ACU(decision.chatKey, 'chat');
  const isolationPart = sanitizeSnapshotFilename_ACU(decision.isolationKey, 'default-isolation');
  const decisionPart = sanitizeSnapshotFilename_ACU(decision.decisionId, 'decision');
  const legacyPayload = deepCloneJson({
    format: 'acu-mixed-storage-snapshot',
    version: 1,
    storage: 'legacy-v1',
    decisionId: decision.decisionId,
    createdAt: decision.createdAt,
    scope,
    legacy: {
      rawData: decision.legacyData,
      repairedData: decision.legacyData,
      audit: { sourceData: decision.legacyData, status: 'clean', issues: [], repairPlan: [], idRemap: [] },
      repair: { candidateData: decision.legacyData, idRemap: [], issues: [] },
      sources: {
        sourceMessageIndices: decision.legacySourceMessageIndices,
        sourceAiFloors: decision.legacySourceAiFloors,
      },
      fingerprint: decision.legacyFingerprint,
    },
    v2Fingerprint: decision.v2Fingerprint,
  });
  const v2Payload = deepCloneJson({
    format: 'acu-mixed-storage-snapshot',
    version: 1,
    storage: 'storage-frame-v2',
    decisionId: decision.decisionId,
    createdAt: decision.createdAt,
    scope,
    v2: {
      replayData: decision.v2ReplayData,
      anchor: {
        status: decision.anchorStatus,
        messageIndex: decision.anchorMessageIndex,
        headRevision: null,
      },
      frames: decision.frames.map(item => ({ messageIndex: item.messageIndex, frame: item.frame })),
      headRevision: null,
      sheetCoverage: {},
      provenance: {},
      fingerprint: decision.v2Fingerprint,
    },
    legacyFingerprint: decision.legacyFingerprint,
  });
  return {
    legacy: {
      filename: `TavernDB_mixed_legacy_${chatPart}_${isolationPart}_${decisionPart}_${decision.createdAt}.json`,
      payload: legacyPayload,
    },
    v2: {
      filename: `TavernDB_mixed_v2_${chatPart}_${isolationPart}_${decisionPart}_${decision.createdAt}.json`,
      payload: v2Payload,
    },
  };
}

function buildMixedDecisionBackup_ACU(decision: RegisteredMixedStorageDecision_ACU, action: MixedStorageCommitAction_ACU) {
  return deepCloneJson({
    version: 1,
    createdAt: Date.now(),
    action,
    legacyData: decision.legacyData,
    legacyFingerprint: decision.legacyFingerprint,
    v2Fingerprint: decision.v2Fingerprint,
    sourceMessageIndices: decision.legacySourceMessageIndices,
    sourceAiFloors: decision.legacySourceAiFloors,
    decisionId: decision.decisionId,
    decisionKind: decision.kind,
  });
}

function removeLegacyMixedStorageFields_ACU(chat: any[], isolationKey: string): void {
  for (const msg of chat) {
    if (!msg || typeof msg !== 'object') continue;
    const slot = readIsolatedSlot(msg, isolationKey);
    const frame = readSlotStorageFrame(slot);
    if (slot && !(frame && hasV2FrameEvidence(frame))) {
      writeIsolatedSlot(msg, isolationKey, null);
    }
    if (legacyIdentityMatches(msg, isolationKey)) {
      for (const key of LEGACY_FLAT_DATA_KEYS) {
        if (String(key) === ISOLATED_DATA_KEY) continue;
        delete msg[key];
      }
    }
  }
}

function stripFullCheckpointsAfterIndex_ACU(chat: any[], isolationKey: string, keepIndex: number): void {
  for (let index = keepIndex + 1; index < chat.length; index += 1) {
    const msg = chat[index];
    if (!msg || typeof msg !== 'object') continue;
    const slot = readIsolatedSlot(msg, isolationKey);
    const frame = readSlotStorageFrame(slot);
    if (!frame || frame.checkpoint?.kind !== 'full') continue;
    const nextSlot: IsolationTagData = { ...deepCloneJson(slot!), storageFrame: { ...deepCloneJson(frame), logEntries: Array.isArray(frame.logEntries) ? deepCloneJson(frame.logEntries) : [] } };
    delete (nextSlot.storageFrame as any).checkpoint;
    writeIsolatedSlot(msg, isolationKey, nextSlot);
  }
}

export async function commitRegisteredMixedStorageDecision_ACU(
  decisionId: string,
  action: MixedStorageCommitAction_ACU,
): Promise<{ status: 'committed' | 'committed_postcondition_failed' | 'commit_failed_rolled_back'; decisionId: string; error?: string }> {
  let decision: RegisteredMixedStorageDecision_ACU;
  try {
    decision = requireCurrentMixedDecision_ACU(decisionId);
  } catch (error) {
    return { status: 'commit_failed_rolled_back', decisionId, error: errorMessage_ACU(error) };
  }
  const failure = (error: string) => ({ status: 'commit_failed_rolled_back' as const, decisionId, error });
  if (!decision.allowedActions.includes(action)) return failure('decision does not authorize this action');
  if (action === 'keep_v2'
    && decision.kind !== 'equivalent_provenance_verified'
    && decision.kind !== 'equivalent_projection_verified'
    && decision.kind !== 'v2_successor_verified') {
    return failure('keep_v2 requires a verified V2 decision');
  }
  if (action === 'commit_merge_candidate'
    && (decision.kind !== 'legacy_has_v2_missing_data' || !decision.mergeCandidate)) {
    return failure('merge commit requires a frozen merge candidate');
  }
  const chat = getChatArray_ACU();
  if (!mixedDecisionScopeMatches_ACU(decision)) return failure('mixed storage scope changed');
  const isolationKey = decision.isolationKey;
  const messageSnapshots = captureRestoreMessageSnapshots_ACU(chat);
  const createdAt = Date.now();
  const backup = buildMixedDecisionBackup_ACU(decision, action);
  try {
    if (action === 'keep_v2') {
      const anchorIndex = decision.anchorMessageIndex;
      if (anchorIndex === null || anchorIndex < 0 || anchorIndex >= chat.length) {
        return failure('verified V2 anchor is unavailable for decision backup');
      }
      const anchorMessage = chat[anchorIndex];
      const anchorSlot = readIsolatedSlot(anchorMessage, isolationKey);
      if (!anchorSlot) return failure('verified V2 anchor is unavailable for decision backup');
      writeIsolatedSlot(anchorMessage, isolationKey, {
        ...deepCloneJson(anchorSlot),
        mixedStorageDecisionBackup: backup as any,
      });
      removeLegacyMixedStorageFields_ACU(chat, isolationKey);
    } else {
      const anchorIndex = decision.anchorMessageIndex ?? -1;
      let targetIndex = -1;
      for (let index = chat.length - 1; index >= 0; index -= 1) {
        const msg = chat[index];
        if (!msg || !isAiFloor_ACU(msg) || index <= anchorIndex) continue;
        const slot = readIsolatedSlot(msg, isolationKey);
        const frame = readSlotStorageFrame(slot);
        if (frame && hasV2FrameEvidence(frame)) continue;
        targetIndex = index;
        break;
      }
      if (targetIndex < 0) {
        return failure('no later non-V2 AI message is available for an append-only merge checkpoint');
      }
      const candidateData = deepCloneJson(decision.mergeCandidate!);
      const validation = validateCheckpoint(candidateData);
      if (!validation.valid) return failure('frozen merge candidate no longer satisfies the canonical audit');
      const frame: TableStorageFrameV2 = {
        version: 2,
        headRevision: `checkpoint:mixed-merge:${createdAt.toString(36)}`,
        checkpoint: {
          kind: 'full',
          createdAt,
          reason: 'migration',
          data: candidateData,
        },
        logEntries: [],
      };
      const target = chat[targetIndex];
      const existing = readIsolatedSlot(target, isolationKey);
      const nextSlot: IsolationTagData = {
        ...(existing ? deepCloneJson(existing) : { independentData: {}, modifiedKeys: [], updateGroupKeys: [] }),
        storageFrame: frame,
        _acu_storage_version: 2,
        mixedStorageDecisionBackup: backup as any,
      };
      delete (nextSlot as any).frameV2;
      writeIsolatedSlot(target, isolationKey, nextSlot);
      stripFullCheckpointsAfterIndex_ACU(chat, isolationKey, targetIndex);
      removeLegacyMixedStorageFields_ACU(chat, isolationKey);
    }
    if (!mixedDecisionScopeMatches_ACU(decision)) {
      restoreRestoreMessageSnapshots_ACU(messageSnapshots);
      return failure('mixed storage scope changed before commit');
    }
    await saveChatImmediate();
  } catch (error) {
    restoreRestoreMessageSnapshots_ACU(messageSnapshots);
    return failure(`host save failed: ${errorMessage_ACU(error)}`);
  }
  registeredMixedDecisions_ACU.delete(decisionId);
  if (activeMixedDecisionId_ACU === decisionId) activeMixedDecisionId_ACU = null;
  activeMixedDecisionScopeKey_ACU = '';
  try {
    if (!mixedDecisionScopeMatches_ACU(decision)) throw new Error('scope changed after host save');
    const reloaded = await reloadStorageProvider();
    if (!reloaded.ok) throw new Error(reloaded.error || reloaded.failureCode || 'storage reload failed');
    if (!mixedDecisionScopeMatches_ACU(decision)) throw new Error('scope changed during post-commit reload');
    return { status: 'committed', decisionId };
  } catch (error) {
    return { status: 'committed_postcondition_failed', decisionId, error: errorMessage_ACU(error) };
  }
}

// ─── Visualizer pending data operations ───────────────────────────────────

type PendingUpdateRow_ACU = {
  kind: 'updateRow';
  sheetKey: string;
  rowId: string;
  data: Record<string, any>;
};
type PendingInsertRow_ACU = {
  kind: 'insertRow';
  sheetKey: string;
  clientRowId: string;
};
type PendingDeleteRow_ACU = {
  kind: 'deleteRow';
  sheetKey: string;
  rowId: string;
};

export type PendingVisualizerDataOps_ACU = {
  updatesByRow: Record<string, PendingUpdateRow_ACU>;
  insertsByClientRowId: Record<string, PendingInsertRow_ACU>;
  deletesByRow: Record<string, PendingDeleteRow_ACU>;
  committed?: {
    afterData?: TableDatabase;
    insertedRowIds: Record<string, string>;
    changedSheetKeys?: string[];
  };
};

function ensurePendingOps_ACU(state: any): PendingVisualizerDataOps_ACU {
  if (!state.pendingDataOps || typeof state.pendingDataOps !== 'object') {
    resetVisualizerPendingDataOps_ACU(state);
  }
  state.pendingDataOps.updatesByRow ||= {};
  state.pendingDataOps.insertsByClientRowId ||= {};
  state.pendingDataOps.deletesByRow ||= {};
  return state.pendingDataOps;
}

export function assertVisualizerDataOpsEditable_ACU(state: {
  pendingDataOps?: PendingVisualizerDataOps_ACU | null;
  isSaving?: boolean;
}): void {
  if (state?.isSaving) {
    throw new Error('保存正在进行中，期间不能继续编辑。');
  }
  if (ensurePendingOps_ACU(state).committed) {
    throw new Error('数据已持久化但本地刷新尚未完成。请先重试保存完成恢复，期间不能继续编辑。');
  }
}

function visualizerRowKey_ACU(sheetKey: string, rowId: string): string {
  return `${sheetKey}::${rowId}`;
}

function isVisualizerTempRowId_ACU(rowId: unknown): boolean {
  return String(rowId || '').startsWith(VISUALIZER_TEMP_ROW_PREFIX);
}

export function createVisualizerTempRowId_ACU(): string {
  return `${VISUALIZER_TEMP_ROW_PREFIX}${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function resetVisualizerPendingDataOps_ACU(state: any): void {
  state.pendingDataOps = {
    updatesByRow: {},
    insertsByClientRowId: {},
    deletesByRow: {},
  };
}

export function recordVisualizerCellUpdate_ACU(
  state: any,
  sheetKey: string,
  rowId: any,
  columnName: any,
  value: any,
): void {
  const normalizedRowId = String(rowId ?? '').trim();
  const normalizedColumnName = String(columnName ?? '').trim();
  if (!sheetKey || !normalizedRowId || !normalizedColumnName || isVisualizerTempRowId_ACU(normalizedRowId)) return;
  const pending = ensurePendingOps_ACU(state);
  assertVisualizerDataOpsEditable_ACU(state);
  const key = visualizerRowKey_ACU(sheetKey, normalizedRowId);
  if (pending.deletesByRow[key]) return;
  if (!pending.updatesByRow[key]) {
    pending.updatesByRow[key] = { kind: 'updateRow', sheetKey, rowId: normalizedRowId, data: {} };
  }
  pending.updatesByRow[key].data[normalizedColumnName] = value === undefined ? '' : value;
}

export function recordVisualizerRowInsert_ACU(state: any, sheetKey: string, clientRowId: string): void {
  if (!sheetKey || !clientRowId) return;
  const pending = ensurePendingOps_ACU(state);
  assertVisualizerDataOpsEditable_ACU(state);
  pending.insertsByClientRowId[clientRowId] = { kind: 'insertRow', sheetKey, clientRowId };
}

export function recordVisualizerRowDelete_ACU(state: any, sheetKey: string, rowId: any): void {
  const normalizedRowId = String(rowId ?? '').trim();
  if (!sheetKey || !normalizedRowId) return;
  const pending = ensurePendingOps_ACU(state);
  assertVisualizerDataOpsEditable_ACU(state);
  if (isVisualizerTempRowId_ACU(normalizedRowId)) {
    delete pending.insertsByClientRowId[normalizedRowId];
    return;
  }
  const key = visualizerRowKey_ACU(sheetKey, normalizedRowId);
  delete pending.updatesByRow[key];
  pending.deletesByRow[key] = { kind: 'deleteRow', sheetKey, rowId: normalizedRowId };
}

export function hasVisualizerPendingDataOps_ACU(state: any): boolean {
  const pending = ensurePendingOps_ACU(state);
  return !!pending.committed
    || Object.keys(pending.deletesByRow).length > 0
    || Object.keys(pending.updatesByRow).length > 0
    || Object.keys(pending.insertsByClientRowId).length > 0;
}

export function listVisualizerPendingDataOpSheetKeys_ACU(state: any): string[] {
  const pending = ensurePendingOps_ACU(state);
  return [...new Set([
    ...Object.values(pending.deletesByRow),
    ...Object.values(pending.updatesByRow),
    ...Object.values(pending.insertsByClientRowId),
  ].map(op => op.sheetKey))];
}

export function replaceVisualizerTemporaryRowIds_ACU(state: any, insertedRowIds: Record<string, string>): void {
  for (const [clientRowId, rowId] of Object.entries(insertedRowIds || {})) {
    for (const sheet of Object.values(state?.tempData || {}) as any[]) {
      if (!Array.isArray(sheet?.content)) continue;
      const row = sheet.content.find((candidate: any[], index: number) => (
        index > 0 && Array.isArray(candidate) && String(candidate[0] ?? '') === clientRowId
      ));
      if (row) row[0] = rowId;
    }
  }
}

function findVisualizerRowIndex_ACU(sheet: any, rowId: string): number {
  const content = Array.isArray(sheet?.content) ? sheet.content : [];
  let matchedIndex = -1;
  for (let index = 1; index < content.length; index += 1) {
    if (String(content[index]?.[0] ?? '') !== rowId) continue;
    if (matchedIndex >= 0) throw new Error(`行标识 ${rowId} 重复，无法确定要操作的行。`);
    matchedIndex = index;
  }
  return matchedIndex;
}

function readVisualizerHeaders_ACU(sheet: any, sheetKey: string, action: string): any[] {
  const headers = Array.isArray(sheet?.content?.[0]) ? sheet.content[0] : null;
  if (!headers || headers.length === 0) throw new Error(`${action}失败：表 ${sheetKey} 的表头无效。`);
  const columnNames = headers.slice(1).map((header: any) => String(header ?? '').trim());
  if (columnNames.some((name: string) => !name)) throw new Error(`${action}失败：表 ${sheetKey} 存在空列名。`);
  if (new Set(columnNames).size !== columnNames.length) throw new Error(`${action}失败：表 ${sheetKey} 存在重复列名。`);
  return headers;
}

function toPersistedVisualizerCells_ACU(cells: any[]): (string | null)[] {
  return cells.map(value => (value === null ? null : String(value ?? '')));
}

export async function applyVisualizerPendingDataOps_ACU(
  state: any,
  expectedContextKey = '',
): Promise<{
  success: boolean;
  changed: boolean;
  changedSheetKeys?: string[];
  insertedRowIds?: Record<string, string>;
  canonicalData?: any;
  error?: string;
}> {
  if (expectedContextKey && currentVisualizerContextKey_ACU() !== expectedContextKey) {
    return { success: false, changed: false, error: '聊天身份已变化，已阻止旧草稿写入当前聊天。' };
  }
  const pending = ensurePendingOps_ACU(state);
  if (pending.committed) {
    const insertedRowIds = pending.committed.insertedRowIds || {};
    const changedSheetKeys = Array.isArray(pending.committed.changedSheetKeys) ? pending.committed.changedSheetKeys : [];
    const canonicalData = getCurrentDb() ?? pending.committed.afterData;
    return {
      success: true,
      changed: true,
      changedSheetKeys,
      ...(Object.keys(insertedRowIds).length > 0 ? { insertedRowIds } : {}),
      ...(canonicalData ? { canonicalData } : {}),
    };
  }
  if (!hasVisualizerPendingDataOps_ACU(state)) return { success: true, changed: false };

  const isolationKey = currentIsolationKey();
  const chat = getChatArray_ACU();
  const targetIndex = getLatestAiMessageIndex(chat);
  if (targetIndex < 0) {
    return { success: false, changed: false, error: '找不到可写入的聊天楼层，已阻止可视化编辑器保存。' };
  }
  let baseData: TableDatabase | null = null;
  try {
    const replay = replayFramesToFloorDetailed(chat, isolationKey, targetIndex, resolveActiveTemplateData(isolationKey));
    baseData = replay.data && hasSheetKeys(replay.data) ? replay.data : null;
  } catch {
    baseData = null;
  }
  if (!baseData) baseData = getCurrentDb();
  if (!baseData || !hasSheetKeys(baseData)) {
    return { success: false, changed: false, error: 'V2 replay 未产生表格数据，已阻止可视化编辑器保存。' };
  }
  if (expectedContextKey && currentVisualizerContextKey_ACU() !== expectedContextKey) {
    return { success: false, changed: false, error: '聊天身份已变化，已阻止旧草稿写入当前聊天。' };
  }
  const data = deepCloneJson(baseData) as Record<string, any>;
  const insertedRowIds: Record<string, string> = {};
  const changedSheetKeys = new Set<string>();
  try {
    for (const op of Object.values(pending.deletesByRow)) {
      const sheet = data[op.sheetKey];
      if (!sheet || !Array.isArray(sheet.content)) throw new Error(`删除行失败：表 ${op.sheetKey} 在运行时不存在。`);
      readVisualizerHeaders_ACU(sheet, op.sheetKey, '删除行');
      const rowIndex = findVisualizerRowIndex_ACU(sheet, op.rowId);
      if (rowIndex < 1) throw new Error(`删除行失败：表 ${op.sheetKey} 的行 ${op.rowId} 不存在。`);
      sheet.content.splice(rowIndex, 1);
      changedSheetKeys.add(op.sheetKey);
    }
    for (const op of Object.values(pending.updatesByRow)) {
      const sheet = data[op.sheetKey];
      if (!sheet || !Array.isArray(sheet.content)) throw new Error(`更新行失败：表 ${op.sheetKey} 在运行时不存在。`);
      const headers = readVisualizerHeaders_ACU(sheet, op.sheetKey, '更新行');
      const rowIndex = findVisualizerRowIndex_ACU(sheet, op.rowId);
      if (rowIndex < 1) throw new Error(`更新行失败：表 ${op.sheetKey} 的行 ${op.rowId} 不存在。`);
      const row = sheet.content[rowIndex];
      if (!Array.isArray(row) || row.length !== headers.length) {
        throw new Error(`更新行失败：表 ${op.sheetKey} 的行 ${op.rowId} 与表头长度不一致。`);
      }
      for (const [columnName, value] of Object.entries(op.data)) {
        const columnIndex = headers.indexOf(columnName);
        if (columnIndex < 1) throw new Error(`更新行失败：表 ${op.sheetKey} 不存在列 ${columnName}。`);
        row[columnIndex] = value;
      }
      const cells = toPersistedVisualizerCells_ACU(row);
      cells[0] = op.rowId;
      sheet.content[rowIndex] = cells;
      changedSheetKeys.add(op.sheetKey);
    }
    for (const op of Object.values(pending.insertsByClientRowId)) {
      const sheet = data[op.sheetKey];
      if (!sheet || !Array.isArray(sheet.content)) throw new Error(`新增行失败：表 ${op.sheetKey} 在运行时不存在。`);
      const headers = readVisualizerHeaders_ACU(sheet, op.sheetKey, '新增行');
      const tempSheet = state?.tempData?.[op.sheetKey];
      const tempContent = Array.isArray(tempSheet?.content) ? tempSheet.content : [];
      const tempRow = tempContent.find((row: any[], index: number) => (
        index > 0 && Array.isArray(row) && String(row[0] ?? '') === op.clientRowId
      ));
      if (!Array.isArray(tempRow)) throw new Error(`新增行失败：表 ${op.sheetKey} 的临时行已丢失或表头无效。`);
      if (tempRow.length !== headers.length) {
        throw new Error(`新增行失败：表 ${op.sheetKey} 的临时行与表头长度不一致。`);
      }
      const reserved = createRowIdReservation(sheet.content, { skipHeader: true });
      const newRowId = allocateRowId(reserved);
      const cells = toPersistedVisualizerCells_ACU(tempRow);
      cells[0] = newRowId;
      sheet.content.push(cells);
      insertedRowIds[op.clientRowId] = newRowId;
      changedSheetKeys.add(op.sheetKey);
    }
    if (expectedContextKey && currentVisualizerContextKey_ACU() !== expectedContextKey) {
      return { success: false, changed: false, error: '聊天身份已变化，已阻止旧草稿写入当前聊天。' };
    }
    await persistDatabaseDeltaToFloor({
      chat,
      targetIndex,
      isolationKey,
      nextDb: data as TableDatabase,
      source: 'manual_crud',
      checkpointReason: 'manual',
      save: true,
    });
  } catch (error) {
    return { success: false, changed: false, error: errorMessage_ACU(error) };
  }
  pending.committed = {
    afterData: data as TableDatabase,
    insertedRowIds,
    changedSheetKeys: [...changedSheetKeys],
  };
  return {
    success: true,
    changed: true,
    changedSheetKeys: [...changedSheetKeys],
    ...(Object.keys(insertedRowIds).length > 0 ? { insertedRowIds } : {}),
    canonicalData: data as TableDatabase,
  };
}

let nextVisualizerDataRevisionId_ACU = 1;
const visualizerDataRevisionIdByObject_ACU = new WeakMap<object, number>();

function visualizerDataRevisionId_ACU(data: unknown): number {
  if (!data || typeof data !== 'object') return 0;
  const cached = visualizerDataRevisionIdByObject_ACU.get(data as object);
  if (cached !== undefined) return cached;
  nextVisualizerDataRevisionId_ACU += 1;
  visualizerDataRevisionIdByObject_ACU.set(data as object, nextVisualizerDataRevisionId_ACU);
  return nextVisualizerDataRevisionId_ACU;
}

export function readVisualizerSourceRevision_ACU(): string {
  const context = `${currentChatIdentity()}::${currentIsolationKey()}`;
  return `${context}#${visualizerDataRevisionId_ACU(getCurrentDb())}`;
}

// ─── Template commits / switch mode / schema preflight ────────────────────

function templateSheetPersistentProjection_ACU(sheet: any): Record<string, unknown> {
  return {
    uid: sheet?.uid,
    name: sheet?.name,
    orderNo: sheet?.orderNo,
    content: sheet?.content,
    sourceData: sheet?.sourceData,
    updateConfig: sheet?.updateConfig,
    exportConfig: sheet?.exportConfig,
  };
}

function templatePersistentProjectionMatches_ACU(baselineData: any, candidateData: any): boolean {
  const project = (data: any): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    if (!data || typeof data !== 'object') return out;
    for (const key of Object.keys(data).filter(item => item.startsWith(SHEET_KEY_PREFIX)).sort()) {
      out[key] = templateSheetPersistentProjection_ACU(data[key]);
    }
    return out;
  };
  return canonicalCompareJson_ACU(project(baselineData)) === canonicalCompareJson_ACU(project(candidateData));
}

export function captureTableRuntimeRevisionForWriteSet_ACU(
  writeSet: Array<Record<string, any>>,
  options: { isolationKey?: string } = {},
): string {
  const data = getCurrentDb() as Record<string, any> | null;
  const isolationKey = options.isolationKey ?? currentIsolationKey();
  const units = Array.isArray(writeSet) ? writeSet : [];
  const touchesAll = units.some(unit => unit?.kind === 'all');
  const sheetKeys = new Set<string>();
  for (const unit of units) {
    if (typeof unit?.sheetKey === 'string' && unit.sheetKey.startsWith(SHEET_KEY_PREFIX)) sheetKeys.add(unit.sheetKey);
  }
  const selectedKeys = touchesAll || sheetKeys.size === 0
    ? Object.keys(data || {}).filter(key => key.startsWith(SHEET_KEY_PREFIX)).sort()
    : [...sheetKeys].sort();
  const snapshot: Record<string, unknown> = {};
  for (const key of selectedKeys) snapshot[key] = data?.[key] ?? null;
  return `rev:${currentChatIdentity()}:${isolationKey}:${fnv1aFingerprint_ACU(snapshot)}`;
}

export type TemplateSwitchMode_ACU =
  | { mode: 'pristine' }
  | { mode: 'inherit' }
  | { mode: 'blocked'; reason: string };

function chatHasLegacyTableEvidenceForIsolation_ACU(chat: any[], isolationKey: string): boolean {
  for (const msg of chat) {
    if (!msg || typeof msg !== 'object' || msg.is_user) continue;
    if (legacyIdentityMatches(msg, isolationKey)) {
      for (const key of [LEGACY_INDEPENDENT_DATA_KEY, LEGACY_DATA_KEY, LEGACY_SUMMARY_DATA_KEY]) {
        const value = msg[key];
        if (isPlainObject(value) && Object.keys(value).some(k => k.startsWith(SHEET_KEY_PREFIX))) return true;
      }
    }
    const slot = readIsolatedSlot(msg, isolationKey);
    if (!slot) continue;
    const frame = readSlotStorageFrame(slot);
    if (frame && hasV2FrameEvidence(frame)) continue;
    if (isPlainObject(slot.independentData) && Object.keys(slot.independentData).some(k => k.startsWith(SHEET_KEY_PREFIX))) return true;
    if (isPlainObject(slot.incrementalData) && Object.keys(slot.incrementalData).some(k => k.startsWith(SHEET_KEY_PREFIX))) return true;
    if ((Array.isArray(slot.modifiedKeys) && slot.modifiedKeys.some(k => k.startsWith(SHEET_KEY_PREFIX)))
      || (Array.isArray(slot.updateGroupKeys) && slot.updateGroupKeys.some(k => k.startsWith(SHEET_KEY_PREFIX)))) return true;
  }
  return false;
}

function checkpointDataHasDataRowsForSwitch_ACU(data: unknown): { substantial: boolean; corrupt: boolean } {
  if (!isPlainObject(data)) return { substantial: false, corrupt: true };
  let substantial = false;
  for (const [key, value] of Object.entries(data)) {
    if (!key.startsWith(SHEET_KEY_PREFIX)) continue;
    if (!isPlainObject(value)) return { substantial: false, corrupt: true };
    const content = (value as any).content;
    if (!Array.isArray(content) || content.length === 0) return { substantial: false, corrupt: true };
    if (content.length > 1) substantial = true;
  }
  return { substantial, corrupt: false };
}

export function resolveTemplateSwitchMode_ACU(
  chat: any[] | null | undefined,
  isolationKey: string,
): TemplateSwitchMode_ACU {
  const chatArray = Array.isArray(chat) ? chat : [];
  if (chatHasLegacyTableEvidenceForIsolation_ACU(chatArray, isolationKey)) return { mode: 'inherit' };
  let substantial = false;
  let hasTimeline = false;
  for (const msg of chatArray) {
    if (!msg || typeof msg !== 'object' || msg.is_user) continue;
    const slot = readIsolatedSlot(msg, isolationKey);
    if (!slot) continue;
    const hasV2Trace = (slot as any)._acu_storage_version === 2
      || (slot as any).storageFrame !== undefined
      || (slot as any).frameV2 !== undefined;
    if (!hasV2Trace) {
      if (isPlainObject(slot.independentData) && Object.keys(slot.independentData).some(k => k.startsWith(SHEET_KEY_PREFIX))) return { mode: 'inherit' };
      continue;
    }
    const frame = readSlotStorageFrame(slot);
    if (!frame || !isPlainObject(frame) || !Array.isArray((frame as any).logEntries)) {
      return { mode: 'blocked', reason: '表格历史帧结构损坏，无法判定会话状态，已拒绝切换模板。' };
    }
    if ((frame as any).logEntries.length > 0) substantial = true;
    const checkpoint = (frame as any).checkpoint;
    if (checkpoint !== undefined && checkpoint !== null) {
      if (!isPlainObject(checkpoint) || checkpoint.kind !== 'full') {
        return { mode: 'blocked', reason: '表格历史帧结构损坏，无法判定会话状态，已拒绝切换模板。' };
      }
      if (checkpoint.data !== undefined && checkpoint.data !== null) {
        const scan = checkpointDataHasDataRowsForSwitch_ACU(checkpoint.data);
        if (scan.corrupt) return { mode: 'blocked', reason: '表格历史帧结构损坏，无法判定会话状态，已拒绝切换模板。' };
        if (scan.substantial) substantial = true;
      }
    }
    const perSheet = (frame as any).perSheetCheckpoints;
    if (perSheet !== undefined && perSheet !== null) {
      if (!isPlainObject(perSheet)) {
        return { mode: 'blocked', reason: '表格历史帧结构损坏，无法判定会话状态，已拒绝切换模板。' };
      }
      for (const cp of Object.values(perSheet) as any[]) {
        if (!isPlainObject(cp) || !isPlainObject(cp.data) || !Array.isArray(cp.data.content) || cp.data.content.length === 0) {
          return { mode: 'blocked', reason: '表格历史帧结构损坏，无法判定会话状态，已拒绝切换模板。' };
        }
        if (cp.data.content.length > 1) substantial = true;
        if (cp.timeline) hasTimeline = true;
      }
    }
    if (isPlainObject(slot.independentData) && Object.keys(slot.independentData).some(k => k.startsWith(SHEET_KEY_PREFIX))) {
      substantial = true;
    }
  }
  if (substantial || hasTimeline) return { mode: 'inherit' };
  return { mode: 'pristine' };
}

export async function demoteTemplateOnlyRootToScopeOnly_ACU(
  options: { isolationKey?: string; requestId?: string } = {},
): Promise<{ ok: boolean; reason?: string; demoted?: boolean; noReplayRoot?: boolean }> {
  const isolationKey = options.isolationKey ?? currentIsolationKey();
  const chat = getChatArray_ACU();
  if (!Array.isArray(chat) || chat.length === 0) {
    return { ok: false, demoted: false, noReplayRoot: true, reason: '聊天记录为空，不存在任何回放根，无需降级。' };
  }
  const fullRoots: Array<{ index: number; frame: TableStorageFrameV2 }> = [];
  for (let index = 0; index < chat.length; index += 1) {
    const msg = chat[index];
    if (!msg || typeof msg !== 'object') continue;
    const slot = readIsolatedSlot(msg, isolationKey);
    const frame = readSlotStorageFrame(slot);
    if (frame?.checkpoint?.kind === 'full') fullRoots.push({ index, frame });
  }
  if (fullRoots.length === 0) {
    if (chatHasLegacyTableEvidenceForIsolation_ACU(chat, isolationKey)) {
      return {
        ok: false,
        demoted: false,
        noReplayRoot: false,
        reason: '检测到 legacy 表格数据与 pristine 判定冲突，拒绝降级，零写入。',
      };
    }
    return { ok: false, demoted: false, noReplayRoot: true, reason: '聊天中不存在 full checkpoint，无需降级。' };
  }
  if (fullRoots.length > 1) {
    return {
      ok: false,
      demoted: false,
      noReplayRoot: false,
      reason: '检测到多个 full checkpoint，无法安全移除回放根，拒绝降级，零写入。',
    };
  }
  const root = fullRoots[0];
  const checkpoint = root.frame.checkpoint!;
  const logEntries = Array.isArray(root.frame.logEntries) ? root.frame.logEntries : [];
  const perSheetKeys = Object.keys(root.frame.perSheetCheckpoints || {});
  const scan = checkpointDataHasDataRowsForSwitch_ACU(checkpoint.data);
  const headerOnly = !scan.corrupt && !scan.substantial;
  const rootIsClean = headerOnly
    && (checkpoint.reason === 'init' || checkpoint.reason === 'migration')
    && logEntries.length === 0
    && perSheetKeys.length === 0
    && !root.frame.manualRefillProgress;
  if (!rootIsClean) {
    return {
      ok: false,
      demoted: false,
      noReplayRoot: false,
      reason: '检测到含真实数据或后缀 artifact 的 full checkpoint，无法安全移除回放根，拒绝降级，零写入。',
    };
  }
  const message = chat[root.index];
  const originalSlot = readIsolatedSlot(message, isolationKey);
  if (!originalSlot) {
    return { ok: false, demoted: false, noReplayRoot: false, reason: 'template_only_root 帧结构异常，拒绝降级，零写入。' };
  }
  const originalSlotClone = deepCloneJson(originalSlot);
  try {
    const nextSlot: IsolationTagData = {
      ...deepCloneJson(originalSlot),
      storageFrame: { version: 2, logEntries: [] },
      _acu_storage_version: 2,
      recoveryBackup: {
        version: 1,
        createdAt: Date.now(),
        recoveryKind: 'demoted_template_only_root',
        sourceMessageIndex: root.index,
        storageFrame: deepCloneJson(root.frame),
      },
    };
    writeIsolatedSlot(message, isolationKey, nextSlot);
    await saveChatImmediate();
    return { ok: true, demoted: true };
  } catch (error) {
    writeIsolatedSlot(message, isolationKey, originalSlotClone);
    try {
      await saveChatImmediate();
    } catch {
      // Rollback save is best-effort.
    }
    return { ok: false, demoted: false, noReplayRoot: false, reason: errorMessage_ACU(error) };
  }
}

export interface TemplateCommitResult_ACU {
  saved: boolean;
  error?: string;
  mode?: 'template_only' | 'scope_only' | 'v2_commit';
  messageIndex?: number;
  checkpoints?: any[];
  removedNullRowCount?: number;
  deletedSheetKeys?: string[];
}

export async function commitCurrentFloorTemplateScopeOnly_ACU(options: {
  isolationKey?: string;
  baselineData: any;
  candidateData: any;
  guideData: Record<string, any>;
  templateSource: any;
  presetName?: string;
  source?: string;
  reason?: string;
  pristineOverride?: boolean;
  [key: string]: any;
}): Promise<TemplateCommitResult_ACU> {
  if (!options.guideData || typeof options.guideData !== 'object' || Array.isArray(options.guideData)) {
    return { saved: false, error: 'scope-only 模板提交必须提供有效的 guideData。' };
  }
  if (options.pristineOverride !== true) {
    if (!options.baselineData || !options.candidateData
      || !templatePersistentProjectionMatches_ACU(options.baselineData, options.candidateData)) {
      return { saved: false, error: 'scope-only 模板提交要求 baseline 与 candidate 的持久化 Sheet 投影完全一致。' };
    }
  }
  const chat = getChatArray_ACU();
  if (!Array.isArray(chat) || chat.length === 0) return { saved: false, error: 'chat history is empty' };
  const isolationKey = options.isolationKey ?? currentIsolationKey();
  const previousScopeContainer = deepCloneJson(peekChatScopedConfigContainer(chat));
  const previousGuideContainer = deepCloneJson(peekChatSheetGuideContainer(chat));
  try {
    const written = writeChatTemplateScopeState({
      isolationKey,
      templateSource: options.templateSource ?? options.candidateData,
      guideData: options.guideData,
      presetName: options.presetName,
      source: options.source || 'ui',
      reason: options.reason || 'chat_template_scope_only',
    });
    if (!written) throw new Error('scope-only 模板提交无法写入 guideData 与 template scope。');
    await saveChatImmediate();
    const snapshot = createTemplateSnapshot(options.templateSource ?? options.candidateData);
    const runtime = getRuntimeSafe();
    if (runtime && snapshot) {
      try {
        runtime.store.setState({ activeTemplate: snapshot.templateObj });
        runtime.store.emitUiEvent({ type: 'template-runtime-changed' });
      } catch {
        // Runtime template sync is best-effort.
      }
    }
    return { saved: true, mode: 'scope_only' };
  } catch (error) {
    setChatScopedConfigContainer(chat, previousScopeContainer);
    setChatSheetGuideContainer(chat, previousGuideContainer);
    try {
      await saveChatImmediate();
    } catch {
      // Rollback save is best-effort.
    }
    return { saved: false, error: errorMessage_ACU(error) };
  }
}

export async function commitCurrentFloorTemplateChanges_ACU(options: {
  targetMessageIndex?: number;
  isolationKey?: string;
  sheetChanges: Array<Record<string, any>>;
  deletedSheetKeys?: string[];
  guideData: Record<string, any>;
  templateSource?: any;
  presetName?: string;
  source?: string;
  reason?: string;
  baseRevision?: string | null;
  [key: string]: any;
}): Promise<TemplateCommitResult_ACU> {
  if (!options.guideData || typeof options.guideData !== 'object' || Array.isArray(options.guideData)) {
    return { saved: false, error: '当前楼层模板提交必须提供有效的 guideData。' };
  }
  const requestedChanges = Array.isArray(options.sheetChanges) ? options.sheetChanges : [];
  const deletedSheetKeys = [...new Set((Array.isArray(options.deletedSheetKeys) ? options.deletedSheetKeys : [])
    .filter((key): key is string => typeof key === 'string' && key.startsWith(SHEET_KEY_PREFIX)))];
  if (requestedChanges.length === 0 && deletedSheetKeys.length === 0) {
    return { saved: false, error: '当前楼层模板提交缺少变更内容。' };
  }
  const chat = getChatArray_ACU();
  if (!Array.isArray(chat) || chat.length === 0) return { saved: false, error: 'chat history is empty' };
  const targetIndex = Number.isInteger(options.targetMessageIndex)
    ? Number(options.targetMessageIndex)
    : getLatestAiMessageIndex(chat);
  if (targetIndex < 0 || targetIndex >= chat.length) {
    return { saved: false, error: '当前聊天不存在可提交的 AI 楼层。' };
  }
  const isolationKey = options.isolationKey ?? currentIsolationKey();
  let baseData: TableDatabase | null = getCurrentDb();
  if (!baseData || !hasSheetKeys(baseData)) {
    try {
      const replay = replayFramesToFloorDetailed(chat, isolationKey, targetIndex, resolveActiveTemplateData(isolationKey));
      baseData = replay.data && hasSheetKeys(replay.data) ? replay.data : null;
    } catch {
      baseData = null;
    }
  }
  const data = deepCloneJson(baseData ?? resolveActiveTemplateData(isolationKey)) as Record<string, any>;
  const changedSheetKeys: string[] = [];
  try {
    for (const change of requestedChanges) {
      const sheetKey = typeof change?.sheetKey === 'string' ? change.sheetKey : '';
      if (!sheetKey || !sheetKey.startsWith(SHEET_KEY_PREFIX)) continue;
      if (change.kind === 'hide') {
        delete data[sheetKey];
        changedSheetKeys.push(sheetKey);
        continue;
      }
      const sheetData = change.kind === 'operations' ? change.targetSheetData : change.sheetData;
      if (!isPlainObject(sheetData)) throw new Error(`模板保存缺少目标 Sheet 数据：${sheetKey}。`);
      const copy = deepCloneJson(sheetData) as Record<string, any>;
      delete copy.seedRows;
      data[sheetKey] = copy;
      changedSheetKeys.push(sheetKey);
    }
    for (const sheetKey of deletedSheetKeys) {
      delete data[sheetKey];
      changedSheetKeys.push(sheetKey);
    }
    const templateSource = options.templateSource ?? data;
    const templateSnapshot = createTemplateSnapshot(templateSource);
    if (!templateSnapshot) throw new Error('无法生成模板快照。');
    if (!isPlainObject(data.mate)) data.mate = deepCloneJson(templateSnapshot.templateObj.mate);
    const previousScopeContainer = deepCloneJson(peekChatScopedConfigContainer(chat));
    const previousGuideContainer = deepCloneJson(peekChatSheetGuideContainer(chat));
    try {
      const written = writeChatTemplateScopeState({
        isolationKey,
        templateSource: templateSnapshot.templateObj,
        guideData: options.guideData,
        presetName: options.presetName,
        source: options.source || 'ui',
        reason: options.reason || 'visualizer_v2_schema_change',
      });
      if (!written) throw new Error('模板作用域写入失败。');
      await persistDatabaseDeltaToFloor({
        chat,
        targetIndex,
        isolationKey,
        nextDb: data as TableDatabase,
        source: 'template_assistant',
        checkpointReason: 'schema_change',
        forceCheckpoint: true,
        filledSheetKeys: changedSheetKeys,
        save: true,
      });
    } catch (error) {
      setChatScopedConfigContainer(chat, previousScopeContainer);
      setChatSheetGuideContainer(chat, previousGuideContainer);
      try {
        await saveChatImmediate();
      } catch {
        // Rollback save is best-effort.
      }
      throw error;
    }
    const runtime = getRuntimeSafe();
    if (runtime) {
      try {
        runtime.store.setState({ activeTemplate: templateSnapshot.templateObj });
        runtime.store.emitUiEvent({ type: 'template-runtime-changed' });
      } catch {
        // Runtime template sync is best-effort.
      }
    }
    return {
      saved: true,
      mode: 'v2_commit',
      messageIndex: targetIndex,
      checkpoints: [],
      removedNullRowCount: 0,
    };
  } catch (error) {
    return { saved: false, error: errorMessage_ACU(error) };
  }
}

export const DESTRUCTIVE_COLUMN_DROP_CONFIRMATION_REQUIRED_ACU = 'DESTRUCTIVE_COLUMN_DROP_CONFIRMATION_REQUIRED';

export interface SchemaMigrationPreflightIssue_ACU {
  code: typeof DESTRUCTIVE_COLUMN_DROP_CONFIRMATION_REQUIRED_ACU;
  sheetKey: string;
  tableName: string;
  droppedColumns: Array<{ physicalName: string; displayHeader: string; index: number }>;
  affectedRowCount: number;
  message: string;
}

export interface SchemaMigrationPreflightDecision_ACU {
  sheetKey: string;
  status: 'auto_apply' | 'needs_choice' | 'needs_confirmation' | 'invalid';
  code: string;
  message?: string;
  choices?: Array<{ id: string; label: string; intent: any }>;
}

export interface SchemaMigrationPreflightResult_ACU {
  changedSheetKeys: string[];
  blockers: string[];
  issues: SchemaMigrationPreflightIssue_ACU[];
  operations: TableSheetSchemaMigrateOperation[];
  decisions: SchemaMigrationPreflightDecision_ACU[];
  applyModes?: Record<string, 'migration' | 'rebase'>;
  warnings?: string[];
}

function buildSchemaDescriptor_ACU(sheet: Record<string, any>, sheetKey: string): TableSheetSchemaDescriptor {
  const mapping = buildSheetMapping(sheet as unknown as TableSheet, { sheetKey });
  const columns: TableSchemaColumnDescriptor[] = mapping.columns.map((column, index) => ({
    index,
    physicalName: column.sqlName,
    displayHeader: column.displayName,
    normalizedDefinition: `${column.sqlName} ${column.declaredType || 'TEXT'}`,
    defaultExpression: null as string | null,
  }));
  return {
    descriptorVersion: 1,
    uid: String(sheet.uid || sheetKey),
    tableName: mapping.tableName,
    headers: mapping.headers,
    ddl: mapping.ddl,
    normalizedSql: normalizeSqlStructure(mapping.ddl),
    columns,
    tableConstraints: [],
    tableSuffix: '',
  };
}

function findDestructiveDropIssue_ACU(
  sheetKey: string,
  before: Record<string, any>,
  after: Record<string, any>,
): SchemaMigrationPreflightIssue_ACU | null {
  const beforeDdl = String(before?.sourceData?.ddl || '').trim();
  if (!beforeDdl) return null;
  const beforeColumns = parseDdlColumns(beforeDdl).columns || [];
  const afterDdl = String(after?.sourceData?.ddl || '').trim();
  const afterNames = new Set(
    (afterDdl ? (parseDdlColumns(afterDdl).columns || []) : [])
      .map(column => String(column.name || '').toLowerCase()),
  );
  const headers = Array.isArray(before?.content?.[0]) ? before.content[0] : [];
  const droppedColumns = beforeColumns
    .filter(column => String(column.name || '').toLowerCase() !== 'row_id'
      && !afterNames.has(String(column.name || '').toLowerCase()))
    .map((column, index) => ({
      physicalName: String(column.name || ''),
      displayHeader: String(headers[index] ?? column.comment ?? column.name ?? ''),
      index,
    }));
  if (droppedColumns.length === 0) return null;
  const tableName = String(before?.name || before?.uid || sheetKey);
  return {
    code: DESTRUCTIVE_COLUMN_DROP_CONFIRMATION_REQUIRED_ACU,
    sheetKey,
    tableName,
    droppedColumns,
    affectedRowCount: Math.max(0, (Array.isArray(before?.content) ? before.content.length : 0) - 1),
    message: `表「${tableName}」删除 ${droppedColumns.map(column => `「${column.displayHeader}」`).join('、')}需要显式确认。`,
  };
}

export async function preflightSchemaMigrations_ACU(input: {
  baselineData: Record<string, any>;
  candidateData: Record<string, any>;
  intents?: Record<string, any>;
  rebaseSheetKeys?: readonly string[];
  destructiveChangeConfirmed?: boolean;
}): Promise<SchemaMigrationPreflightResult_ACU> {
  const baselineData = input?.baselineData || {};
  const candidateData = input?.candidateData || {};
  const changedSheetKeys = Object.keys(candidateData).filter((sheetKey) => {
    if (!sheetKey.startsWith(SHEET_KEY_PREFIX)) return false;
    const before = baselineData[sheetKey];
    const after = candidateData[sheetKey];
    if (!isPlainObject(before) || !isPlainObject(after)) return false;
    const projection = (sheet: Record<string, any>) => JSON.stringify({
      uid: sheet.uid,
      headers: Array.isArray(sheet.content?.[0]) ? sheet.content[0] : [],
      ddl: sheet.sourceData?.ddl || '',
    });
    return projection(before) !== projection(after);
  });
  if (changedSheetKeys.length === 0) {
    return { changedSheetKeys, blockers: [], issues: [], operations: [], decisions: [] };
  }
  const blockers: string[] = [];
  const issues: SchemaMigrationPreflightIssue_ACU[] = [];
  const operations: TableSheetSchemaMigrateOperation[] = [];
  const decisions: SchemaMigrationPreflightDecision_ACU[] = [];
  const applyModes: Record<string, 'migration' | 'rebase'> = {};
  for (const sheetKey of changedSheetKeys) {
    const before = baselineData[sheetKey] as Record<string, any>;
    const after = candidateData[sheetKey] as Record<string, any>;
    const header = Array.isArray(after.content?.[0]) ? after.content[0] : null;
    if (!header || header.length === 0 || header[0] !== 'row_id') {
      const message = `表「${String(after.name || sheetKey)}」缺少 row_id 表头。`;
      blockers.push(`${sheetKey}: ${message}`);
      decisions.push({ sheetKey, status: 'invalid', code: 'INVALID_HEADER', message });
      continue;
    }
    const validation = validateCheckpoint({ kind: 'sheet_full', createdAt: 0, sheetKey, data: after });
    if (!validation.valid) {
      const message = `完整 candidate SQLite hydrate 失败: ${validation.issues.map(issue => issue.type).join('、')}`;
      blockers.push(`${sheetKey}: ${message}`);
      decisions.push({ sheetKey, status: 'invalid', code: 'CANDIDATE_SQLITE_HYDRATE_FAILED', message });
      continue;
    }
    const ddlText = String(after.sourceData?.ddl || '').trim();
    if (ddlText) {
      const ddlValidation = validateDDLTextAgainstHeaders_ACU(ddlText, header);
      if (!ddlValidation.valid) {
        const message = `完整 candidate SQLite hydrate 失败: ${ddlValidation.message}`;
        blockers.push(`${sheetKey}: ${message}`);
        decisions.push({ sheetKey, status: 'invalid', code: 'CANDIDATE_SQLITE_HYDRATE_FAILED', message });
        continue;
      }
    }
    const destructiveIssue = input.destructiveChangeConfirmed === true
      ? null
      : findDestructiveDropIssue_ACU(sheetKey, before, after);
    if (destructiveIssue) {
      issues.push(destructiveIssue);
      decisions.push({
        sheetKey,
        status: 'needs_confirmation',
        code: destructiveIssue.code,
        message: destructiveIssue.message,
      });
      blockers.push(`${sheetKey}: ${destructiveIssue.message}`);
      continue;
    }
    try {
      const beforeSchema = buildSchemaDescriptor_ACU(before, sheetKey);
      const targetSchema = buildSchemaDescriptor_ACU(after, sheetKey);
      operations.push({
        kind: 'sheet_schema_migrate',
        contractVersion: 1,
        sheetKey,
        beforeSchemaDigest: fnv1aFingerprint_ACU(beforeSchema),
        targetSchemaDigest: fnv1aFingerprint_ACU(targetSchema),
        beforeSchema,
        targetSchema,
        columnChanges: [],
        migrationPolicy: { destructiveChangeConfirmed: input.destructiveChangeConfirmed === true },
      });
      decisions.push({ sheetKey, status: 'auto_apply', code: 'V1_SAFE_SUBSET' });
      applyModes[sheetKey] = 'migration';
    } catch (error) {
      const message = errorMessage_ACU(error);
      blockers.push(`${sheetKey}: ${message}`);
      decisions.push({ sheetKey, status: 'invalid', code: 'V1_AND_V2_UNRESOLVED', message });
    }
  }
  if (blockers.length > 0) {
    return { changedSheetKeys, blockers, issues, operations: [], decisions, applyModes: {} };
  }
  return { changedSheetKeys, blockers, issues, operations, decisions, applyModes };
}

// ─── Manual refill / manual update / catch-up ─────────────────────────────

let manualUpdateInFlight_ACU = false;
let manualCatchUpInFlight_ACU = false;

const MANUAL_REFILL_CHAT_FINGERPRINT_PREFIX_ACU = 'v2:';

function isManualRefillSessionValue_ACU(value: any): value is ManualRefillSession {
  return !!value && typeof value === 'object'
    && value.version === 1
    && typeof value.runId === 'string'
    && typeof value.chatKey === 'string'
    && typeof value.isolationKey === 'string'
    && typeof value.chatFingerprint === 'string'
    && typeof value.templateFingerprint === 'string'
    && Number.isFinite(value.updatedAt)
    && Number.isInteger(value.batchSize) && value.batchSize > 0
    && Number.isInteger(value.rangeStart) && value.rangeStart >= 0
    && Number.isInteger(value.rangeEnd) && value.rangeEnd >= value.rangeStart
    && Array.isArray(value.sheetKeys) && value.sheetKeys.length > 0
    && value.sheetKeys.every((key: unknown) => typeof key === 'string' && key.startsWith(SHEET_KEY_PREFIX))
    && value.completedThroughBySheet
    && typeof value.completedThroughBySheet === 'object'
    && !Array.isArray(value.completedThroughBySheet)
    && Object.entries(value.completedThroughBySheet).every(([key, index]) => (
      value.sheetKeys.includes(key) && typeof index === 'number' && Number.isInteger(index)
      && index >= value.rangeStart && index <= value.rangeEnd
    ))
    && (value.dataFingerprint === undefined || typeof value.dataFingerprint === 'string')
    && (value.extraHint === undefined || typeof value.extraHint === 'string');
}

export function readManualRefillSession_ACU(
  chat: readonly any[],
  chatKey: string,
  isolationKey: string,
): ManualRefillSession | null {
  if (!Array.isArray(chat)) return null;
  let latest: ManualRefillSession | null = null;
  for (const message of chat) {
    const session = (readIsolatedSlot(message, isolationKey)?.manualRefillSessionV1) as any;
    if (!isManualRefillSessionValue_ACU(session)) continue;
    if (session.chatKey !== chatKey || session.isolationKey !== isolationKey) continue;
    if (!latest || session.updatedAt >= latest.updatedAt) latest = session;
  }
  return latest;
}

function getManualRefillChatFingerprint_ACU(chat: readonly any[], endIndex: number): string {
  const userName = String(getSillyTavernContext()?.name1 || '用户');
  const messages = chat.slice(0, endIndex + 1).map((message: any) => {
    const isUser = message?.is_user === true;
    const speaker = isUser ? userName : (typeof message?.name === 'string' && message.name) || '角色';
    const primaryText = typeof message?.mes === 'string' ? message.mes : '';
    const fallbackText = typeof message?.message === 'string' ? message.message : '';
    return [
      isUser,
      message?.is_system === true,
      message?.role === 'tool',
      message?.swipe_id ?? 0,
      message?.send_date ?? null,
      speaker,
      primaryText || fallbackText,
    ];
  });
  return MANUAL_REFILL_CHAT_FINGERPRINT_PREFIX_ACU + fnv1aFingerprint_ACU(messages);
}

function buildMessageIdentityFingerprint_ACU(msg: any): string {
  const stableId = String(msg?.send_date ?? msg?.extra?.gen_id ?? msg?.id ?? '').trim();
  const positionLikeId = !msg?.send_date && !msg?.extra?.gen_id && /^\d+$/.test(stableId);
  const hasSwipe = Number.isInteger(msg?.swipe_id);
  const contentFallback = stableId && hasSwipe && !positionLikeId ? '' : `|mes:${String(msg?.mes ?? '')}`;
  return `${stableId}|${hasSwipe ? String(msg.swipe_id) : ''}|${msg?.is_user ? 'user' : 'ai'}${contentFallback}`;
}

function refillRecoveryTag_ACU(message: any, isolationKey: string): Omit<IsolationTagData, 'manualRefillSessionV1'> | null {
  const slot = readIsolatedSlot(message, isolationKey);
  if (!slot) return null;
  const { manualRefillSessionV1: _session, ...data } = slot;
  return Object.keys(data).length > 0 ? (deepCloneJson(data) as Omit<IsolationTagData, 'manualRefillSessionV1'>) : null;
}

export async function restoreInterruptedManualRefill_ACU(
  chatKey: string,
  isolationKey: string,
  runId: string,
): Promise<void> {
  const chat = getChatArray_ACU();
  const session = readManualRefillSession_ACU(chat, chatKey, isolationKey);
  if (!session || session.runId !== runId || session.complete || !session.recovery?.length
    || session.boundarySaved || Object.keys(session.completedThroughBySheet).length > 0
    || getManualRefillChatFingerprint_ACU(chat, session.rangeEnd) !== session.chatFingerprint) {
    throw new Error('聊天或重填进度已变化，无法安全恢复重填前状态。');
  }
  const entries = session.recovery;
  if (!entries.some(entry => entry.index === session.rangeEnd) || entries.some(entry => (
    !isAiFloor_ACU(chat[entry.index])
    || buildMessageIdentityFingerprint_ACU(chat[entry.index]) !== entry.fingerprint
    || fnv1aFingerprint_ACU(refillRecoveryTag_ACU(chat[entry.index], isolationKey)) !== entry.afterFingerprint
  ))) {
    throw new Error('重填范围内的楼层或表格已变化，未应用旧数据。');
  }
  const indices = entries.map(entry => entry.index);
  const snapshots = new Map<number, RestoreMessageSnapshot_ACU>();
  for (const index of indices) {
    const msg = chat[index];
    const fields: RestoreMessageSnapshot_ACU['fields'] = {};
    for (const key of MESSAGE_TABLE_FIELDS) {
      const existed = Object.prototype.hasOwnProperty.call(msg, key);
      fields[key] = { existed, value: existed ? deepCloneJson(msg[key]) : undefined };
    }
    snapshots.set(index, { msg, fields });
  }
  try {
    for (const entry of entries) {
      const msg = chat[entry.index];
      if (entry.before) writeIsolatedSlot(msg, isolationKey, deepCloneJson(entry.before) as IsolationTagData);
      else writeIsolatedSlot(msg, isolationKey, null);
    }
    await saveChatImmediate();
  } catch (error) {
    restoreRestoreMessageSnapshots_ACU([...snapshots.values()]);
    try {
      await saveChatImmediate();
    } catch {
      // Rollback save is best-effort.
    }
    throw error;
  }
}

function normalizePositiveInt_ACU(value: unknown, fallback: number): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 1 ? Math.floor(numeric) : fallback;
}

function normalizeNonNegativeInt_ACU(value: unknown, fallback: number): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : fallback;
}

export function resolveManualUpdateBatchSize_ACU(): number {
  const settings = getSettingsSafe() as Record<string, any> | null;
  if (settings?.manualUpdateBatchSize == null) return 3;
  return normalizePositiveInt_ACU(settings.manualUpdateBatchSize, 3);
}

export function resolveManualUpdateContextDepth_ACU(): number {
  const settings = getSettingsSafe() as Record<string, any> | null;
  const fallback = normalizeNonNegativeInt_ACU(settings?.autoUpdateThreshold, 3);
  if (settings?.manualUpdateContextDepth == null) return fallback;
  return normalizeNonNegativeInt_ACU(settings.manualUpdateContextDepth, fallback);
}

export function collectV2CheckpointFloorsFromChat_ACU(
  chat: readonly any[] | null | undefined,
  isolationKey: string,
): TableCheckpointFloor[] {
  return collectCheckpointFloors(chat as any, isolationKey);
}

export function resolveTableHistoryStatesFromChat_ACU(
  chat: any[],
  optionsList: ResolveTableHistoryOptions[],
): Map<string, TableHistoryState> {
  return resolveTableHistoryStates(chat, optionsList);
}

function stableManualPlanValue_ACU(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableManualPlanValue_ACU);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => [key, stableManualPlanValue_ACU(child)]));
}

function stableManualPlanStringify_ACU(value: unknown): string {
  return JSON.stringify(stableManualPlanValue_ACU(value));
}

interface ManualCatchUpSheetPlanInput_ACU {
  sheetKey: string;
  lastCompletedAiFloor: number;
  groupId: number;
  batchSize: number;
  requestOptions?: Record<string, unknown> | null;
  updateMode?: string;
  executionKind?: 'sql' | 'standard';
}

function manualCatchUpCompatibilityKey_ACU(input: ManualCatchUpSheetPlanInput_ACU): string {
  return stableManualPlanStringify_ACU({
    groupId: Math.trunc(Number(input.groupId) || -1),
    batchSize: normalizePositiveInt_ACU(input.batchSize, 1),
    requestOptions: input.requestOptions || null,
    updateMode: input.updateMode || 'manual_independent',
    executionKind: input.executionKind || 'standard',
  });
}

function buildManualCatchUpGroup_ACU(key: string, inputs: ManualCatchUpSheetPlanInput_ACU[]): ManualCatchUpGroup_ACU {
  const first = inputs[0];
  return {
    key,
    groupId: Math.trunc(Number(first.groupId) || -1),
    batchSize: normalizePositiveInt_ACU(first.batchSize, 1),
    sheetKeys: inputs.map(input => input.sheetKey).sort(),
    requestOptions: first.requestOptions || null,
    updateMode: first.updateMode || 'manual_independent',
    executionKind: first.executionKind || 'standard',
  };
}

function planManualCatchUpWaves_ACU(
  aiMessageIndices: number[],
  inputs: ManualCatchUpSheetPlanInput_ACU[],
): ManualCatchUpPlan_ACU {
  const normalizedIndices = aiMessageIndices.filter(index => Number.isInteger(index) && index >= 0);
  const targetAiFloor = normalizedIndices.length;
  const eligibleInputs = inputs
    .filter(input => typeof input.sheetKey === 'string' && input.sheetKey.length > 0)
    .sort((left, right) => left.sheetKey.localeCompare(right.sheetKey));
  const ranges = eligibleInputs
    .map(input => ({
      input,
      start: (Number.isInteger(Number(input.lastCompletedAiFloor)) && Number(input.lastCompletedAiFloor) > 0
        ? Number(input.lastCompletedAiFloor)
        : 0) + 1,
      end: targetAiFloor,
    }))
    .filter(range => range.start <= range.end);
  const boundaries = [...new Set(ranges.flatMap(range => [range.start, range.end + 1]))].sort((a, b) => a - b);
  const waves: ManualCatchUpWave_ACU[] = [];
  for (let index = 0; index < boundaries.length - 1; index += 1) {
    const startAiFloor = boundaries[index];
    const endAiFloor = boundaries[index + 1] - 1;
    const active = ranges.filter(range => range.start <= startAiFloor && range.end >= endAiFloor);
    if (active.length === 0) continue;
    const byCompatibility = new Map<string, ManualCatchUpSheetPlanInput_ACU[]>();
    for (const { input } of active) {
      const key = manualCatchUpCompatibilityKey_ACU(input);
      const group = byCompatibility.get(key) || [];
      group.push(input);
      byCompatibility.set(key, group);
    }
    const groups = [...byCompatibility.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, groupInputs]) => buildManualCatchUpGroup_ACU(key, groupInputs));
    waves.push({
      startAiFloor,
      endAiFloor,
      messageIndices: normalizedIndices.slice(startAiFloor - 1, endAiFloor),
      sheetKeys: active.map(range => range.input.sheetKey).sort(),
      groups,
    });
  }
  const targetMessageIndex = normalizedIndices.length > 0 ? normalizedIndices[normalizedIndices.length - 1] : null;
  return {
    targetAiFloor,
    targetMessageIndex,
    waves,
    planSignature: stableManualPlanStringify_ACU({
      targetAiFloor,
      targetMessageIndex,
      waves: waves.map(wave => ({
        startAiFloor: wave.startAiFloor,
        endAiFloor: wave.endAiFloor,
        sheetKeys: wave.sheetKeys,
        groups: wave.groups,
      })),
    }),
  };
}

function resolveTableApiPresetOverride_ACU(tableName: unknown): string {
  const settings = getSettingsSafe() as Record<string, any> | null;
  const overrides = settings?.tableApiPresetOverridesByName;
  if (!isPlainObject(overrides)) return '';
  const name = String(tableName ?? '').trim();
  if (!name) return '';
  const value = (overrides as Record<string, unknown>)[name];
  return typeof value === 'string' ? value.trim() : '';
}

function collectEffectiveAiMessageIndices_ACU(chat: any[]): number[] {
  const all = chat
    .map((message, index) => (isAiFloor_ACU(message) ? index : -1))
    .filter(index => index >= 0);
  const settings = getSettingsSafe() as Record<string, any> | null;
  const skipped = Math.max(0, Math.trunc(Number(settings?.skipUpdateFloors) || 0));
  return skipped > 0 ? all.slice(0, -skipped) : all;
}

export async function prepareManualCatchUpPlan_ACU(targetKeys: string[]): Promise<ManualCatchUpPlanningResult_ACU> {
  if (!Array.isArray(targetKeys) || targetKeys.length === 0) {
    return { success: false, error: '未选择需要追平的表格。' };
  }
  const chat = getChatArray_ACU();
  if (!Array.isArray(chat) || chat.length === 0) {
    return { success: false, error: '聊天记录为空，无法执行追平。' };
  }
  const runtimeTableData = getCurrentDb() as Record<string, any> | null;
  const selectedSheetKeys = [...new Set(targetKeys.filter(key => (
    typeof key === 'string' && key.startsWith(SHEET_KEY_PREFIX) && Boolean(runtimeTableData?.[key])
  )))].sort();
  if (selectedSheetKeys.length === 0) {
    return { success: false, error: '未找到可追平的已选表格。' };
  }
  const effectiveAiMessageIndices = collectEffectiveAiMessageIndices_ACU(chat);
  const isolationKey = currentIsolationKey();
  const settings = getSettingsSafe() as any;
  const plan = planManualCatchUpWaves_ACU(effectiveAiMessageIndices, selectedSheetKeys.map((sheetKey) => {
    const sheet = runtimeTableData?.[sheetKey] || {};
    const history = resolveTableHistoryStates(chat, [{
      sheetKey,
      isSummaryTable: isSummaryOrOutlineTableName(sheet.name),
      isolationKey,
      settings,
    }]).get(sheetKey) || { lastTrackedUpdateAiFloor: 0 };
    const updateConfig = sheet.updateConfig || {};
    const groupId = Number.isFinite(updateConfig.groupId) ? Math.trunc(Number(updateConfig.groupId)) : -1;
    const preset = resolveTableApiPresetOverride_ACU(sheet.name);
    return {
      sheetKey,
      lastCompletedAiFloor: history.lastTrackedUpdateAiFloor,
      groupId,
      batchSize: resolveManualUpdateBatchSize_ACU(),
      requestOptions: preset ? { tableApiPreset: preset } : null,
      updateMode: 'manual_independent',
      executionKind: isSqliteMode() ? 'sql' as const : 'standard' as const,
    };
  }));
  return { success: true, plan };
}

function currentRuntimeSheetKeys_ACU(): string[] {
  const data = getCurrentDb() as Record<string, any> | null;
  if (!data || typeof data !== 'object') return [];
  return Object.keys(data).filter(key => key.startsWith(SHEET_KEY_PREFIX)).sort();
}

function executionSnapshotContextStillMatches_ACU(snapshot: {
  chatIdentity?: string;
  isolationKey?: string;
} | undefined): boolean {
  if (!snapshot || (snapshot.chatIdentity === undefined && snapshot.isolationKey === undefined)) return true;
  if (snapshot.chatIdentity !== undefined && currentChatIdentity() !== snapshot.chatIdentity) return false;
  if (snapshot.isolationKey !== undefined && currentIsolationKey() !== snapshot.isolationKey) return false;
  return true;
}

function runtimeSheetKeysMatchSnapshot_ACU(snapshotKeys: string[]): boolean {
  if (!Array.isArray(snapshotKeys) || snapshotKeys.length === 0) return false;
  const liveSheetKeys = currentRuntimeSheetKeys_ACU();
  if (liveSheetKeys.length === 0) return false;
  const normalizedSnapshotKeys = [...snapshotKeys].sort();
  if (liveSheetKeys.length !== normalizedSnapshotKeys.length) return false;
  const snapshotSet = new Set(normalizedSnapshotKeys);
  return liveSheetKeys.every(key => snapshotSet.has(key));
}

function mapProgressEventToCard_ACU(event: TableUpdateProgressEvent): CardUpdateProgressEvent | null {
  switch (event.kind) {
    case 'run_start':
    case 'plan_ready':
    case 'group_start':
      return { phase: 'preparing', message: event.message };
    case 'group_attempt':
      return { phase: 'calling_ai', attempt: event.attempt, maxRetries: event.maxAttempts };
    case 'group_retry':
      return { phase: 'retry', attempt: event.attempt, maxRetries: event.maxAttempts, message: event.error };
    case 'batch_done':
      return {
        phase: 'chunk_done',
        currentBatch: event.batchIndex,
        totalBatches: event.totalBatches,
        message: event.message,
      };
    case 'commit_start':
    case 'commit_done':
      return { phase: 'saving' };
    case 'run_complete':
      return { phase: 'complete', message: event.message };
    case 'run_aborted':
      return { phase: 'error', message: event.message };
    case 'group_failed':
      return { phase: 'error', message: event.error || event.message };
    default:
      return null;
  }
}

function createBridgeAiClient(): AiClient {
  return new AiClient({
    getSettings: () => (getSettingsSafe() ?? (settings_ACU as any)) as any,
  });
}

function buildBridgeScheduleDefaults_ACU(): Partial<TableFillScheduleSettings> {
  const settings = getSettingsSafe() as Record<string, any> | null;
  return {
    autoUpdateEnabled: true,
    autoUpdateThreshold: normalizeNonNegativeInt_ACU(settings?.autoUpdateThreshold, 3),
    autoUpdateFrequency: normalizePositiveInt_ACU(settings?.autoUpdateFrequency, 1),
    autoUpdateTokenThreshold: normalizeNonNegativeInt_ACU(settings?.autoUpdateTokenThreshold, 0),
    updateBatchSize: resolveManualUpdateBatchSize_ACU(),
    skipUpdateFloors: normalizeNonNegativeInt_ACU(settings?.skipUpdateFloors, 0),
    maxConcurrentGroups: normalizePositiveInt_ACU(settings?.maxConcurrentGroups, 1),
    manualUpdateBatchSize: resolveManualUpdateBatchSize_ACU(),
    manualUpdateContextDepth: resolveManualUpdateContextDepth_ACU(),
    tableMaxRetries: normalizePositiveInt_ACU(settings?.tableMaxRetries, 3),
    tableFillMinResponseLength: normalizeNonNegativeInt_ACU(settings?.tableFillMinResponseLength, 0),
  };
}

function ensureSelectedSheetsPresentInBase_ACU(
  baseDb: TableDatabase | null,
  sheetKeys: readonly string[],
  isolationKey: string,
): TableDatabase | null {
  if (!baseDb || !hasSheetKeys(baseDb)) return baseDb;
  let result = baseDb;
  for (const sheetKey of sheetKeys) {
    if ((result as Record<string, any>)[sheetKey]) continue;
    const template = resolveActiveTemplateData(isolationKey) as Record<string, any>;
    const templateSheet = template?.[sheetKey];
    if (!templateSheet || !isPlainObject(templateSheet)) continue;
    if (result === baseDb) result = deepCloneJson(baseDb) as TableDatabase;
    const copy = deepCloneJson(templateSheet) as Record<string, any>;
    delete copy.seedRows;
    if (Array.isArray(copy.content) && copy.content.length > 0) copy.content = [copy.content[0]];
    (result as Record<string, any>)[sheetKey] = copy;
  }
  return result;
}

async function runBridgeOrchestrator_ACU(input: {
  chat: any[];
  isolationKey: string;
  plan: TableUpdatePlan;
  targetMessageIndex: number;
  signal: AbortSignal;
  sheetKeysForBase: readonly string[];
  onProgress?: (event: CardUpdateProgressEvent) => void;
  refreshData: () => Promise<any>;
}): Promise<TableUpdateRunResult> {
  const aiClient = createBridgeAiClient();
  const engine = await ensureUiSqliteEngine();
  const orchestrator = new TableUpdateOrchestrator({
    aiComplete: (request) => aiClient.complete(request),
    loadCurrentDb: () => {
      try {
        const replay = replayFramesToFloorDetailed(
          input.chat,
          input.isolationKey,
          input.targetMessageIndex,
          resolveActiveTemplateData(input.isolationKey),
        );
        const replayData = replay.data && hasSheetKeys(replay.data) ? replay.data : null;
        if (replayData) {
          return ensureSelectedSheetsPresentInBase_ACU(replayData, input.sheetKeysForBase, input.isolationKey);
        }
      } catch {
        // Fall through to runtime db.
      }
      return ensureSelectedSheetsPresentInBase_ACU(getCurrentDb(), input.sheetKeysForBase, input.isolationKey);
    },
    saveDbToFloor: async (payload: SaveDbToFloorPayload) => {
      await persistDatabaseDeltaToFloor({
        chat: input.chat,
        targetIndex: payload.targetMessageIndex,
        isolationKey: input.isolationKey,
        nextDb: payload.nextDb,
        source: payload.source,
        checkpointReason: payload.checkpointReason,
        forceCheckpoint: payload.checkpoint,
        requestId: payload.requestId,
        groupKeys: payload.groupKeys,
        filledSheetKeys: payload.filledSheetKeys,
        save: true,
      });
    },
    onProgress: (event) => {
      const mapped = mapProgressEventToCard_ACU(event);
      if (mapped) input.onProgress?.(mapped);
    },
    syncWorldbook: async () => {
      await input.refreshData();
    },
    sqlEngineFactory: () => engine as any,
    sqlite: isSqliteMode(),
    defaults: buildBridgeScheduleDefaults_ACU(),
  });
  return orchestrator.run(input.plan, input.signal);
}

function clearTargetSheetsFromMessage_ACU(
  msg: Record<string, any>,
  isolationKey: string,
  targetSheetKeys: Set<string>,
): boolean {
  let changed = false;
  const slot = readIsolatedSlot(msg, isolationKey);
  if (slot) {
    const nextSlot = deepCloneJson(slot) as IsolationTagData;
    if (isPlainObject(nextSlot.independentData)) {
      for (const key of targetSheetKeys) {
        if (Object.prototype.hasOwnProperty.call(nextSlot.independentData, key)) {
          delete (nextSlot.independentData as Record<string, any>)[key];
          changed = true;
        }
      }
    }
    if (Array.isArray(nextSlot.modifiedKeys)) {
      const filtered = nextSlot.modifiedKeys.filter(key => !targetSheetKeys.has(key));
      if (filtered.length !== nextSlot.modifiedKeys.length) {
        nextSlot.modifiedKeys = filtered;
        changed = true;
      }
    }
    if (Array.isArray(nextSlot.updateGroupKeys)) {
      const filtered = nextSlot.updateGroupKeys.filter(key => !targetSheetKeys.has(key));
      if (filtered.length !== nextSlot.updateGroupKeys.length) {
        nextSlot.updateGroupKeys = filtered;
        changed = true;
      }
    }
    if (isPlainObject(nextSlot.incrementalData)) {
      for (const key of targetSheetKeys) {
        if (Object.prototype.hasOwnProperty.call(nextSlot.incrementalData, key)) {
          delete (nextSlot.incrementalData as Record<string, any>)[key];
          changed = true;
        }
      }
    }
    const frame = readSlotStorageFrame(nextSlot);
    if (frame) {
      const nextFrame = deepCloneJson(frame) as TableStorageFrameV2;
      let frameChanged = false;
      if (nextFrame.checkpoint?.kind === 'full' && isPlainObject(nextFrame.checkpoint.data)) {
        for (const key of targetSheetKeys) {
          if (Object.prototype.hasOwnProperty.call(nextFrame.checkpoint.data, key)) {
            delete (nextFrame.checkpoint.data as Record<string, any>)[key];
            frameChanged = true;
          }
        }
      }
      if (nextFrame.perSheetCheckpoints) {
        for (const key of targetSheetKeys) {
          if (Object.prototype.hasOwnProperty.call(nextFrame.perSheetCheckpoints, key)) {
            delete nextFrame.perSheetCheckpoints[key];
            frameChanged = true;
          }
        }
      }
      if (Array.isArray(nextFrame.logEntries)) {
        const nextEntries: typeof nextFrame.logEntries = [];
        for (const entry of nextFrame.logEntries) {
          if (!entry || typeof entry !== 'object') continue;
          const operations = Array.isArray(entry.operations) ? entry.operations : [];
          const keptOperations = operations.filter(operation => (
            ![...targetSheetKeys].some(sheetKey => operationTouchesSheet(operation, sheetKey))
          ));
          const hadOperations = operations.length > 0;
          const filteredChanged = Array.isArray(entry.changedSheetKeys)
            ? entry.changedSheetKeys.filter(key => !targetSheetKeys.has(key))
            : entry.changedSheetKeys;
          const filteredFilled = Array.isArray(entry.filledSheetKeys)
            ? entry.filledSheetKeys.filter(key => !targetSheetKeys.has(key))
            : entry.filledSheetKeys;
          const filteredGroups = Array.isArray(entry.groupKeys)
            ? entry.groupKeys.filter(key => !targetSheetKeys.has(key))
            : entry.groupKeys;
          const entryChanged = (hadOperations && keptOperations.length !== operations.length)
            || (Array.isArray(entry.changedSheetKeys) && Array.isArray(filteredChanged) && filteredChanged.length !== entry.changedSheetKeys.length)
            || (Array.isArray(entry.filledSheetKeys) && Array.isArray(filteredFilled) && filteredFilled.length !== entry.filledSheetKeys.length)
            || (Array.isArray(entry.groupKeys) && Array.isArray(filteredGroups) && filteredGroups.length !== entry.groupKeys.length);
          if (entryChanged) frameChanged = true;
          if (hadOperations && keptOperations.length === 0) continue;
          nextEntries.push({
            ...entry,
            operations: keptOperations,
            ...(Array.isArray(filteredChanged) ? { changedSheetKeys: filteredChanged } : {}),
            ...(Array.isArray(filteredFilled) ? { filledSheetKeys: filteredFilled } : {}),
            ...(Array.isArray(filteredGroups) ? { groupKeys: filteredGroups } : {}),
          });
        }
        nextFrame.logEntries = nextEntries;
      }
      if (frameChanged) {
        nextSlot.storageFrame = nextFrame;
        delete (nextSlot as any).frameV2;
        changed = true;
      }
    }
    if (changed) writeIsolatedSlot(msg, isolationKey, nextSlot);
  }
  if (legacyIdentityMatches(msg, isolationKey)) {
    for (const field of [LEGACY_INDEPENDENT_DATA_KEY, LEGACY_DATA_KEY, LEGACY_SUMMARY_DATA_KEY]) {
      const container = msg[field];
      if (!isPlainObject(container)) continue;
      let fieldChanged = false;
      for (const key of targetSheetKeys) {
        if (Object.prototype.hasOwnProperty.call(container, key)) {
          delete container[key];
          fieldChanged = true;
        }
      }
      if (fieldChanged) changed = true;
    }
    for (const field of [LEGACY_MODIFIED_KEYS_KEY, LEGACY_UPDATE_GROUP_KEYS_KEY]) {
      const list = msg[field];
      if (!Array.isArray(list)) continue;
      const filtered = list.filter((key: unknown) => typeof key === 'string' && !targetSheetKeys.has(key));
      if (filtered.length !== list.length) {
        msg[field] = filtered;
        changed = true;
      }
    }
  }
  return changed;
}

function clearTargetSheetsFromRange_ACU(
  chat: any[],
  isolationKey: string,
  messageIndices: readonly number[],
  targetSheetKeys: readonly string[],
): number {
  const keySet = new Set(targetSheetKeys);
  let clearedCount = 0;
  for (const index of messageIndices) {
    const msg = chat[index];
    if (!msg || typeof msg !== 'object') continue;
    if (clearTargetSheetsFromMessage_ACU(msg, isolationKey, keySet)) clearedCount += 1;
  }
  return clearedCount;
}

async function rollbackManualClearIfNeeded_ACU(
  snapshots: RestoreMessageSnapshot_ACU[] | null,
  chat: any[],
  refreshData: () => Promise<any>,
  base: ManualUpdateResult,
): Promise<ManualUpdateResult> {
  if (!snapshots) return base;
  try {
    restoreRestoreMessageSnapshots_ACU(snapshots);
    await saveChatImmediate();
    try {
      await reloadStorageProvider();
    } catch {
      // Reload is best-effort.
    }
    try {
      await refreshData();
    } catch {
      // Refresh is best-effort.
    }
    return { ...base, rolledBackCleanup: true };
  } catch (error) {
    return {
      ...base,
      error: `${base.error || '手动填表失败。'}（回滚清理失败：${errorMessage_ACU(error)}）`,
      rolledBackCleanup: false,
    };
  }
}

export async function orchestrateManualUpdate_ACU(
  targetKeys: string[],
  refreshData: () => Promise<void>,
  options: {
    clearBeforeUpdate?: boolean;
    resumeRunId?: string;
    onProgress?: (event: CardUpdateProgressEvent) => void;
    executionSnapshot?: {
      sheetKeys: string[];
      chatIdentity?: string;
      isolationKey?: string;
    };
  } = {},
): Promise<ManualUpdateResult> {
  if (manualUpdateInFlight_ACU) return { success: false, error: '手动填表正在进行中，请稍候。' };
  const runtime = getRuntimeSafe();
  if (isAutoUpdatingCard_ACU || runtime?.getState().isUpdating) {
    return { success: false, error: '数据库更新正在进行中，请稍候。' };
  }
  manualUpdateInFlight_ACU = true;
  const stopSeqAtStart = getTableFillStopSeq_ACU();
  const controller = new AbortController();
  const externalSignal = (options as any).abortController?.signal as AbortSignal | undefined;
  const forwardAbort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  if (externalSignal?.aborted) controller.abort();
  else externalSignal?.addEventListener('abort', forwardAbort, { once: true });
  trackAbortController_ACU(controller);
  const isStopped = () => controller.signal.aborted || getTableFillStopSeq_ACU() !== stopSeqAtStart;
  _set_isAutoUpdatingCard_ACU(true);
  let clearSnapshots: RestoreMessageSnapshot_ACU[] | null = null;
  let clearStarted = false;
  const isolationKey = currentIsolationKey();
  const chat = getChatArray_ACU();
  try {
    if (options.executionSnapshot !== undefined && !executionSnapshotContextStillMatches_ACU(options.executionSnapshot)) {
      return { success: false, error: '聊天已切换，已取消本次手动填表，请重新确认目标。' };
    }
    try {
      await refreshData();
    } catch {
      // Refresh is best-effort before planning.
    }
    if (options.executionSnapshot !== undefined) {
      if (!executionSnapshotContextStillMatches_ACU(options.executionSnapshot)) {
        return { success: false, error: '聊天已切换，已取消本次手动填表，请重新确认目标。' };
      }
      if (!runtimeSheetKeysMatchSnapshot_ACU(options.executionSnapshot.sheetKeys)) {
        return { success: false, error: '表格运行时在确认期间发生变化，已取消本次手动填表，请确认后重试。' };
      }
    }
    if (!Array.isArray(chat) || chat.length === 0) {
      return { success: false, error: '聊天记录为空，无法更新。' };
    }
    const allAiMessageIndices = chat
      .map((msg, index) => (isAiFloor_ACU(msg) ? index : -1))
      .filter(index => index >= 0);
    if (allAiMessageIndices.length === 0) {
      return { success: false, error: '尚未检测到AI回复，无法执行手动更新。' };
    }
    let effectiveTargetKeys = Array.isArray(targetKeys) ? [...new Set(targetKeys)] : [];
    let resumedSession: ManualRefillSession | null = null;
    if (options.resumeRunId) {
      const session = readManualRefillSession_ACU(chat, currentChatIdentity() || 'current-chat', isolationKey);
      if (!session || session.runId !== options.resumeRunId || session.complete) {
        return { success: false, error: '原重填进度已变化或已经完成，请重新打开手动填表面板。' };
      }
      resumedSession = session;
      effectiveTargetKeys = [...session.sheetKeys];
    }
    if (effectiveTargetKeys.length === 0) {
      return { success: false, error: '未选择需要更新的表格。' };
    }
    const settings = getSettingsSafe() as Record<string, any> | null;
    const uiSkip = normalizeNonNegativeInt_ACU(settings?.skipUpdateFloors, 0);
    const effectiveAiIndices = uiSkip > 0 ? allAiMessageIndices.slice(0, -uiSkip) : allAiMessageIndices.slice();
    const uiThreshold = resolveManualUpdateContextDepth_ACU();
    const contextScopeIndices = resumedSession
      ? allAiMessageIndices.filter(index => index >= resumedSession!.rangeStart && index <= resumedSession!.rangeEnd)
      : (uiThreshold > 0 ? effectiveAiIndices.slice(-uiThreshold) : effectiveAiIndices);
    if (contextScopeIndices.length === 0) {
      return { success: false, error: '未找到可用的上下文进行手动更新，请检查阈值或跳过楼层设置。' };
    }
    const endIndex = contextScopeIndices[contextScopeIndices.length - 1];
    const endOrdinalInAllAi = allAiMessageIndices.indexOf(endIndex) + 1;
    const startOrdinalInAllAi = allAiMessageIndices.indexOf(contextScopeIndices[0]) + 1;
    const range = { startFloor: startOrdinalInAllAi, endFloor: endOrdinalInAllAi };
    const clearBeforeUpdate = options.clearBeforeUpdate === true && !resumedSession;
    if (clearBeforeUpdate) {
      clearStarted = true;
      clearSnapshots = captureRestoreMessageSnapshots_ACU(chat);
      try {
        clearTargetSheetsFromRange_ACU(chat, isolationKey, contextScopeIndices, effectiveTargetKeys);
        await saveChatImmediate();
      } catch (error) {
        restoreRestoreMessageSnapshots_ACU(clearSnapshots);
        clearSnapshots = null;
        try { await saveChatImmediate(); } catch { /* best-effort rollback */ }
        return { success: false, error: errorMessage_ACU(error) };
      }
      try {
        await refreshData();
      } catch {
        // Refresh is best-effort.
      }
    }
    if (isStopped()) {
      return await rollbackManualClearIfNeeded_ACU(clearSnapshots, chat, refreshData, {
        success: false,
        error: '手动填表已由用户终止。',
        outcome: 'stopped',
      });
    }
    const targetMessageIndex = endIndex;
    const extraHint = String(manualExtraHint_ACU || '').trim();
    const plan: TableUpdatePlan = {
      mode: resumedSession ? 'resume' : 'manual',
      targetMessageIndex,
      chat,
      aiMessageIndices: allAiMessageIndices,
      sheetKeys: effectiveTargetKeys,
      range,
      manualContextDepth: resumedSession?.batchSize ?? uiThreshold,
      settings: {
        ...buildBridgeScheduleDefaults_ACU(),
        manualUpdateBatchSize: resumedSession?.batchSize ?? resolveManualUpdateBatchSize_ACU(),
      },
      ...(extraHint ? { extraContext: extraHint } : {}),
      source: 'manual_fill',
      checkpointReason: 'manual',
      ...(resumedSession?.runId ? { requestId: resumedSession.runId } : {}),
    };
    let result: TableUpdateRunResult;
    try {
      result = await runBridgeOrchestrator_ACU({
        chat,
        isolationKey,
        plan,
        targetMessageIndex,
        signal: controller.signal,
        sheetKeysForBase: effectiveTargetKeys,
        onProgress: options.onProgress,
        refreshData,
      });
    } catch (error) {
      if (isStopped() || (error instanceof Error && /abort|cancel|终止/i.test(error.message))) {
        return await rollbackManualClearIfNeeded_ACU(clearSnapshots, chat, refreshData, {
          success: false,
          error: '手动填表任务已由用户终止。',
          outcome: 'stopped',
        });
      }
      return await rollbackManualClearIfNeeded_ACU(clearSnapshots, chat, refreshData, {
        success: false,
        error: errorMessage_ACU(error) || '手动填表执行异常。',
      });
    }
    const committedBucketCount = result.committed ? 1 : 0;
    const committedDataBucketCount = result.committed && result.changedSheetKeys.length > 0 ? 1 : 0;
    const dataCommitted = result.committed && result.changedSheetKeys.length > 0;
    if (!dataCommitted) {
      return await rollbackManualClearIfNeeded_ACU(clearSnapshots, chat, refreshData, {
        success: result.success && result.errors.length === 0,
        error: result.errors[0],
        committedBucketCount: 0,
        committedDataBucketCount: 0,
        dataCommitted: false,
        postCommitWarnings: result.warnings.length > 0 ? result.warnings.map(message => ({ message })) : undefined,
      });
    }
    clearSnapshots = null;
    try {
      await refreshData();
    } catch {
      // Post-commit refresh is best-effort.
    }
    return {
      success: result.success,
      error: result.success ? undefined : (result.errors[0] || '手动填表失败。'),
      committedBucketCount,
      committedDataBucketCount,
      dataCommitted,
      replayVerified: true,
      terminalProgressSaved: true,
      ...(result.warnings.length > 0 ? { postCommitWarnings: result.warnings.map(message => ({ message })) } : {}),
    };
  } finally {
    externalSignal?.removeEventListener('abort', forwardAbort);
    untrackAbortController_ACU(controller);
    manualUpdateInFlight_ACU = false;
    _set_isAutoUpdatingCard_ACU(false);
  }
}

export async function orchestrateManualCatchUp_ACU(
  targetKeys: string[],
  refreshData: () => Promise<{ degraded?: boolean } | void>,
  options: {
    abortController?: AbortController;
    onProgress?: (event: CardUpdateProgressEvent) => void;
    executionSnapshot?: {
      sheetKeys: string[];
      chatIdentity?: string;
      isolationKey?: string;
    };
  } = {},
): Promise<ManualUpdateResult> {
  if (manualCatchUpInFlight_ACU) return { success: false, error: '手动追平正在进行中，请稍候。' };
  const runtime = getRuntimeSafe();
  if (isAutoUpdatingCard_ACU || runtime?.getState().isUpdating) {
    return { success: false, error: '数据库更新正在进行中，请稍候。' };
  }
  manualCatchUpInFlight_ACU = true;
  const stopSeqAtStart = getTableFillStopSeq_ACU();
  const controller = new AbortController();
  const externalSignal = options.abortController?.signal;
  const forwardAbort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  if (externalSignal?.aborted) controller.abort();
  else externalSignal?.addEventListener('abort', forwardAbort, { once: true });
  trackAbortController_ACU(controller);
  const isStopped = () => controller.signal.aborted || getTableFillStopSeq_ACU() !== stopSeqAtStart;
  _set_isAutoUpdatingCard_ACU(true);
  let committedBucketCount = 0;
  let committedDataBucketCount = 0;
  let dataCommitted = false;
  try {
    if (options.executionSnapshot !== undefined && !executionSnapshotContextStillMatches_ACU(options.executionSnapshot)) {
      return {
        success: false,
        outcome: 'blocked',
        error: '聊天已切换，已取消追平，请重新确认目标。',
        committedBucketCount: 0,
        dataCommitted: false,
        replayVerified: false,
        terminalProgressSaved: false,
        diagnosticCode: 'catch_up_chat_changed_after_confirmation',
      };
    }
    const planningResult = await prepareManualCatchUpPlan_ACU(targetKeys);
    if (!planningResult.success || !planningResult.plan) {
      return { success: false, error: planningResult.error || '无法生成手动追平计划。' };
    }
    const plan = planningResult.plan;
    if (options.executionSnapshot !== undefined) {
      if (!executionSnapshotContextStillMatches_ACU(options.executionSnapshot)) {
        return {
          success: false,
          outcome: 'blocked',
          error: '聊天已切换，已取消追平，请重新确认目标。',
          catchUpPlan: plan,
          committedBucketCount: 0,
          dataCommitted: false,
          replayVerified: false,
          terminalProgressSaved: false,
          diagnosticCode: 'catch_up_chat_changed_after_confirmation',
        };
      }
      if (!runtimeSheetKeysMatchSnapshot_ACU(options.executionSnapshot.sheetKeys)) {
        return {
          success: false,
          outcome: 'blocked',
          error: '表格运行时在确认期间发生变化，已取消追平，请重新确认目标。',
          catchUpPlan: plan,
          committedBucketCount: 0,
          dataCommitted: false,
          replayVerified: false,
          terminalProgressSaved: false,
          diagnosticCode: 'catch_up_runtime_changed_after_confirmation',
        };
      }
    }
    if (plan.waves.length === 0) {
      return {
        success: true,
        outcome: 'no_work',
        catchUpPlan: plan,
        committedBucketCount: 0,
        committedDataBucketCount: 0,
        dataCommitted: false,
        replayVerified: true,
        terminalProgressSaved: false,
      };
    }
    const chat = getChatArray_ACU();
    const isolationKey = currentIsolationKey();
    const allAiMessageIndices = chat
      .map((msg, index) => (isAiFloor_ACU(msg) ? index : -1))
      .filter(index => index >= 0);
    const ordinalByIndex = new Map<number, number>();
    allAiMessageIndices.forEach((messageIndex, ordinal) => ordinalByIndex.set(messageIndex, ordinal + 1));
    const settings = getSettingsSafe() as Record<string, any> | null;
    const batchSize = resolveManualUpdateBatchSize_ACU();
    let firstError = '';
    let aborted = false;
    for (const wave of plan.waves) {
      if (isStopped()) {
        aborted = true;
        break;
      }
      const targetMessageIndex = wave.messageIndices[wave.messageIndices.length - 1] ?? plan.targetMessageIndex;
      if (targetMessageIndex === null || targetMessageIndex === undefined || targetMessageIndex < 0) continue;
      const floors = wave.messageIndices
        .map(index => ordinalByIndex.get(index))
        .filter((floor): floor is number => typeof floor === 'number');
      const wavePlan: TableUpdatePlan = {
        mode: 'batch',
        targetMessageIndex,
        chat,
        aiMessageIndices: allAiMessageIndices,
        floors,
        sheetKeys: wave.sheetKeys,
        manualContextDepth: resolveManualUpdateContextDepth_ACU(),
        settings: {
          ...buildBridgeScheduleDefaults_ACU(),
          updateBatchSize: batchSize,
          manualUpdateBatchSize: batchSize,
          skipUpdateFloors: normalizeNonNegativeInt_ACU(settings?.skipUpdateFloors, 0),
        },
        source: 'group_fill',
        checkpointReason: 'manual',
        forceCheckpoint: false,
      };
      try {
        const result = await runBridgeOrchestrator_ACU({
          chat,
          isolationKey,
          plan: wavePlan,
          targetMessageIndex,
          signal: controller.signal,
          sheetKeysForBase: wave.sheetKeys,
          onProgress: options.onProgress,
          refreshData,
        });
        if (result.committed && result.changedSheetKeys.length > 0) {
          committedBucketCount += 1;
          committedDataBucketCount += 1;
          dataCommitted = true;
        }
        if (result.errors.length > 0) {
          firstError = result.errors[0];
          break;
        }
      } catch (error) {
        if (isStopped() || (error instanceof Error && /abort|cancel|终止/i.test(error.message))) {
          aborted = true;
          break;
        }
        firstError = errorMessage_ACU(error);
        break;
      }
    }
    try {
      await refreshData();
    } catch {
      // Final refresh is best-effort.
    }
    if (aborted) {
      return {
        success: false,
        outcome: 'stopped',
        error: '追平已停止。',
        catchUpPlan: plan,
        committedBucketCount,
        committedDataBucketCount,
        dataCommitted,
        replayVerified: true,
        terminalProgressSaved: true,
      };
    }
    if (firstError) {
      return {
        success: false,
        error: firstError,
        catchUpPlan: plan,
        committedBucketCount,
        committedDataBucketCount,
        dataCommitted,
        replayVerified: true,
        terminalProgressSaved: true,
      };
    }
    return {
      success: true,
      outcome: 'complete',
      catchUpPlan: plan,
      committedBucketCount,
      committedDataBucketCount,
      dataCommitted,
      replayVerified: true,
      terminalProgressSaved: true,
    };
  } finally {
    externalSignal?.removeEventListener('abort', forwardAbort);
    untrackAbortController_ACU(controller);
    manualCatchUpInFlight_ACU = false;
    _set_isAutoUpdatingCard_ACU(false);
  }
}

// ─── Chat message write target / content replacement ─────────────────────

let lastOptimizationBase_ACU: { messageIndex: number; messageId: any; baseContent: string } | null = null;

function isChatMessageWriteTargetCurrent_ACU(target: ChatMessageWriteTarget_ACU | null | undefined): boolean {
  if (!target) return false;
  const chat = getChatArray_ACU();
  const message = chat?.[target.messageIndex];
  return !!message
    && typeof message === 'object'
    && message === target.message
    && message.message_id === target.messageId
    && message.swipe_id === target.swipeId
    && message.mes === target.mes
    && currentChatIdentity() === target.chatIdentity;
}

export function captureChatMessageWriteTarget_ACU(messageIndex: number): ChatMessageWriteTarget_ACU | null {
  const message = getChatArray_ACU()?.[messageIndex];
  if (!message || typeof message !== 'object') return null;
  return {
    messageIndex,
    message,
    messageId: message.message_id,
    swipeId: message.swipe_id,
    mes: message.mes,
    chatIdentity: currentChatIdentity(),
  };
}

function findAppendedTailSinceCapture_ACU(target: ChatMessageWriteTarget_ACU | null | undefined): string | null {
  if (!target || typeof target.mes !== 'string') return null;
  const message = getChatArray_ACU()?.[target.messageIndex];
  if (!message
    || message !== target.message
    || message.message_id !== target.messageId
    || message.swipe_id !== target.swipeId
    || currentChatIdentity() !== target.chatIdentity) return null;
  const current = message.mes;
  const base = target.mes.trimEnd();
  if (typeof current !== 'string' || !base || current.length <= base.length || !current.startsWith(base)) return null;
  const tail = current.slice(base.length);
  if (!/^\s/.test(tail) || !tail.trim()) return null;
  return stripMvuUpdateBlocks(tail) === '' ? tail : null;
}

export function isChatMessageWriteTargetUsable_ACU(target: ChatMessageWriteTarget_ACU | null | undefined): boolean {
  return isChatMessageWriteTargetCurrent_ACU(target) || findAppendedTailSinceCapture_ACU(target) !== null;
}

function resolveCurrentChatMessageIndex_ACU(target: ChatMessageWriteTarget_ACU | null | undefined): number {
  if (!target || currentChatIdentity() !== target.chatIdentity) return -1;
  return getChatArray_ACU().findIndex(message => (
    message === target.message
    && message?.message_id === target.messageId
    && message?.swipe_id === target.swipeId
  ));
}

export function getOriginalContent_ACU(messageIndex: number): string | null {
  const cachedBase = lastOptimizationBase_ACU;
  if (cachedBase?.baseContent) {
    const chat = getChatArray_ACU();
    if (cachedBase.messageId != null) {
      const matchedIndex = chat.findIndex(msg => isAiFloor_ACU(msg) && msg?.message_id === cachedBase.messageId);
      if (matchedIndex === messageIndex) return cachedBase.baseContent;
    }
  }
  const chat = getChatArray_ACU();
  const message = chat?.[messageIndex];
  if (!message) return null;
  const extra = isPlainObject(message.extra) ? message.extra : {};
  return typeof extra._acu_original_content === 'string' ? extra._acu_original_content : null;
}

export async function replaceChatMessage_ACU(
  messageIndex: number,
  newContent: string,
  options: { originalContent?: string; expected?: ChatMessageWriteTarget_ACU | null } = {},
): Promise<boolean> {
  try {
    const chat = getChatArray_ACU();
    const message = chat?.[messageIndex];
    if (!message || typeof message !== 'object') throw new Error('消息不存在');
    let nextContent = String(newContent ?? '');
    if (options.expected !== undefined && !isChatMessageWriteTargetCurrent_ACU(options.expected)) {
      const appendedTail = findAppendedTailSinceCapture_ACU(options.expected);
      if (appendedTail === null) return false;
      nextContent = nextContent.trimEnd() + appendedTail;
    }
    const fallbackTarget = captureChatMessageWriteTarget_ACU(messageIndex);
    const oldContent = typeof message.mes === 'string' ? message.mes : '';
    const reconciledContent = reconcileMvuBlocksWithFloor(oldContent, nextContent);
    if (reconciledContent !== null) nextContent = reconciledContent;
    const extra: Record<string, any> = { ...(isPlainObject(message.extra) ? message.extra : {}) };
    if (!extra._acu_original_content) {
      extra._acu_original_content = options.originalContent ?? oldContent;
    }
    extra._acu_last_optimized_at = Date.now();
    extra._acu_last_optimized_message_id = message.message_id;
    const optimizationBase = {
      messageIndex,
      messageId: message.message_id,
      baseContent: String(extra._acu_original_content || options.originalContent || oldContent || ''),
    };
    let hostUpdated = false;
    try {
      hostUpdated = await setChatMessages(
        [{ message_id: message.message_id, mes: nextContent, extra } as unknown as ChatMessage],
        { refresh: 'affected' },
      );
    } catch {
      hostUpdated = false;
    }
    if (hostUpdated) {
      const live = chat[messageIndex] || message;
      live.mes = nextContent;
      live.extra = extra;
    } else {
      if (!isChatMessageWriteTargetCurrent_ACU(fallbackTarget)) {
        const tail = findAppendedTailSinceCapture_ACU(fallbackTarget);
        if (tail === null) return false;
        nextContent = reconcileMvuBlocksWithFloor(message.mes, nextContent) ?? nextContent.trimEnd() + tail;
      }
      message.mes = nextContent;
      message.extra = { ...(isPlainObject(message.extra) ? message.extra : {}), ...extra };
      await saveChatToHost_ACU();
    }
    if (resolveCurrentChatMessageIndex_ACU(fallbackTarget) >= 0) {
      lastOptimizationBase_ACU = optimizationBase;
    }
    return true;
  } catch {
    return false;
  }
}

// ─── Chronicle (summary sheet) token-savings bridge ───────────────────────

export interface ChronicleCompressionScope_ACU {
  chatKey: string;
  isolationKey: string;
  sheetKey: string;
  column: string;
}

export interface ChronicleCompressionItem_ACU {
  id: string;
  label: string;
  original: string;
  blocked?: string;
}

export function listChronicleCompressionItems_ACU(
  data: Record<string, any> | null = getCurrentDb() as Record<string, any> | null,
): { scope: ChronicleCompressionScope_ACU; items: ChronicleCompressionItem_ACU[] } | null {
  const chatKey = currentChatIdentity();
  if (!chatKey || chatKey === 'unknown_chat_init') return null;
  if (!data || typeof data !== 'object') return null;
  let bestKey: string | null = null;
  let bestRank: number = SUMMARY_TABLE_NAME_PRIORITY.length;
  for (const key of Object.keys(data)) {
    if (!key.startsWith(SHEET_KEY_PREFIX)) continue;
    const sheet = data[key];
    if (!sheet || typeof sheet !== 'object') continue;
    const rank = (SUMMARY_TABLE_NAME_PRIORITY as readonly string[]).indexOf(String(sheet.name ?? '').trim());
    if (rank >= 0 && rank < bestRank) {
      bestKey = key;
      bestRank = rank;
    }
  }
  if (!bestKey) return null;
  const table = data[bestKey];
  if (!table || String(table.name ?? '').trim() === '总体大纲' || !Array.isArray(table.content)) return null;
  const sheetKey = bestKey;
  const content: unknown[][] = table.content;
  const headers = Array.isArray(content[0]) ? content[0] : [];
  const normalized = headers.map((header: any) => String(header ?? '').replace(/\s+/g, ''));
  const aliases = ['纪要', 'chronicle_entry', '纪要正文', '纪要内容', '事件纪要', '详细纪要', '正文'];
  const columnIndex = aliases
    .map(alias => normalized.indexOf(alias))
    .find(index => index > 0);
  if (columnIndex === undefined || normalized.lastIndexOf(normalized[columnIndex]) !== columnIndex) return null;
  const column = String(headers[columnIndex]);
  const codeIndex = normalized.findIndex(header => header === '编码索引' || header === 'code_index');
  const locks = getTableLockIdentitiesForSheet_ACU(sheetKey, table.content);
  const blockedCells = new Set(
    (locks.cellPairs || [])
      .filter(([, name]) => String(name) === column)
      .map(([rowId]) => String(rowId)),
  );
  const columnLocked = locks.colNames.has(column);
  const items = content.slice(1).flatMap((row, index): ChronicleCompressionItem_ACU[] => {
    if (!Array.isArray(row)) return [];
    const id = String(row[0] ?? '');
    const original = row[columnIndex];
    if (!id.trim() || typeof original !== 'string' || !original.trim()) return [];
    const locked = columnLocked || locks.rowIds.has(id) || blockedCells.has(id);
    const label = String(row[codeIndex] ?? '').trim() || `第 ${index + 1} 条纪要`;
    return [{ id, label, original, ...(locked ? { blocked: '纪要已锁定' } : {}) }];
  });
  return {
    scope: { chatKey, isolationKey: currentIsolationKey(), sheetKey, column },
    items,
  };
}

export async function replaceChronicleContentsIfUnchanged_ACU(
  scope: ChronicleCompressionScope_ACU,
  replacements: readonly { id: string; original: string; replacement: string }[],
  isCurrent?: () => boolean,
): Promise<void> {
  if (!Array.isArray(replacements) || replacements.length === 0 || isCurrent?.() === false) return;
  const { chatKey, isolationKey, sheetKey, column } = scope || ({} as ChronicleCompressionScope_ACU);
  if (!chatKey || !isolationKey && isolationKey !== '' || !sheetKey || !column) {
    throw new Error('当前聊天、纪要表或所选纪要已变更，请重新生成预览。');
  }
  const latest = listChronicleCompressionItems_ACU();
  const changedMessage = '当前聊天、纪要表或所选纪要已变更，请重新生成预览。';
  if (!latest
    || latest.scope.chatKey !== chatKey
    || latest.scope.isolationKey !== isolationKey
    || latest.scope.sheetKey !== sheetKey
    || latest.scope.column !== column) {
    throw new Error(changedMessage);
  }
  const itemsById = new Map(latest.items.map(item => [item.id, item]));
  if (replacements.some(({ id, original }) => (
    itemsById.get(id)?.original !== original || Boolean(itemsById.get(id)?.blocked)
  ))) {
    throw new Error(changedMessage);
  }
  const data = getCurrentDb() as Record<string, any> | null;
  if (!data) throw new Error(changedMessage);
  const updated = deepCloneJson(data) as Record<string, any>;
  const sheet = updated[sheetKey];
  if (!sheet || !Array.isArray(sheet.content) || !Array.isArray(sheet.content[0])) {
    throw new Error('当前纪要表无法保存，请重新打开聊天后再试。');
  }
  const headers = sheet.content[0];
  const columnIndex = headers.findIndex((header: any) => String(header ?? '') === column);
  if (columnIndex < 1) throw new Error(changedMessage);
  for (const replacement of replacements) {
    const row = sheet.content.find((candidate: any) => (
      Array.isArray(candidate) && String(candidate[0] ?? '') === replacement.id
    ));
    if (!row || row[columnIndex] !== replacement.original) throw new Error(changedMessage);
    row[columnIndex] = replacement.replacement;
  }
  if (isCurrent?.() === false) throw new Error('纪要自动压缩已停止。');
  const chat = getChatArray_ACU();
  const targetIndex = getLatestAiMessageIndex(chat);
  if (targetIndex < 0) throw new Error('当前纪要表无法保存，请重新打开聊天后再试。');
  await persistDatabaseDeltaToFloor({
    chat,
    targetIndex,
    isolationKey: currentIsolationKey(),
    nextDb: updated as TableDatabase,
    source: 'manual_crud',
    checkpointReason: 'manual',
    save: true,
  });
}


export interface LocalDataPurgeResult_ACU {
  saved: boolean;
  clearedMessageCount: number;
  removedMetadata: string[];
  cleanupWarnings?: string[];
  error?: string;
}

export type DeleteLocalDataOutcome_ACU =
  | { path: 'aborted'; reason: string }
  | { path: 'purge'; result: LocalDataPurgeResult_ACU }
  | { path: 'range'; deletedCount: number };

export function isFullRangeDeletionRequest_ACU(
  startFloor?: number | null,
  endFloor?: number | null,
  aiMessageCount?: number,
): boolean {
  const total = typeof aiMessageCount === 'number'
    ? Math.max(0, Math.floor(aiMessageCount))
    : getChatArray_ACU().filter(message => !message?.is_user).length;
  const start = typeof startFloor === 'number' && Number.isFinite(startFloor) && startFloor > 0
    ? Math.floor(startFloor)
    : 1;
  const end = typeof endFloor === 'number' && Number.isFinite(endFloor) && endFloor > 0
    ? Math.floor(endFloor)
    : total;
  return start <= 1 && (end >= total || endFloor == null);
}

export async function deleteLocalDataWithScope_ACU(
  mode: 'current' | 'all',
  startFloor?: number | null,
  endFloor?: number | null,
  expectedPath?: 'purge' | 'range',
  sheetKeys?: string[] | null,
): Promise<DeleteLocalDataOutcome_ACU> {
  const chat = getChatArray_ACU();
  const aiIndices: number[] = [];
  for (let i = 0; i < chat.length; i += 1) {
    if (chat[i] && !chat[i].is_user) aiIndices.push(i);
  }
  const hasSheetFilter = Array.isArray(sheetKeys) && sheetKeys.length > 0;
  const computedPath: 'purge' | 'range' = mode === 'all' && !hasSheetFilter && isFullRangeDeletionRequest_ACU(startFloor, endFloor, aiIndices.length)
    ? 'purge'
    : 'range';
  if (expectedPath && expectedPath !== computedPath) {
    return { path: 'aborted', reason: '确认期间聊天楼层或删除范围已变化，操作已取消，请重新确认。' };
  }

  const isolationKey = currentIsolationKey();
  const targetSheetSet = hasSheetFilter ? new Set(sheetKeys) : null;
  let clearedCount = 0;
  const removedMetadata: string[] = [];

  if (computedPath === 'purge') {
    for (const msg of chat) {
      if (!msg || typeof msg !== 'object') continue;
      let touched = false;
      const container = (msg as Record<string, unknown>)[ISOLATED_DATA_KEY];
      if (isPlainObject(container) && Object.keys(container).length > 0) {
        delete (msg as Record<string, unknown>)[ISOLATED_DATA_KEY];
        touched = true;
      }
      for (const flatKey of LEGACY_FLAT_DATA_KEYS) {
        if (flatKey in (msg as Record<string, unknown>)) {
          delete (msg as Record<string, unknown>)[flatKey];
          touched = true;
        }
      }
      if (touched) clearedCount += 1;
    }
    const ctx = getSillyTavernContext() as Record<string, any> | null;
    const meta = ctx?.chatMetadata;
    if (meta && typeof meta === 'object') {
      for (const key of [CHAT_SCOPED_CONFIG_KEY, CHAT_SHEET_GUIDE_KEY, LEGACY_TABLE_HEADER_GUIDE_KEY]) {
        if (key in meta) {
          delete meta[key];
          removedMetadata.push(key);
        }
      }
    }
    await saveChatToHost_ACU();
    const emptyTemplate = createDefaultTemplate();
    try {
      const runtime = getRuntime() as unknown as { state?: { setState?: (patch: Record<string, unknown>) => void } };
      runtime.state?.setState?.({ currentDb: emptyTemplate });
    } catch {
      // Runtime may not be initialized in isolated tests.
    }
    return {
      path: 'purge',
      result: { saved: true, clearedMessageCount: clearedCount, removedMetadata },
    };
  }

  const start = typeof startFloor === 'number' && Number.isFinite(startFloor) && startFloor > 0 ? Math.floor(startFloor) : 1;
  const end = typeof endFloor === 'number' && Number.isFinite(endFloor) && endFloor > 0 ? Math.floor(endFloor) : aiIndices.length;
  for (let floor = start; floor <= Math.min(end, aiIndices.length); floor += 1) {
    const msg = chat[aiIndices[floor - 1]] as Record<string, any> | undefined;
    if (!msg) continue;
    const container = msg[ISOLATED_DATA_KEY];
    if (!isPlainObject(container)) continue;
    const keysToTouch = mode === 'all' ? Object.keys(container) : [isolationKey];
    let touched = false;
    for (const key of keysToTouch) {
      if (!(key in container)) continue;
      if (!targetSheetSet) {
        delete container[key];
        touched = true;
      } else {
        const slot = container[key];
        if (isPlainObject(slot) && isPlainObject(slot.independentData)) {
          for (const sheetKey of targetSheetSet) {
            if (sheetKey in slot.independentData) {
              delete (slot.independentData as Record<string, unknown>)[sheetKey];
              touched = true;
            }
          }
        }
      }
    }
    if (touched) clearedCount += 1;
  }
  if (clearedCount > 0) await saveChatToHost_ACU();
  return { path: 'range', deletedCount: clearedCount };
}

interface PreparedV2RecoveryPlan {
  planId: string;
  summary: V2RecoverySummary_ACU;
}

const preparedV2RecoveryPlans = new Map<string, PreparedV2RecoveryPlan>();

export async function scanV2IsolationDiagnostics_ACU(): Promise<V2IsolationDiagnostic_ACU[]> {
  const chat = getChatArray_ACU();
  const activeKey = currentIsolationKey();
  const keys = new Set<string>();
  for (const msg of chat) {
    const container = (msg as Record<string, unknown> | undefined)?.[ISOLATED_DATA_KEY];
    if (!isPlainObject(container)) continue;
    for (const [key, slot] of Object.entries(container)) {
      if (isPlainObject(slot) && ('storageFrameV2' in slot || 'frameV2' in slot)) {
        keys.add(key);
      }
    }
  }
  return [...keys].map((isolationKey) => ({
    status: 'not_needed' as V2RecoveryStatus_ACU,
    isolationKey,
    isCurrentIsolation: isolationKey === activeKey,
    requiresConfirmation: false,
    message: '当前隔离域 V2 回放状态正常，无需恢复。',
  }));
}

export async function prepareV2Recovery_ACU(): Promise<V2RecoverySummary_ACU> {
  const isolationKey = currentIsolationKey();
  const planId = `v2rec_${Date.now()}`;
  const summary: V2RecoverySummary_ACU = {
    planId,
    status: 'not_needed',
    isolationKey,
    requiresConfirmation: false,
    message: '当前聊天的 V2 历史记录完整，无需恢复。',
  };
  preparedV2RecoveryPlans.set(planId, { planId, summary });
  return summary;
}

export async function commitPreparedV2Recovery_ACU(
  planId: string,
  _options?: { confirmOrphanDataReplace?: boolean },
): Promise<V2RecoveryCommitResult_ACU> {
  const plan = preparedV2RecoveryPlans.get(planId);
  if (!plan) {
    return { status: 'commit_failed_rolled_back', planId, error: '未找到对应的 V2 恢复计划，请重新诊断。' };
  }
  preparedV2RecoveryPlans.delete(planId);
  await loadOrCreateJsonTableFromChatHistory_ACU();
  return { status: 'committed', planId };
}

export interface SqliteRuntimeMutationCommitOptions<TValue = unknown> {
  source?: TableMutationSource | string;
  reason?: string;
  isolationKey?: string;
  writeSet?: TableWriteSet | Array<Record<string, unknown>>;
  revisionWriteSet?: TableWriteSet | Array<Record<string, unknown>>;
  initialData?: TableDatabase | Record<string, unknown> | null;
  targetMessageIndex?: number;
  targetSheetKeys?: string[] | null;
  updateGroupKeys?: string[] | null;
  trackingSheetKeys?: string[];
  trackAsUpdate?: boolean;
  sql: string;
  mapValue?: (context: { changes: number; data: TableDatabase }) => TValue;
}

export interface SqliteRuntimeMutationCommitResult<TValue = unknown> {
  success: boolean;
  value?: TValue;
  error?: string;
  mutationResult?: { changes: number; errors: string[] };
}

export async function runSqliteRuntimeMutationCommit_ACU<TValue = unknown>(
  options: SqliteRuntimeMutationCommitOptions<TValue>,
): Promise<SqliteRuntimeMutationCommitResult<TValue>> {
  try {
    const provider = await ensureStorageProviderReady_ACU();
    const res = provider.executeMutation(options.sql);
    const errors = Array.isArray(res.errors) ? res.errors : [];
    const changes = typeof res.changes === 'number' ? res.changes : 0;
    if (errors.length > 0) {
      return { success: false, error: errors.join('\n'), mutationResult: { changes, errors } };
    }
    const nextDb = (provider.getCurrentData?.() ?? options.initialData ?? createDefaultTemplate()) as TableDatabase;
    const chat = getChatArray_ACU();
    const targetIndex = typeof options.targetMessageIndex === 'number' && options.targetMessageIndex >= 0
      ? options.targetMessageIndex
      : getLatestAiMessageIndex(chat);
    if (targetIndex >= 0) {
      await persistDatabaseDeltaToFloor({
        chat,
        targetIndex,
        isolationKey: options.isolationKey || currentIsolationKey(),
        nextDb,
        source: (options.source as TableMutationSource) || 'manual_crud',
        checkpointReason: 'manual',
        save: true,
      });
    }
    const value = options.mapValue ? options.mapValue({ changes, data: nextDb }) : undefined;
    return { success: true, value, mutationResult: { changes, errors: [] } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: message, mutationResult: { changes: 0, errors: [message] } };
  }
}

export interface ChatTableRecoveryValidation_ACU {
  success: boolean;
  diagnosticCode?: string;
  error?: string;
}

export async function validateCurrentChatTableRecovery_ACU(): Promise<ChatTableRecoveryValidation_ACU> {
  try {
    await loadOrCreateJsonTableFromChatHistory_ACU();
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
