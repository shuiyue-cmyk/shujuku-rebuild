import { getChatArray_ACU, saveChatToHostStrict_ACU } from '../../data/gateways/chat-gateway';
import type { IsolationConfig_ACU } from '../../data/models/chat-message-data';
import { cloneIsolatedData_ACU, isLegacyMatchForIsolation_ACU, readIsolatedTagData_ACU, readLegacyIndependentData_ACU, readLegacyStandardData_ACU, readLegacySummaryData_ACU, readModifiedKeys_ACU, readUpdateGroupKeys_ACU, writeMessageIdentity_ACU } from '../../data/repositories/chat-message-data-repo';
import { currentChatFileIdentifier_ACU, getCurrentIsolationKey_ACU } from '../runtime/state-manager';
import type { TableDataObject_ACU } from '../../shared/models/table-data';
import { validateMigrationProvenanceV1_ACU } from '../../shared/canonical-checkpoint-validator';
import { resolveHistoricalSheetKeyMigrations_ACU } from '../../shared/sql-read-resolver';
import { canonicalizeDisplayName_ACU } from '../../shared/sheet-identity';
import { deepClone_ACU, logDebug_ACU, logWarn_ACU } from '../../shared/utils';
import { hasV2TableHistoryEvidence_ACU, isV2TagData_ACU, resolveTableStorageStrategy_ACU } from './storage-strategy-resolver';
import type { MixedStorageDecisionBackupV1_ACU, TableCheckpointScheduleSummaryV2_ACU, TableMigrationAuditBackupV1_ACU, TableMigrationProvenanceV1_ACU, TableStorageFrameV2_ACU } from './storage-frame-v2-types';
import { commitMixedStorageDecision_ACU } from './mixed-storage-commit';
import { evaluateMixedStorageDecision_ACU, type MixedStorageDecision_ACU } from './mixed-storage-decision';
import { collectV2SheetKeyEvidenceStatically_ACU, type V2StaticSheetEvidence_ACU } from './mixed-storage-evidence';
import { buildCanonicalFullCheckpoint_ACU } from './canonical-checkpoint-builder';
import { auditTableDataForUpgrade_ACU, getTableDataFingerprint_ACU, type UpgradeAuditResult_ACU } from './table-data-upgrade-audit';
import { repairTableDataFromAudit_ACU, type RepairResult_ACU } from './table-data-repair';
import { loadTableStateFromFramesV2Detailed_ACU } from './storage-frame-v2-replay';
import { isAiFloor_ACU, isDataBearingMessage_ACU } from '../../shared/ai-floor';
import { applyCandidateTableFieldsToLiveChat_ACU } from './chat-table-field-swap';

export interface LegacyToV2MigrationOptions_ACU {
  data: Record<string, any> | null;
  isolationKey: string;
  isolationConfig: IsolationConfig_ACU;
  skipUpdateFloors?: number;
  sourceInventory?: Map<string, string> | null;
}

export interface LegacyToV2MigrationResult_ACU {
  migrated: boolean;
  messageIndex?: number;
  data?: TableDataObject_ACU;
  error?: string;
  mixedDecision?: MixedStorageDecision_ACU;
}

type LegacyScheduleSummary_ACU = Record<string, TableCheckpointScheduleSummaryV2_ACU>;

function sheetKeysOfData_ACU(data: Record<string, any> | null | undefined): string[] {
  if (!data || typeof data !== 'object') return [];
  return Object.keys(data).filter(key => key.startsWith('sheet_') && Boolean((data as any)[key]));
}

function countRealDataRows_ACU(data: Record<string, any> | null | undefined): number {
  let rows = 0;
  for (const sheetKey of sheetKeysOfData_ACU(data)) {
    const content = (data as any)?.[sheetKey]?.content;
    if (Array.isArray(content) && content.length > 1) rows += content.length - 1;
  }
  return rows;
}

function collectLegacyRowBearingSheets_ACU(chat: any[], isolationKey: string, isolationConfig: IsolationConfig_ACU): Map<string, string> {
  const rowBearing = new Map<string, string>();
  const collect = (data: Record<string, any> | null | undefined): void => {
    for (const sheetKey of sheetKeysOfData_ACU(data)) {
      const sheet = (data as any)[sheetKey];
      const content = sheet?.content;
      if (!Array.isArray(content) || content.length <= 1) continue;
      if (!rowBearing.has(sheetKey)) rowBearing.set(sheetKey, canonicalizeDisplayName_ACU(sheet?.name));
    }
  };
  for (const message of chat) {
    if (!message || message.is_user) continue;
    const tagData = readIsolatedTagData_ACU(message, isolationKey);
    if (tagData && !isV2TagData_ACU(tagData)) {
      collect(tagData.independentData);
      const incrementalData = (tagData as any).incrementalData;
      if (incrementalData && typeof incrementalData === 'object') {
        for (const sheetKey of Object.keys(incrementalData)) {
          if (!sheetKey.startsWith('sheet_') || !incrementalData[sheetKey]) continue;
          if (!rowBearing.has(sheetKey)) rowBearing.set(sheetKey, '');
        }
      }
    }
    if (isLegacyMatchForIsolation_ACU(message, isolationConfig)) {
      collect(readLegacyIndependentData_ACU(message));
      collect(readLegacyStandardData_ACU(message) as any);
      collect(readLegacySummaryData_ACU(message) as any);
    }
  }
  return rowBearing;
}

function findLegacyRowBearingSheetsMissingFromMerged_ACU(
  mergedData: Record<string, any> | null,
  legacyRowBearingSheets: Map<string, string>,
): string[] {
  const mergedKeys = new Set(sheetKeysOfData_ACU(mergedData));
  const mergedNames = new Set<string>();
  for (const sheetKey of mergedKeys) {
    const name = canonicalizeDisplayName_ACU((mergedData as any)?.[sheetKey]?.name);
    if (name) mergedNames.add(name);
  }
  const missing: string[] = [];
  for (const [sheetKey, canonicalName] of legacyRowBearingSheets) {
    if (mergedKeys.has(sheetKey)) continue;
    if (canonicalName && mergedNames.has(canonicalName)) continue;
    missing.push(`${canonicalName || '(无名)'}(${sheetKey})`);
  }
  return missing;
}

function countAiFloor_ACU(chat: any[], messageIndex: number): number {
  let count = 0;
  for (let i = 0; i <= messageIndex && i < chat.length; i += 1) {
    if (isAiFloor_ACU(chat[i])) count += 1;
  }
  return count;
}

function normalizeSkipUpdateFloors_ACU(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function resolveMigrationSkipUpdateFloors_ACU(data: Record<string, any> | null | undefined, inheritedSkip: unknown): number {
  let maxSkip = normalizeSkipUpdateFloors_ACU(inheritedSkip);
  for (const sheetKey of sheetKeysOfData_ACU(data)) {
    const rawSkip = (data as any)?.[sheetKey]?.updateConfig?.skipFloors;
    if (Number.isFinite(rawSkip) && rawSkip >= 0) {
      maxSkip = Math.max(maxSkip, normalizeSkipUpdateFloors_ACU(rawSkip));
    }
  }
  return maxSkip;
}

function findMigrationTargetAiMessage_ACU(chat: any[], skipUpdateFloors: number): { message: any; index: number } | null {
  const aiMessages: { message: any; index: number }[] = [];
  for (let i = 0; i < chat.length; i += 1) {
    if (isAiFloor_ACU(chat[i])) aiMessages.push({ message: chat[i], index: i });
  }
  if (aiMessages.length === 0) return null;

  const normalizedSkip = normalizeSkipUpdateFloors_ACU(skipUpdateFloors);
  const targetAiIndex = Math.max(0, aiMessages.length - 1 - normalizedSkip);
  return aiMessages[targetAiIndex];
}

function noteFilled_ACU(summary: LegacyScheduleSummary_ACU, sheetKey: string, aiFloor: number): void {
  if (!summary[sheetKey]) summary[sheetKey] = {};
  summary[sheetKey].lastFilledAiFloor = Math.max(summary[sheetKey].lastFilledAiFloor || 0, aiFloor);
}

function noteChanged_ACU(summary: LegacyScheduleSummary_ACU, sheetKey: string, aiFloor: number): void {
  if (!summary[sheetKey]) summary[sheetKey] = {};
  summary[sheetKey].lastChangedAiFloor = Math.max(summary[sheetKey].lastChangedAiFloor || 0, aiFloor);
}

function noteFilledAndChanged_ACU(summary: LegacyScheduleSummary_ACU, sheetKey: string, aiFloor: number): void {
  noteFilled_ACU(summary, sheetKey, aiFloor);
  noteChanged_ACU(summary, sheetKey, aiFloor);
}

function normalizeSheetKeys_ACU(value: unknown, allowedSheetKeys: Set<string>): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === 'string' && allowedSheetKeys.has(item)))];
}

function collectContainerSheetKeys_ACU(container: unknown, allowedSheetKeys: Set<string>): string[] {
  if (!container || typeof container !== 'object' || Array.isArray(container)) return [];
  return Object.keys(container as Record<string, unknown>).filter(key => allowedSheetKeys.has(key));
}

function applyLegacyTracking_ACU(
  summary: LegacyScheduleSummary_ACU,
  aiFloor: number,
  allowedSheetKeys: Set<string>,
  options: {
    dataKeys?: string[];
    deltaKeys?: string[];
    modifiedKeys?: string[];
    updateGroupKeys?: string[];
  },
): void {
  const dataKeys = normalizeSheetKeys_ACU(options.dataKeys || [], allowedSheetKeys);
  const deltaKeys = normalizeSheetKeys_ACU(options.deltaKeys || [], allowedSheetKeys);
  const modifiedKeys = normalizeSheetKeys_ACU(options.modifiedKeys || [], allowedSheetKeys);
  const updateGroupKeys = normalizeSheetKeys_ACU(options.updateGroupKeys || [], allowedSheetKeys);

  updateGroupKeys.forEach(sheetKey => noteFilled_ACU(summary, sheetKey, aiFloor));
  modifiedKeys.forEach(sheetKey => noteFilledAndChanged_ACU(summary, sheetKey, aiFloor));
  deltaKeys.forEach(sheetKey => noteFilledAndChanged_ACU(summary, sheetKey, aiFloor));

  if (updateGroupKeys.length === 0 && modifiedKeys.length === 0 && deltaKeys.length === 0) {
    dataKeys.forEach(sheetKey => noteFilledAndChanged_ACU(summary, sheetKey, aiFloor));
  }
}

interface LegacyMigrationSourceEvidence_ACU {
  scheduleSummary: LegacyScheduleSummary_ACU;
  sourceMessageIndices: number[];
  sourceAiFloors: number[];
}

export function collectLegacyScheduleSummaryForMigration_ACU(
  chat: any[] | null | undefined,
  isolationKey: string,
  isolationConfig: IsolationConfig_ACU,
  data: Record<string, any> | null,
  options: { maxMessageIndex?: number } = {},
): LegacyScheduleSummary_ACU {
  return collectLegacyMigrationSourceEvidence_ACU(chat, isolationKey, isolationConfig, data, options).scheduleSummary;
}

function collectLegacyMigrationSourceEvidence_ACU(
  chat: any[] | null | undefined,
  isolationKey: string,
  isolationConfig: IsolationConfig_ACU,
  data: Record<string, any> | null,
  options: { maxMessageIndex?: number } = {},
): LegacyMigrationSourceEvidence_ACU {
  if (!Array.isArray(chat) || chat.length === 0) return { scheduleSummary: {}, sourceMessageIndices: [], sourceAiFloors: [] };
  const allowedSheetKeys = new Set(sheetKeysOfData_ACU(data));
  if (allowedSheetKeys.size === 0) return { scheduleSummary: {}, sourceMessageIndices: [], sourceAiFloors: [] };

  const maxMessageIndex = Number.isInteger(options.maxMessageIndex)
    ? Math.max(0, Math.min(chat.length - 1, options.maxMessageIndex as number))
    : chat.length - 1;
  const summary: LegacyScheduleSummary_ACU = {};
  const sourceMessageIndices: number[] = [];
  const sourceAiFloors: number[] = [];
  for (let i = 0; i <= maxMessageIndex; i += 1) {
    const message = chat[i];
    if (!message || message.is_user) continue;
    const aiFloor = countAiFloor_ACU(chat, i);
    let hasLegacySource = false;

    const tagData = readIsolatedTagData_ACU(message, isolationKey) as any;
    if (tagData && !isV2TagData_ACU(tagData)) {
      const dataKeys = collectContainerSheetKeys_ACU(tagData.independentData, allowedSheetKeys);
      const deltaKeys = collectContainerSheetKeys_ACU(tagData.incrementalData, allowedSheetKeys);
      const modifiedKeys = normalizeSheetKeys_ACU(tagData.modifiedKeys, allowedSheetKeys);
      const updateGroupKeys = normalizeSheetKeys_ACU(tagData.updateGroupKeys, allowedSheetKeys);
      hasLegacySource = hasLegacySource || dataKeys.length > 0 || deltaKeys.length > 0 || modifiedKeys.length > 0 || updateGroupKeys.length > 0;
      applyLegacyTracking_ACU(summary, aiFloor, allowedSheetKeys, {
        dataKeys,
        deltaKeys,
        modifiedKeys,
        updateGroupKeys,
      });
    }

    if (isLegacyMatchForIsolation_ACU(message, isolationConfig)) {
      const dataKeys = [
        ...collectContainerSheetKeys_ACU(readLegacyIndependentData_ACU(message), allowedSheetKeys),
        ...collectContainerSheetKeys_ACU(readLegacyStandardData_ACU(message), allowedSheetKeys),
        ...collectContainerSheetKeys_ACU(readLegacySummaryData_ACU(message), allowedSheetKeys),
      ];
      const modifiedKeys = normalizeSheetKeys_ACU(readModifiedKeys_ACU(message), allowedSheetKeys);
      const updateGroupKeys = normalizeSheetKeys_ACU(readUpdateGroupKeys_ACU(message), allowedSheetKeys);
      hasLegacySource = hasLegacySource || dataKeys.length > 0 || modifiedKeys.length > 0 || updateGroupKeys.length > 0;
      applyLegacyTracking_ACU(summary, aiFloor, allowedSheetKeys, {
        dataKeys,
        modifiedKeys,
        updateGroupKeys,
      });
    }
    if (hasLegacySource) {
      sourceMessageIndices.push(i);
      sourceAiFloors.push(aiFloor);
    }
  }

  return { scheduleSummary: summary, sourceMessageIndices, sourceAiFloors };
}

function removeLegacyIsolatedSlot_ACU(message: any, isolationKey: string): void {
  const isolatedData = cloneIsolatedData_ACU(message) as Record<string, any>;
  if (!isolatedData || typeof isolatedData !== 'object' || !Object.prototype.hasOwnProperty.call(isolatedData, isolationKey)) return;

  if (isV2TagData_ACU(isolatedData[isolationKey])) {
    message.TavernDB_ACU_IsolatedData = isolatedData;
    return;
  }

  delete isolatedData[isolationKey];
  if (Object.keys(isolatedData).length === 0) {
    delete message.TavernDB_ACU_IsolatedData;
  } else {
    message.TavernDB_ACU_IsolatedData = isolatedData;
  }
}

function removeLegacyTopLevelFields_ACU(message: any, isolationConfig: IsolationConfig_ACU): void {
  if (!isLegacyMatchForIsolation_ACU(message, isolationConfig)) return;
  delete message.TavernDB_ACU_IndependentData;
  delete message.TavernDB_ACU_Data;
  delete message.TavernDB_ACU_SummaryData;
  delete message.TavernDB_ACU_ModifiedKeys;
  delete message.TavernDB_ACU_UpdateGroupKeys;
  delete message.TavernDB_ACU_Identity;
}

function cleanupLegacyFieldsAfterV2Write_ACU(chat: any[], isolationKey: string, isolationConfig: IsolationConfig_ACU): void {
  for (const message of chat) {
    if (!message) continue;
    removeLegacyIsolatedSlot_ACU(message, isolationKey);
    removeLegacyTopLevelFields_ACU(message, isolationConfig);
  }
}

function hasV2SuccessorActivityForMigration_ACU(decision: MixedStorageDecision_ACU): boolean {
  const anchorIndex = decision.evidence.v2.anchor.messageIndex;
  return anchorIndex !== null && decision.evidence.v2.frames.some(frame => frame.messageIndex >= anchorIndex
    && (frame.logEntryCount > 0 || frame.perSheetCheckpointKeys.length > 0));
}

function v2ReplayContainsSheetsMissingFromLegacyCandidate_ACU(
  decision: MixedStorageDecision_ACU,
  legacyCandidateData: TableDataObject_ACU,
): boolean {
  const replayedV2Data = decision.evidence.v2.replay.data;
  if (!replayedV2Data) return false;
  const legacySheetKeys = new Set(sheetKeysOfData_ACU(legacyCandidateData));
  return sheetKeysOfData_ACU(replayedV2Data).some(sheetKey => !legacySheetKeys.has(sheetKey));
}

function canSupersedeUpgradeResidualV2_ACU(decision: MixedStorageDecision_ACU, latestLegacySourceIndex: number | undefined, legacyCandidateData: TableDataObject_ACU): boolean {
  const anchorIndex = decision.evidence.v2.anchor.messageIndex;
  if (anchorIndex === null || decision.evidence.v2.provenance.validation?.valid === true) return false;
  if (hasV2SuccessorActivityForMigration_ACU(decision)) return false;
  if (v2ReplayContainsSheetsMissingFromLegacyCandidate_ACU(decision, legacyCandidateData)) return false;
  return latestLegacySourceIndex !== undefined && latestLegacySourceIndex >= anchorIndex;
}

function canRebuildFromLegacyWhenV2Unreadable_ACU(
  decision: MixedStorageDecision_ACU,
  staticEvidence: V2StaticSheetEvidence_ACU,
  legacyCandidateData: TableDataObject_ACU,
  legacyAudit: UpgradeAuditResult_ACU,
  legacyRepair: RepairResult_ACU,
): boolean {
  if (decision.evidence.v2.replay.status === 'success') return false;

  if (decision.evidence.v2.provenance.validation?.valid === true) return false;

  if (legacyAudit.status !== 'clean' && legacyAudit.status !== 'repairable') return false;
  if (legacyRepair.requiresConfirmation) return false;

  const legacySheetKeys = new Set(sheetKeysOfData_ACU(legacyCandidateData));
  if (legacySheetKeys.size === 0) return false;

  const v2NameToKey = new Map<string, string>();
  for (const [sheetKey, name] of Object.entries(staticEvidence.sheetKeyToName)) {
    if (!name || !name.trim()) continue;
    const canonical = String(name).trim().toLocaleLowerCase();
    const existing = v2NameToKey.get(canonical);
    if (existing && existing !== sheetKey) {
      return false;
    }
    v2NameToKey.set(canonical, sheetKey);
  }
  const legacyNameToKey = new Map<string, string>();
  for (const sheetKey of legacySheetKeys) {
    const sheet = (legacyCandidateData as Record<string, any>)[sheetKey];
    const name = sheet?.name;
    if (typeof name !== 'string' || !name.trim()) continue;
    const canonical = String(name).trim().toLocaleLowerCase();
    const existing = legacyNameToKey.get(canonical);
    if (existing && existing !== sheetKey) {
      return false;
    }
    legacyNameToKey.set(canonical, sheetKey);
  }
  for (const [sheetKey, name] of Object.entries(staticEvidence.sheetKeyToName)) {
    if (!name || !name.trim()) continue;
    const canonical = String(name).trim().toLocaleLowerCase();
    const legacyKey = legacyNameToKey.get(canonical);
    if (!legacyKey) {
      return false;
    }
  }
  for (const v2Key of staticEvidence.sheetKeys) {
    if (legacySheetKeys.has(v2Key)) continue;
    const name = staticEvidence.sheetKeyToName[v2Key];
    if (!name || !name.trim()) {
      return false;
    }
    const canonical = String(name).trim().toLocaleLowerCase();
    const legacyKey = legacyNameToKey.get(canonical);
    if (!legacyKey || !legacySheetKeys.has(legacyKey)) return false;
  }

  if (staticEvidence.hasUndecodableRegion) return false;

  return true;
}

function normalizeLegacyCandidateToV2Namespace_ACU(
  data: TableDataObject_ACU,
  replayedV2Data: TableDataObject_ACU | undefined,
): { data: TableDataObject_ACU; migrations: Map<string, string> } {
  if (!replayedV2Data) return { data, migrations: new Map() };
  const migrations = resolveHistoricalSheetKeyMigrations_ACU(data, replayedV2Data);
  if (migrations.size === 0) return { data, migrations };
  const normalized = deepClone_ACU(data);
  for (const [sourceKey, targetKey] of migrations) {
    normalized[targetKey] = normalized[sourceKey];
    const targetSheet = normalized[targetKey] as any;
    if (targetSheet && typeof targetSheet === 'object') targetSheet.uid = targetKey;
    delete normalized[sourceKey];
  }
  return { data: normalized, migrations };
}

function remapLegacyScheduleSummary_ACU(
  summary: LegacyScheduleSummary_ACU,
  migrations: Map<string, string>,
): LegacyScheduleSummary_ACU {
  if (migrations.size === 0) return summary;
  const remapped: LegacyScheduleSummary_ACU = {};
  for (const [sheetKey, value] of Object.entries(summary)) {
    remapped[migrations.get(sheetKey) || sheetKey] = value;
  }
  return remapped;
}

function collectSupersededV2Frames_ACU(chat: any[], isolationKey: string): NonNullable<TableMigrationAuditBackupV1_ACU['supersededV2Frames']> {
  const result: NonNullable<TableMigrationAuditBackupV1_ACU['supersededV2Frames']> = [];
  chat.forEach((message, messageIndex) => {
    if (!message || message.is_user) return;
    const tagData = readIsolatedTagData_ACU(message, isolationKey) as any;
    if (!hasV2TableHistoryEvidence_ACU(tagData)) return;
    const malformed = !isV2TagData_ACU(tagData);
    const storageFrame = tagData?.storageFrame === undefined
      ? deepClone_ACU(tagData)
      : deepClone_ACU(tagData?.storageFrame);
    result.push({
      messageIndex,
      isolationKey,
      storageFrame,
      ...(malformed ? { malformed: true } : {}),
      ...(tagData?._acu_storage_version !== undefined ? { storageVersionMarker: tagData._acu_storage_version } : {}),
    });
  });
  return result;
}

function removeSupersededV2Frames_ACU(chat: any[], isolationKey: string): void {
  for (const message of chat) {
    if (!message || message.is_user) continue;
    const isolatedData = cloneIsolatedData_ACU(message) as Record<string, any>;
    const tagData = isolatedData?.[isolationKey];
    if (!hasV2TableHistoryEvidence_ACU(tagData)) continue;
    delete tagData.storageFrame;
    delete tagData._acu_storage_version;
    if (Object.keys(tagData).length === 0) delete isolatedData[isolationKey];
    if (Object.keys(isolatedData).length === 0) delete message.TavernDB_ACU_IsolatedData;
    else message.TavernDB_ACU_IsolatedData = isolatedData;
  }
}

function buildMigrationRevision_ACU(): string {
  return `checkpoint:migration:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 10)}`;
}

interface LegacyMigrationScopeSnapshot_ACU {
  chat: any[];
  messages: any[];
  chatKey: string;
  activeIsolationKey: string;
}

function captureLegacyMigrationScope_ACU(chat: any[]): LegacyMigrationScopeSnapshot_ACU {
  return {
    chat,
    messages: chat.slice(),
    chatKey: String(currentChatFileIdentifier_ACU || '').trim(),
    activeIsolationKey: getCurrentIsolationKey_ACU(),
  };
}

function getLegacyMigrationScopeChangeError_ACU(snapshot: LegacyMigrationScopeSnapshot_ACU): string | null {
  if (getChatArray_ACU() !== snapshot.chat) {
    return 'legacy migration aborted: active chat changed before commit';
  }
  if (snapshot.chat.length !== snapshot.messages.length || snapshot.messages.some((message, index) => snapshot.chat[index] !== message)) {
    return 'legacy migration aborted: chat messages changed before commit';
  }
  if (String(currentChatFileIdentifier_ACU || '').trim() !== snapshot.chatKey) {
    return 'legacy migration aborted: active chat identifier changed before commit';
  }
  if (getCurrentIsolationKey_ACU() !== snapshot.activeIsolationKey) {
    return 'legacy migration aborted: active isolation changed before commit';
  }
  return null;
}

export async function migrateLegacyStorageToV2OnLoad_ACU(
  options: LegacyToV2MigrationOptions_ACU,
): Promise<LegacyToV2MigrationResult_ACU> {
  const chat = getChatArray_ACU();
  if (!Array.isArray(chat) || chat.length === 0) {
    return { migrated: false, error: 'chat history is empty' };
  }
  const scopeSnapshot = captureLegacyMigrationScope_ACU(chat);

  const sheetKeys = sheetKeysOfData_ACU(options.data);
  if (sheetKeys.length === 0) {
    return { migrated: false, error: 'legacy migration requires non-empty merged table data' };
  }

  const legacyRowBearingSheets = options.sourceInventory instanceof Map
    ? options.sourceInventory
    : collectLegacyRowBearingSheets_ACU(chat, options.isolationKey, options.isolationConfig);
  const missingSheets = findLegacyRowBearingSheetsMissingFromMerged_ACU(options.data, legacyRowBearingSheets);
  if (missingSheets.length > 0) {
    const error = `合并结果缺失旧存储中带真实行数据的表：${missingSheets.join('、')}；为防止破坏性迁移丢失原始数据，已拒绝迁移。`;
    logWarn_ACU(`[V2 Migration] ${error}`);
    return { migrated: false, error };
  }
  if (countRealDataRows_ACU(options.data) === 0 && legacyRowBearingSheets.size > 0) {
    const error = '合并结果不含任何数据行，但聊天旧存储中存在真实行数据；为防止破坏性迁移丢失原始数据，已拒绝迁移。';
    logWarn_ACU(`[V2 Migration] ${error}`);
    return { migrated: false, error };
  }

  const strategy = resolveTableStorageStrategy_ACU(chat, options.isolationKey, options.isolationConfig);
  if (strategy.mode !== 'legacy-v1') {
    return { migrated: false };
  }

  const skipUpdateFloors = resolveMigrationSkipUpdateFloors_ACU(options.data, options.skipUpdateFloors);
  const target = findMigrationTargetAiMessage_ACU(chat, skipUpdateFloors);
  if (!target) {
    return { migrated: false, error: 'no AI message found for legacy migration' };
  }

  const audit = auditTableDataForUpgrade_ACU(options.data);
  if (audit.status === 'unrecoverable') {
    return { migrated: false, error: `legacy migration audit failed: ${audit.issues.map(issue => issue.code).join(', ')}` };
  }
  if (audit.status !== 'clean' && audit.status !== 'repairable') {
    return { migrated: false, error: `legacy migration requires confirmation: ${audit.issues.map(issue => issue.code).join(', ')}` };
  }
  const repair = repairTableDataFromAudit_ACU(audit);
  if (repair.requiresConfirmation) {
    return { migrated: false, error: `legacy migration requires confirmation: ${audit.issues.map(issue => issue.code).join(', ')}` };
  }
  let candidateData = repair.candidateData as TableDataObject_ACU;
  const sourceEvidenceBeforeNormalization = collectLegacyMigrationSourceEvidence_ACU(
    chat,
    options.isolationKey,
    options.isolationConfig,
    candidateData,
    { maxMessageIndex: target.index },
  );
  let mixedDecision: MixedStorageDecision_ACU | undefined;
  let keyMigrations = new Map<string, string>();
  let canRebuild = false;
  let selfHealedMixedConflict = false;
  let supersededV2Frames: NonNullable<TableMigrationAuditBackupV1_ACU['supersededV2Frames']> = [];
  const hasV2History = chat.some(message => isDataBearingMessage_ACU(message)
    && hasV2TableHistoryEvidence_ACU(readIsolatedTagData_ACU(message, options.isolationKey)));
  if (hasV2History) {
    mixedDecision = await evaluateMixedStorageDecision_ACU({
      chat,
      isolationKey: options.isolationKey,
      isolationConfig: options.isolationConfig,
      legacyData: candidateData,
    });
    const normalized = normalizeLegacyCandidateToV2Namespace_ACU(candidateData, mixedDecision.evidence.v2.replay.data);
    candidateData = normalized.data;
    keyMigrations = normalized.migrations;
    if (mixedDecision.kind !== 'equivalent_provenance_verified' && mixedDecision.kind !== 'equivalent_projection_verified' && mixedDecision.kind !== 'v2_successor_verified') {
      const sourceIndices = sourceEvidenceBeforeNormalization.sourceMessageIndices;
      const latestLegacySourceIndex = sourceIndices.length > 0 ? sourceIndices[sourceIndices.length - 1] : undefined;
      const staticEvidence = collectV2SheetKeyEvidenceStatically_ACU(chat, options.isolationKey);
      const replayUsable = mixedDecision.evidence.v2.replay.status === 'success';
      const staticCoverageOk = staticEvidence.sheetKeys.every(key => sheetKeysOfData_ACU(candidateData).includes(key))
        && !staticEvidence.hasUndecodableRegion;
      const canSupersede = canSupersedeUpgradeResidualV2_ACU(mixedDecision, latestLegacySourceIndex, candidateData)
        && (replayUsable || staticCoverageOk);
      canRebuild = !canSupersede && staticEvidence !== null
        && canRebuildFromLegacyWhenV2Unreadable_ACU(mixedDecision, staticEvidence, candidateData, audit, repair);
      if (!canSupersede && !canRebuild) {
        const provenance = mixedDecision.evidence.v2.provenance;
        const provenanceVerified = provenance.present
          && provenance.validation?.valid === true
          && provenance.targetMatchesAnchor === true
          && provenance.isolationKeyMatches === true
          && provenance.sourceEvidenceMatches === true
          && provenance.legacyFingerprintMatchesCandidate === true;
        const anchorIndex = mixedDecision.evidence.v2.anchor.messageIndex;
        const v2IsNewerDirection = replayUsable && anchorIndex !== null
          && (provenanceVerified || latestLegacySourceIndex === undefined || anchorIndex > latestLegacySourceIndex);
        if (v2IsNewerDirection) {
          const keepV2Chat = deepClone_ACU(chat);
          const anchorMessage = keepV2Chat[anchorIndex!];
          const anchorIsolated = cloneIsolatedData_ACU(anchorMessage) as Record<string, any>;
          const anchorTagData = readIsolatedTagData_ACU(anchorMessage, options.isolationKey) as any;
          anchorIsolated[options.isolationKey] = {
            ...anchorTagData,
            mixedStorageDecisionBackup: {
              version: 1,
              createdAt: Date.now(),
              action: 'keep_v2',
              legacyData: deepClone_ACU(audit.sourceData),
              legacyFingerprint: mixedDecision.legacyFingerprint,
              v2Fingerprint: mixedDecision.v2Fingerprint,
              sourceMessageIndices: [...mixedDecision.evidence.legacy.sourceMessageIndices],
              sourceAiFloors: [...mixedDecision.evidence.legacy.sourceAiFloors],
              decisionId: mixedDecision.decisionId,
              decisionKind: mixedDecision.kind,
            } satisfies MixedStorageDecisionBackupV1_ACU,
          };
          anchorMessage.TavernDB_ACU_IsolatedData = anchorIsolated;
          cleanupLegacyFieldsAfterV2Write_ACU(keepV2Chat, options.isolationKey, options.isolationConfig);
          const keepV2ScopeError = getLegacyMigrationScopeChangeError_ACU(scopeSnapshot);
          if (keepV2ScopeError) return { migrated: false, mixedDecision, error: keepV2ScopeError };
          const rollbackKeepV2 = applyCandidateTableFieldsToLiveChat_ACU(chat, keepV2Chat);
          try {
            await saveChatToHostStrict_ACU();
          } catch (error) {
            rollbackKeepV2();
            return { migrated: false, mixedDecision, error: `mixed self-heal (keep_v2) save failed: ${error instanceof Error ? error.message : String(error)}` };
          }
          logWarn_ACU(
            `[V2 Migration] 混合存储（${mixedDecision.kind}）静默自愈：V2 anchor（#${anchorIndex}）`
            + `${provenanceVerified ? '带完整迁移 provenance' : '晚于全部 legacy 源'}，判定 V2 为权威；`
            + 'legacy 残留原件已备份至 anchor tagData 的 mixedStorageDecisionBackup 并从各楼层清除。',
          );
          return { migrated: true, messageIndex: anchorIndex!, data: (mixedDecision.evidence.v2.replay.data || candidateData) as TableDataObject_ACU, mixedDecision };
        }
        const replayedV2Data = replayUsable
          ? mixedDecision.evidence.v2.replay.data as Record<string, any> | null
          : null;
        const backfilledSheetKeys: string[] = [];
        if (replayedV2Data && typeof replayedV2Data === 'object') {
          const candidateNames = new Set(
            sheetKeysOfData_ACU(candidateData)
              .map(key => canonicalizeDisplayName_ACU((candidateData as any)[key]?.name))
              .filter(Boolean),
          );
          for (const sheetKey of Object.keys(replayedV2Data)) {
            if (!sheetKey.startsWith('sheet_') || !replayedV2Data[sheetKey]) continue;
            if ((candidateData as any)[sheetKey]) continue;
            const v2Name = canonicalizeDisplayName_ACU(replayedV2Data[sheetKey]?.name);
            if (v2Name && candidateNames.has(v2Name)) continue;
            (candidateData as any)[sheetKey] = deepClone_ACU(replayedV2Data[sheetKey]);
            if (v2Name) candidateNames.add(v2Name);
            backfilledSheetKeys.push(sheetKey);
          }
        }
        selfHealedMixedConflict = true;
        logWarn_ACU(
          `[V2 Migration] 混合存储（${mixedDecision.kind}）静默自愈：判定 legacy 侧为最近权威（或方向不可判定），`
          + `采纳当前合并结果重写迁移根；V2 侧${replayedV2Data
            ? `严格可读，已把 legacy 候选缺失的 ${backfilledSheetKeys.length} 张表补进候选${backfilledSheetKeys.length > 0 ? `（${backfilledSheetKeys.join('、')}）` : ''}`
            : '不可严格读出，原帧整体进入迁移归档'}；`
          + '全部被替代 V2 帧已深拷贝归档至 migrationAuditBackup.supersededV2Frames。',
        );
      }
      supersededV2Frames = collectSupersededV2Frames_ACU(chat, options.isolationKey);
      if (canRebuild) {
        const staticV2Namespace = Object.fromEntries(
          staticEvidence!.sheetKeys.map(key => {
            const name = staticEvidence!.sheetKeyToName[key];
            const sheet = name ? { name } : {};
            return [key, sheet];
          }),
        ) as TableDataObject_ACU;
        const staticNormalized = normalizeLegacyCandidateToV2Namespace_ACU(candidateData, staticV2Namespace);
        if (staticNormalized.migrations.size > 0) {
          candidateData = staticNormalized.data;
          keyMigrations = staticNormalized.migrations;
        }
        logDebug_ACU(`[V2 Migration] V2 不可读，以 legacy 为权威源重建：isolationKey=[${options.isolationKey || '无标签'}], archivedFrames=${supersededV2Frames.length}, staticSheets=${staticEvidence!.sheetKeys.length}`);
      }
    } else {
      const commit = await commitMixedStorageDecision_ACU({
        decision: mixedDecision,
        action: 'keep_v2',
        isolationConfig: options.isolationConfig,
      });
      if (commit.status !== 'committed') {
        return {
          migrated: false,
          mixedDecision,
          error: `mixed legacy-v1 and V2 verified cleanup failed: ${commit.error || commit.status}`,
        };
      }
      const data = mixedDecision.evidence.v2.replay.data || candidateData;
      return { migrated: true, data, mixedDecision };
    }
  }
  const candidateChat = deepClone_ACU(chat);
  if (supersededV2Frames.length > 0) removeSupersededV2Frames_ACU(candidateChat, options.isolationKey);
  const candidateTarget = candidateChat[target.index];
  const existingTargetTagData = readIsolatedTagData_ACU(candidateTarget, options.isolationKey) as any;
  const legacyEvidence: LegacyMigrationSourceEvidence_ACU = {
    ...sourceEvidenceBeforeNormalization,
    scheduleSummary: remapLegacyScheduleSummary_ACU(sourceEvidenceBeforeNormalization.scheduleSummary, keyMigrations),
  };
  const migratedAt = Date.now();
  const targetAiFloor = countAiFloor_ACU(candidateChat, target.index);
  const migrationProvenance: TableMigrationProvenanceV1_ACU = {
    version: 1,
    legacyDataFingerprint: getTableDataFingerprint_ACU(candidateData),
    legacySourceMessageIndices: legacyEvidence.sourceMessageIndices,
    legacySourceAiFloors: legacyEvidence.sourceAiFloors,
    legacyLastChangedAiFloorBySheet: Object.fromEntries(
      Object.entries(legacyEvidence.scheduleSummary)
        .filter(([, summary]) => Number.isInteger(summary.lastChangedAiFloor) && Number(summary.lastChangedAiFloor) >= 0)
        .map(([sheetKey, summary]) => [sheetKey, Number(summary.lastChangedAiFloor)]),
    ),
    targetMessageIndex: target.index,
    targetAiFloor,
    isolationKey: options.isolationKey,
    migratedAt,
  };
  const provenanceValidation = validateMigrationProvenanceV1_ACU(migrationProvenance);
  if (!provenanceValidation.valid) {
    return { migrated: false, error: `legacy migration provenance is invalid: ${provenanceValidation.issues.join(', ')}` };
  }
  const checkpointResult = buildCanonicalFullCheckpoint_ACU({
    createdAt: migratedAt,
    reason: 'migration',
    data: candidateData,
    scheduleSummary: legacyEvidence.scheduleSummary,
    migrationProvenance,
    context: {
      messageIndex: target.index,
      aiFloor: targetAiFloor,
      isolationKey: options.isolationKey,
    },
  });
  if (!checkpointResult.checkpoint) {
    return { migrated: false, error: checkpointResult.error };
  }
  const revision = buildMigrationRevision_ACU();
  const frame: TableStorageFrameV2_ACU = {
    version: 2,
    headRevision: revision,
    checkpoint: checkpointResult.checkpoint,
    logEntries: [],
  };

  const isolatedData = cloneIsolatedData_ACU(candidateTarget) as Record<string, any>;
  const migrationAuditBackup: TableMigrationAuditBackupV1_ACU = {
    version: 1,
    createdAt: migratedAt,
    sourceData: deepClone_ACU(audit.sourceData),
    dataFingerprintBefore: audit.dataFingerprintBefore,
    dataFingerprintAfter: repair.dataFingerprintAfter,
    auditStatus: audit.status,
    issues: deepClone_ACU(audit.issues),
    repairPlan: deepClone_ACU(audit.repairPlan),
    idRemap: deepClone_ACU(repair.idRemap),
    ...(supersededV2Frames.length > 0 ? { supersededV2Frames: deepClone_ACU(supersededV2Frames) } : {}),
  };
  isolatedData[options.isolationKey] = {
    ...(existingTargetTagData?.summaryVectorIndexState !== undefined ? { summaryVectorIndexState: existingTargetTagData.summaryVectorIndexState } : {}),
    ...(existingTargetTagData?.summaryVectorIndexManifest !== undefined ? { summaryVectorIndexManifest: existingTargetTagData.summaryVectorIndexManifest } : {}),
    storageFrame: frame,
    migrationAuditBackup,
    _acu_storage_version: 2,
  };
  candidateTarget.TavernDB_ACU_IsolatedData = isolatedData;
  cleanupLegacyFieldsAfterV2Write_ACU(candidateChat, options.isolationKey, options.isolationConfig);

  const scopeChangeError = getLegacyMigrationScopeChangeError_ACU(scopeSnapshot);
  if (scopeChangeError) {
    return { migrated: false, error: scopeChangeError };
  }

  const rollbackMigration = applyCandidateTableFieldsToLiveChat_ACU(chat, candidateChat);
  try {
    await saveChatToHostStrict_ACU();
  } catch (error) {
    rollbackMigration();
    return { migrated: false, error: `legacy migration save failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  logDebug_ACU(`[V2 Migration] legacy-v1 migrated to V2 checkpoint: messageIndex=${target.index}, skipUpdateFloors=${skipUpdateFloors}, isolationKey=[${options.isolationKey || '无标签'}], sheets=${sheetKeys.length}`);

  if (canRebuild || selfHealedMixedConflict) {
    const verifyReplay = await loadTableStateFromFramesV2Detailed_ACU(chat, options.isolationKey, {
      updateRuntimeState: false,
    });
    if (!verifyReplay) {
      return {
        migrated: false,
        mixedDecision,
        error: 'legacy 重建已保存但后置 replay 校验失败：请重新加载当前聊天并核对数据（迁移备份已保留）',
      };
    }
  }

  return { migrated: true, messageIndex: target.index, data: candidateData, ...(mixedDecision ? { mixedDecision } : {}) };
}
