import {
  getChatArray_ACU,
  saveChatToHostStrict_ACU
} from '../../data/gateways/chat-gateway';
import { beginMaterialCheckpointSync_ACU } from '../chat/material-checkpoint-sync';
import {
  readIsolatedDataContainer_ACU,
  readIsolatedTagData_ACU,
  writeMessageIdentity_ACU
} from '../../data/repositories/chat-message-data-repo';
import {
  getActiveChatStorageIdentity_ACU
} from '../../data/storage/chat-history';
import {
  currentChatFileIdentifier_ACU,
  getCurrentIsolationKey_ACU,
  settings_ACU
} from '../runtime/state-manager';
import {
  logDebug_ACU,
  logWarn_ACU
} from '../../shared/utils';
import {
  isV2TagData_ACU
} from './storage-strategy-resolver';
import {
  loadTableStateFromFramesV2Detailed_ACU,
  loadTableStatesAtBoundariesFromFramesV2Detailed_ACU
} from './storage-frame-v2-replay';
import {
  buildCanonicalFullCheckpoint_ACU,
  buildCanonicalSheetCheckpoint_ACU
} from './canonical-checkpoint-builder';

import type {
  ManualCatchUpProvisionalBridgeV1_ACU,
  TableStorageFrameV2_ACU,
  TableV2RecoveryBackup_ACU,
} from './storage-frame-v2-types';
import {
  runTableWriteTransaction_ACU
} from './table-write-transaction';
import { scheduleSummaryVectorMirrorFlushAfterPersist_ACU } from '../vector/summary-vector-index-flush-queue';

interface CandidateChatBaseline_ACU {
  messages: any[];
  isolatedFieldTexts: string[];
}

function isolatedFieldText_ACU(message: any): string {
  return JSON.stringify(message?.TavernDB_ACU_IsolatedData ?? null);
}

function cloneChatForCandidate_ACU(chat: any[]): { candidateChat: any[]; baseline: CandidateChatBaseline_ACU } {
  const candidateChat = JSON.parse(JSON.stringify(chat)) as any[];
  return {
    candidateChat,
    baseline: { messages: chat.slice(), isolatedFieldTexts: candidateChat.map(isolatedFieldText_ACU) },
  };
}

function applyCandidateTableFieldsToLiveChat_ACU(
  chat: any[],
  candidateChat: any[],
  baseline: CandidateChatBaseline_ACU,
  anchorIndex: number,
  identityMessageIndex: number | null,
): () => void {
  const changes: Array<{ message: any; hadField: boolean; field: unknown; next: unknown }> = [];
  candidateChat.forEach((candidateMessage, index) => {
    if (isolatedFieldText_ACU(candidateMessage) === baseline.isolatedFieldTexts[index]) return;
    const liveMessage = chat[index];
    if (liveMessage !== baseline.messages[index] || isolatedFieldText_ACU(liveMessage) !== baseline.isolatedFieldTexts[index]) {
      throw new Error(`楼层 ${index} 在提交校验期间已变化，拒绝覆盖。`);
    }
    changes.push({
      message: liveMessage,
      hadField: Object.prototype.hasOwnProperty.call(liveMessage, 'TavernDB_ACU_IsolatedData'),
      field: liveMessage.TavernDB_ACU_IsolatedData,
      next: candidateMessage?.TavernDB_ACU_IsolatedData,
    });
  });
  const identityMessage = identityMessageIndex === null ? null : chat[identityMessageIndex];
  if (identityMessageIndex !== null && identityMessage !== baseline.messages[identityMessageIndex]) {
    throw new Error(`楼层 ${identityMessageIndex} 在提交校验期间已变化，拒绝覆盖。`);
  }
  const hadIdentity = !!identityMessage && Object.prototype.hasOwnProperty.call(identityMessage, 'TavernDB_ACU_Identity');
  const previousIdentity = identityMessage?.TavernDB_ACU_Identity;

  changes.forEach(change => {
    if (change.next === undefined) delete change.message.TavernDB_ACU_IsolatedData;
    else change.message.TavernDB_ACU_IsolatedData = change.next;
  });
  if (identityMessage) {
    writeMessageIdentity_ACU(identityMessage, {
      enabled: settings_ACU.dataIsolationEnabled,
      code: settings_ACU.dataIsolationCode,
    });
  }
  const restoreMaterial = beginMaterialCheckpointSync_ACU(chat, anchorIndex);
  return () => {
    restoreMaterial();
    if (identityMessage) {
      if (hadIdentity) identityMessage.TavernDB_ACU_Identity = previousIdentity;
      else delete identityMessage.TavernDB_ACU_Identity;
    }
    changes.forEach(change => {
      if (change.hadField) change.message.TavernDB_ACU_IsolatedData = change.field;
      else delete change.message.TavernDB_ACU_IsolatedData;
    });
  };
}

export const MANUAL_CATCH_UP_BRIDGE_FIELD_ACU = 'manualCatchUpProvisionalBridge';

export function readActiveProvisionalBridge_ACU(
  chat: any[],
  isolationKey: string,
): ManualCatchUpProvisionalBridgeV1_ACU | null {
  for (const message of chat) {
    if (!message || typeof message !== 'object') continue;
    const tagData = readIsolatedTagData_ACU(message, isolationKey) as any;
    if (!isV2TagData_ACU(tagData)) continue;
    const bridge = (tagData as any)?.[MANUAL_CATCH_UP_BRIDGE_FIELD_ACU];
    if (!bridge || typeof bridge !== 'object' || Array.isArray(bridge)) continue;
    if (bridge.version !== 1 || bridge.kind !== 'manual_catch_up_provisional_bridge') continue;
    if (bridge.phase === 'finalized') continue;
    return bridge as ManualCatchUpProvisionalBridgeV1_ACU;
  }
  return null;
}

export function validateProvisionalBridge_ACU(
  bridge: unknown,
): { valid: boolean; error?: string } {
  if (!bridge || typeof bridge !== 'object' || Array.isArray(bridge)) {
    return { valid: false, error: 'provisional bridge 必须是对象。' };
  }
  const candidate = bridge as Partial<ManualCatchUpProvisionalBridgeV1_ACU>;
  if (candidate.version !== 1) return { valid: false, error: 'provisional bridge version 必须为 1。' };
  if (candidate.kind !== 'manual_catch_up_provisional_bridge') {
    return { valid: false, error: 'provisional bridge kind 无效。' };
  }
  if (typeof candidate.runId !== 'string' || candidate.runId.length === 0) {
    return { valid: false, error: 'provisional bridge 缺少 runId。' };
  }
  if (typeof candidate.isolationKey !== 'string') {
    return { valid: false, error: 'provisional bridge 缺少 isolationKey。' };
  }
  if (!Array.isArray(candidate.selectedSheetKeys) || candidate.selectedSheetKeys.length === 0) {
    return { valid: false, error: 'provisional bridge 缺少 selectedSheetKeys。' };
  }
  if (!Number.isInteger(candidate.originalFullCheckpointIndex) || (candidate.originalFullCheckpointIndex ?? 0) < 0) {
    return { valid: false, error: 'provisional bridge 缺少 originalFullCheckpointIndex。' };
  }
  if (!Number.isInteger(candidate.provisionalRootIndex) || (candidate.provisionalRootIndex ?? 0) < 0) {
    return { valid: false, error: 'provisional bridge 缺少 provisionalRootIndex。' };
  }
  if (typeof candidate.originalFullFrameFingerprint !== 'string' || candidate.originalFullFrameFingerprint.length === 0) {
    return { valid: false, error: 'provisional bridge 缺少 originalFullFrameFingerprint。' };
  }
  if (!candidate.originalFullFrame || typeof candidate.originalFullFrame !== 'object') {
    return { valid: false, error: 'provisional bridge 缺少 originalFullFrame 恢复备份。' };
  }
  const phases = ['preparing', 'provisional_active', 'bridging', 'finalized', 'rollback_required'] as const;
  if (!phases.includes(candidate.phase as any)) {
    return { valid: false, error: `provisional bridge phase 无效：${String(candidate.phase)}` };
  }
  return { valid: true };
}

export function getOriginalFullFrameFingerprint_ACU(frame: TableStorageFrameV2_ACU): string {
  const canonical = JSON.stringify({
    version: frame.version,
    headRevision: frame.headRevision ?? null,
    checkpoint: frame.checkpoint ?? null,
    perSheetCheckpoints: frame.perSheetCheckpoints ?? null,
    logEntries: frame.logEntries ?? [],
  });
  let hash = 2166136261;
  for (let index = 0; index < canonical.length; index += 1) {
    hash ^= canonical.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `fnv1a:${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export function findOriginalFullCheckpoint_ACU(
  chat: any[],
  isolationKey: string,
): {
  all: Array<{ messageIndex: number; message: any; tagData: any; frame: TableStorageFrameV2_ACU }>;
  latest: { messageIndex: number; message: any; tagData: any; frame: TableStorageFrameV2_ACU } | null;
} {
  const all: Array<{ messageIndex: number; message: any; tagData: any; frame: TableStorageFrameV2_ACU }> = [];
  chat.forEach((message, messageIndex) => {
    if (!message || message.is_user) return;
    const tagData = readIsolatedTagData_ACU(message, isolationKey) as any;
    if (!isV2TagData_ACU(tagData)) return;
    const checkpoint = tagData.storageFrame?.checkpoint;
    if (checkpoint?.kind === 'full') {
      all.push({ messageIndex, message, tagData, frame: tagData.storageFrame as TableStorageFrameV2_ACU });
    }
  });
  return { all, latest: all.length > 0 ? all[all.length - 1] : null };
}

export function hasActiveProvisionalBridgeAnywhere_ACU(chat: any[]): boolean {
  if (!Array.isArray(chat) || chat.length === 0) return false;
  for (const message of chat) {
    if (!message || typeof message !== 'object') continue;
    const container = readIsolatedDataContainer_ACU(message);
    if (!container || typeof container !== 'object') continue;
    for (const tagData of Object.values(container)) {
      if (!isV2TagData_ACU(tagData)) continue;
      const bridge = (tagData as any)?.[MANUAL_CATCH_UP_BRIDGE_FIELD_ACU];
      if (bridge && typeof bridge === 'object' && bridge.version === 1
        && bridge.kind === 'manual_catch_up_provisional_bridge'
        && bridge.phase !== 'finalized') {
        return true;
      }
    }
  }
  return false;
}

export function writeProvisionalBridgeToMessage_ACU(
  message: any,
  isolationKey: string,
  bridge: ManualCatchUpProvisionalBridgeV1_ACU,
): void {
  const container = readIsolatedDataContainer_ACU(message) || {};
  const existingTag = container[isolationKey];
  const tagData: Record<string, unknown> = isV2TagData_ACU(existingTag)
    ? (existingTag as unknown as Record<string, unknown>)
    : { _acu_storage_version: 2, storageFrame: { version: 2, logEntries: [] } };
  tagData[MANUAL_CATCH_UP_BRIDGE_FIELD_ACU] = JSON.parse(JSON.stringify(bridge));
  container[isolationKey] = tagData as any;
  message.TavernDB_ACU_IsolatedData = container;
}

export function clearProvisionalBridgeFromMessage_ACU(message: any, isolationKey: string): void {
  const container = readIsolatedDataContainer_ACU(message);
  if (!container || typeof container !== 'object') return;
  const tagData = container[isolationKey];
  if (isV2TagData_ACU(tagData)) {
    delete (tagData as unknown as Record<string, unknown>)[MANUAL_CATCH_UP_BRIDGE_FIELD_ACU];
  }
  message.TavernDB_ACU_IsolatedData = container;
}

export function advanceProvisionalBridgeCommitProgress_ACU(
  chat: any[],
  isolationKey: string,
  saveTargetIndex: number,
):
  | { ok: true; status: 'advanced'; messageIndex: number; isolatedData: Record<string, any> }
  | { ok: true; status: 'already_committed' }
  | { ok: false; code: 'bridge_missing' | 'phase_invalid' | 'boundary_reached' | 'root_missing'; error: string } {
  const bridge = readActiveProvisionalBridge_ACU(chat, isolationKey);
  if (!bridge) return { ok: false, code: 'bridge_missing', error: '未找到 active provisional bridge session，无法推进提交进度。' };
  if (bridge.phase !== 'provisional_active') {
    return { ok: false, code: 'phase_invalid', error: `provisional bridge 当前 phase=${bridge.phase}，不允许推进提交进度。` };
  }
  if (saveTargetIndex >= bridge.originalFullCheckpointIndex) {
    return { ok: false, code: 'boundary_reached', error: `bucket 目标 ${saveTargetIndex} 已到达原 full 边界，应先 finalize 而不是推进 provisional 进度。` };
  }
  if (saveTargetIndex <= bridge.lastCommittedTargetIndex) {
    return { ok: true, status: 'already_committed' };
  }
  const nextBridge: ManualCatchUpProvisionalBridgeV1_ACU = {
    ...bridge,
    lastCommittedTargetIndex: saveTargetIndex,
    updatedAt: Date.now(),
  };
  const rootMessage = chat[bridge.provisionalRootIndex];
  if (!rootMessage) {
    return { ok: false, code: 'root_missing', error: `provisional root 楼层 ${bridge.provisionalRootIndex} 不存在，无法推进提交进度。` };
  }
  writeProvisionalBridgeToMessage_ACU(rootMessage, isolationKey, nextBridge);
  const container = readIsolatedDataContainer_ACU(rootMessage) || {};
  return { ok: true, status: 'advanced', messageIndex: bridge.provisionalRootIndex, isolatedData: container };
}


export function buildProvisionalBridgeRecoveryBackup_ACU(
  bridge: ManualCatchUpProvisionalBridgeV1_ACU,
  originalFrame: TableStorageFrameV2_ACU,
): TableV2RecoveryBackup_ACU {
  return {
    version: 1,
    createdAt: Date.now(),
    recoveryKind: 'manual_catch_up_provisional_bridge',
    sourceMessageIndex: bridge.originalFullCheckpointIndex,
    storageFrame: JSON.parse(JSON.stringify(originalFrame)),
    ...(bridge.lastCommittedTargetIndex >= 0
      ? { failedMessageIndex: bridge.lastCommittedTargetIndex }
      : {}),
  };
}

export function assertBridgeScopeMatchesLiveChat_ACU(
  bridge: ManualCatchUpProvisionalBridgeV1_ACU,
  chat: any[],
): { ok: true; error?: never } | { ok: false; error: string } {
  if (!Array.isArray(chat) || chat.length === 0) {
    return { ok: false, error: 'provisional bridge 恢复需要非空聊天。' };
  }
  if (getActiveChatStorageIdentity_ACU(chat) !== bridge.chatKey) {
    return { ok: false, error: '当前聊天与 provisional bridge 的 chatKey 不匹配，拒绝自动恢复。' };
  }
  if (getCurrentIsolationKey_ACU() !== bridge.isolationKey) {
    return { ok: false, error: '当前隔离键与 provisional bridge 不匹配，拒绝自动恢复。' };
  }
  const originalMessage = chat[bridge.originalFullCheckpointIndex];
  if (!originalMessage){
    return { ok: false, error: `provisional bridge 原 full 楼层 ${bridge.originalFullCheckpointIndex} 不存在，拒绝自动恢复。` };
  }
  const originalTagData = readIsolatedTagData_ACU(originalMessage, bridge.isolationKey) as any;
  if (!isV2TagData_ACU(originalTagData)) {
    return { ok: false, error: 'provisional bridge 原 full 楼层缺少 V2 标签数据，拒绝自动恢复。' };
  }
  const provisionalMessage = chat[bridge.provisionalRootIndex];
  if (!provisionalMessage) {
    return { ok: false, error: `provisional bridge 临时根楼层 ${bridge.provisionalRootIndex} 不存在，拒绝自动恢复。` };
  }
  const provisionalTagData = readIsolatedTagData_ACU(provisionalMessage, bridge.isolationKey) as any;
  const provisionalFrame = isV2TagData_ACU(provisionalTagData)
    ? provisionalTagData.storageFrame
    : null;
  if (!provisionalFrame || provisionalFrame.checkpoint?.kind !== 'full'
    || !String(provisionalFrame.headRevision ?? '').startsWith('provisional:')
    || !String(provisionalFrame.headRevision ?? '').includes(bridge.runId)) {
    return { ok: false, error: 'provisional bridge 临时根拓扑不匹配（缺少 provisional full 或 headRevision 非本 run），拒绝自动恢复。' };
  }
  if (originalTagData.storageFrame?.checkpoint?.kind === 'full') {
    return { ok: false, error: 'provisional bridge 原 full 楼层仍存在 replay full，拓扑冲突，拒绝自动恢复。' };
  }

  const candidateFrame = originalTagData.storageFrame?.checkpoint?.kind === 'full'
    ? originalTagData.storageFrame
    : originalTagData.recoveryBackup?.storageFrame;
  if (!candidateFrame || candidateFrame.checkpoint?.kind !== 'full') {
    return { ok: false, error: 'provisional bridge 原 full 楼层既无 replay full 也无 recoveryBackup，拒绝自动恢复。' };
  }
  const fingerprint = getOriginalFullFrameFingerprint_ACU(candidateFrame);
  if (fingerprint !== bridge.originalFullFrameFingerprint) {
    return { ok: false, error: '原 full frame 指纹不匹配，可能已被外部修改；拒绝自动 finalize。' };
  }
  return { ok: true };
}

export function isTargetBeforeOriginalFullCheckpoint_ACU(
  bridge: ManualCatchUpProvisionalBridgeV1_ACU,
  saveTargetIndex: number,
): boolean {
  return bridge.phase !== 'finalized'
    && saveTargetIndex < bridge.originalFullCheckpointIndex;
}

export function authorizeManualCatchUpBucketWrite_ACU(
  bridge: ManualCatchUpProvisionalBridgeV1_ACU | null,
  runId: string | undefined,
  saveTargetIndex: number,
  chatKey: string,
  isolationKey: string,
): { ok: true; error?: never } | { ok: false; error: string } {
  if (!bridge) return { ok: true };
  if (bridge.phase !== 'provisional_active') {
    return { ok: false, error: `provisional bridge 当前 phase=${bridge.phase}，不允许普通 bucket 写入。` };
  }
  if (bridge.chatKey !== chatKey) {
    return { ok: false, error: 'provisional bridge 与当前聊天不匹配，拒绝写入。' };
  }
  if (bridge.isolationKey !== isolationKey) {
    return { ok: false, error: 'provisional bridge 与当前隔离键不匹配，拒绝写入。' };
  }
  if (!runId || bridge.runId !== runId) {
    return { ok: false, error: 'provisional bridge 拒绝未携带匹配 runId 的写入。' };
  }
  if (saveTargetIndex >= bridge.originalFullCheckpointIndex) {
    return { ok: false, error: `bucket 目标 ${saveTargetIndex} 已到达原 full 边界，必须先执行 bridge finalize。` };
  }
  return { ok: true };
}


export async function establishProvisionalBridge_ACU(
  runId: string,
  selectedSheetKeys: string[],
  rangeStartMessageIndex: number,
  originalFullCheckpointIndex: number,
  options: {
    selectedSheetBaselines?: Record<string, { lastCompletedAiFloor: number; headerOnly: boolean }>;
    templateData?: Record<string, any>;
    chatKey?: string;
    isolationKey?: string;
  } = {},
): Promise<
  | { ok: true; bridge: ManualCatchUpProvisionalBridgeV1_ACU; provisionalRootIndex: number }
  | { ok: false; error: string; diagnosticCode?: string }
> {
  const isolationKey = options.isolationKey ?? getCurrentIsolationKey_ACU();
  const chatKey = options.chatKey ?? currentChatFileIdentifier_ACU;

  return runTableWriteTransaction_ACU({
    source: 'manual_fill',
    reason: 'establishManualCatchUpProvisionalBridge',
    chatKey,
    isolationKey,
    writeSet: [{ kind: 'all' }],
    maintenanceMode: 'exclusive',
  }, async (ctx) => {
    const chat = getChatArray_ACU();
    if (!Array.isArray(chat) || chat.length === 0) {
      return { ok: false, error: '聊天记录为空，无法建立 provisional bridge。' };
    }
    if (getActiveChatStorageIdentity_ACU(chat) !== chatKey) {
      return { ok: false, error: '当前聊天与请求 chatKey 不匹配，拒绝建立 provisional bridge。' };
    }
    if (getCurrentIsolationKey_ACU() !== isolationKey) {
      return { ok: false, error: '当前隔离键与请求不匹配，拒绝建立 provisional bridge。' };
    }
    if (hasActiveProvisionalBridgeAnywhere_ACU(chat)) {
      return { ok: false, error: '已存在 active provisional bridge session，拒绝建立第二个临时根。', diagnosticCode: 'provisional_bridge_conflict' };
    }
    if (!Array.isArray(selectedSheetKeys) || selectedSheetKeys.length === 0) {
      return { ok: false, error: 'provisional bridge 需要至少一个 selected sheet。' };
    }

    const { all: allOriginalFulls, latest: original } = findOriginalFullCheckpoint_ACU(chat, isolationKey);
    if (!original) {
      return { ok: false, error: '未找到正式 full checkpoint，无法建立 provisional bridge。' };
    }
    if (allOriginalFulls.length !== 1) {
      return {
        ok: false,
        error: `存在 ${allOriginalFulls.length} 个 full checkpoint（${allOriginalFulls.map(item => item.messageIndex).join('、')}），provisional bridge 只允许基于唯一正式 full 建立。`,
        diagnosticCode: 'provisional_bridge_multiple_full_checkpoints',
      };
    }
    if (original.messageIndex !== originalFullCheckpointIndex) {
      return { ok: false, error: `原 full checkpoint 楼层与请求不一致：expected=${originalFullCheckpointIndex}, actual=${original.messageIndex}。` };
    }
    if (!Number.isInteger(rangeStartMessageIndex) || rangeStartMessageIndex < 0 || rangeStartMessageIndex >= originalFullCheckpointIndex) {
      return { ok: false, error: `追平起始楼层必须早于原 full 边界：rangeStart=${rangeStartMessageIndex}, originalFull=${originalFullCheckpointIndex}。` };
    }

    const originalFrame = JSON.parse(JSON.stringify(original.frame)) as TableStorageFrameV2_ACU;
    const originalFingerprint = getOriginalFullFrameFingerprint_ACU(originalFrame);
    const checkpoint = originalFrame.checkpoint;
    if (!checkpoint || checkpoint.kind !== 'full') {
      return { ok: false, error: '原 full frame 缺少 checkpoint，无法建立 provisional bridge。' };
    }

    const templateData = options.templateData || {};
    const provisionalData: Record<string, any> = {
      mate: JSON.parse(JSON.stringify(checkpoint.data?.mate ?? { type: 'acu' })),
    };
    for (const [sheetKey, sheetValue] of Object.entries(checkpoint.data || {})) {
      if (!sheetKey.startsWith('sheet_')) continue;
      if (selectedSheetKeys.includes(sheetKey)) continue;
      provisionalData[sheetKey] = JSON.parse(JSON.stringify(sheetValue));
    }
    for (const sheetKey of selectedSheetKeys) {
      const baseline = options.selectedSheetBaselines?.[sheetKey];
      const templateSheet = templateData?.[sheetKey];
      if (baseline && baseline.lastCompletedAiFloor > 0) {
        return {
          ok: false,
          error: `selected sheet ${sheetKey} 在原 full 之前存在已完成历史（lastCompletedAiFloor=${baseline.lastCompletedAiFloor}），但系统无法从持久化重建 start-1 基线；已 blocked，避免用未来状态倒灌过去。`,
          diagnosticCode: 'provisional_baseline_unreconstructable',
        };
      }
      const headerOnly = baseline?.headerOnly !== false;
      const sourceSheet = templateSheet && typeof templateSheet === 'object'
        ? templateSheet
        : checkpoint.data?.[sheetKey];
      if (!sourceSheet || typeof sourceSheet !== 'object') {
        return { ok: false, error: `selected sheet ${sheetKey} 缺少模板/原 full 数据，无法构造 provisional 基线。` };
      }
      const cloned = JSON.parse(JSON.stringify(sourceSheet));
      if (headerOnly && Array.isArray(cloned.content) && cloned.content.length > 1) {
        cloned.content = [cloned.content[0]];
      }
      delete cloned.seedRows;
      provisionalData[sheetKey] = cloned;
    }

    const now = Date.now();
    const provisionalCheckpointResult = buildCanonicalFullCheckpoint_ACU({
      createdAt: now,
      reason: 'manual',
      data: provisionalData as any,
      event: { filledSheetKeys: [], changedSheetKeys: [], groupKeys: [] },
      context: { messageIndex: rangeStartMessageIndex, aiFloor: 1, isolationKey, reason: 'manual' },
    });
    if (!provisionalCheckpointResult.checkpoint) {
      return { ok: false, error: `无法构建 provisional full checkpoint：${provisionalCheckpointResult.error}` };
    }

    const { candidateChat, baseline: candidateBaseline } = cloneChatForCandidate_ACU(chat);
    const provisionalMessage = candidateChat[rangeStartMessageIndex];
    if (!provisionalMessage || provisionalMessage.is_user) {
      return { ok: false, error: `追平起始楼层 ${rangeStartMessageIndex} 不是有效 AI 楼层。` };
    }
    const provisionalContainer = readIsolatedDataContainer_ACU(provisionalMessage) || {};
    const provisionalTagData = isV2TagData_ACU(provisionalContainer[isolationKey])
      ? JSON.parse(JSON.stringify(provisionalContainer[isolationKey]))
      : { _acu_storage_version: 2, storageFrame: { version: 2, logEntries: [] } };
    provisionalTagData.storageFrame = {
      version: 2,
      checkpoint: JSON.parse(JSON.stringify(provisionalCheckpointResult.checkpoint)),
      headRevision: `provisional:${runId}`,
      logEntries: [],
    };
    const bridge: ManualCatchUpProvisionalBridgeV1_ACU = {
      version: 1,
      kind: 'manual_catch_up_provisional_bridge',
      runId,
      chatKey,
      isolationKey,
      selectedSheetKeys: [...selectedSheetKeys],
      rangeStartMessageIndex,
      originalFullCheckpointIndex,
      phase: 'provisional_active',
      originalFullFrameFingerprint: originalFingerprint,
      provisionalRootIndex: rangeStartMessageIndex,
      lastCommittedTargetIndex: -1,
      createdAt: now,
      updatedAt: now,
      originalFullFrame: originalFrame,
    };
    provisionalTagData[MANUAL_CATCH_UP_BRIDGE_FIELD_ACU] = bridge;
    provisionalContainer[isolationKey] = provisionalTagData;
    provisionalMessage.TavernDB_ACU_IsolatedData = provisionalContainer;

    const originalMessage = candidateChat[originalFullCheckpointIndex];
    const originalContainer = readIsolatedDataContainer_ACU(originalMessage) || {};
    const originalTagData = originalContainer[isolationKey];
    if (isV2TagData_ACU(originalTagData)) {
      originalTagData.recoveryBackup = buildProvisionalBridgeRecoveryBackup_ACU(bridge, originalFrame);
      originalTagData.storageFrame = { version: 2, logEntries: [] };
    }
    originalContainer[isolationKey] = originalTagData;
    originalMessage.TavernDB_ACU_IsolatedData = originalContainer;

    try {
      const boundaryStates = await loadTableStatesAtBoundariesFromFramesV2Detailed_ACU(
        candidateChat, isolationKey,
        [rangeStartMessageIndex, originalFullCheckpointIndex - 1, candidateChat.length - 1],
        { updateRuntimeState: false, compatibilityMode: 'disabled' },
      );
      for (const [boundary, replay] of boundaryStates) {
        if (!replay || replay.baseKind !== 'full_checkpoint') {
          return { ok: false, error: `provisional bridge 候选 replay 未建立正式基底：boundary=${boundary}。`, diagnosticCode: 'bridge_replay_mismatch' };
        }
        if (replay.requiresCheckpointConvergence || replay.compatibilityRepairs?.length) {
          return { ok: false, error: `provisional bridge 候选 replay 依赖兼容修复：boundary=${boundary}。`, diagnosticCode: 'bridge_replay_mismatch' };
        }
        for (const [sheetKey, sheetValue] of Object.entries(checkpoint.data || {})) {
          if (!sheetKey.startsWith('sheet_') || selectedSheetKeys.includes(sheetKey)) continue;
          const replaySheet = replay.data?.[sheetKey] as { content?: unknown } | undefined;
          const originalSheet = sheetValue as { content?: unknown } | undefined;
          if (JSON.stringify(replaySheet?.content) !== JSON.stringify(originalSheet?.content)) {
            return { ok: false, error: `provisional bridge 候选 replay 非目标表不一致：${sheetKey}。`, diagnosticCode: 'bridge_replay_mismatch' };
          }
        }
      }
    } catch (error: any) {
      return { ok: false, error: `provisional bridge 候选 replay 验证异常：${error?.message || String(error)}`, diagnosticCode: 'bridge_replay_mismatch' };
    }

    try {
      ctx.assertFresh('establish provisional bridge before chat mutation');
    } catch (error: any) {
      return { ok: false, error: `provisional bridge runtime revision 已过期：${error?.message || String(error)}` };
    }
    let committed: { ok: true; bridge: ManualCatchUpProvisionalBridgeV1_ACU; provisionalRootIndex: number };
    try {
      committed = await ctx.runCommit(async () => {
        ctx.assertFresh('bridge direct chat mutation after commit lock');
        const rollback = applyCandidateTableFieldsToLiveChat_ACU(chat, candidateChat, candidateBaseline, rangeStartMessageIndex, rangeStartMessageIndex);
        try {
          await saveChatToHostStrict_ACU();
          return {
            ok: true as const,
            bridge,
            provisionalRootIndex: rangeStartMessageIndex,
          };
        } catch (error: any) {
          rollback();
          throw error;
        }
      }, [{ kind: 'all' }]);
    } catch (error: any) {
      return { ok: false, error: `provisional bridge 建立严格保存失败：${error?.message || String(error)}` };
    }
    logDebug_ACU(`[ManualCatchUpBridge] 已建立 provisional full checkpoint：runId=${runId}, root=${rangeStartMessageIndex}, originalFull=${originalFullCheckpointIndex}, sheets=${selectedSheetKeys.join('、')}。`);
    return committed;
  });
}


export async function finalizeProvisionalBridge_ACU(
  runId: string,
  options: {
    chatKey?: string;
    isolationKey?: string;
    nextSaveTargetIndex: number;
  },
): Promise<
  | { ok: true; finalizeSummary: { selectedSheetKeys: string[]; originalFullCheckpointIndex: number } }
  | { ok: false; error: string; diagnosticCode?: string }
> {
  const isolationKey = options.isolationKey ?? getCurrentIsolationKey_ACU();
  const chatKey = options.chatKey ?? currentChatFileIdentifier_ACU;

  return runTableWriteTransaction_ACU({
    source: 'manual_fill',
    reason: 'finalizeManualCatchUpProvisionalBridge',
    chatKey,
    isolationKey,
    writeSet: [{ kind: 'all' }],
    maintenanceMode: 'exclusive',
  }, async (ctx) => {
    const chat = getChatArray_ACU();
    const bridge = readActiveProvisionalBridge_ACU(chat, isolationKey);
    if (!bridge) {
      return { ok: false, error: '未找到 active provisional bridge session，无法 finalize。' };
    }
    if (bridge.runId !== runId) {
      return { ok: false, error: `provisional bridge runId 不匹配：expected=${bridge.runId}, actual=${runId}；拒绝汇合。`, diagnosticCode: 'provisional_bridge_conflict' };
    }
    const scopeCheck = assertBridgeScopeMatchesLiveChat_ACU(bridge, chat);
    if (!scopeCheck.ok) {
      const error = (scopeCheck as { ok: false; error: string }).error;
      return { ok: false, error, diagnosticCode: 'provisional_recovery_required' };
    }
    if (bridge.phase !== 'provisional_active') {
      return { ok: false, error: `provisional bridge phase=${bridge.phase} 不允许 finalize。`, diagnosticCode: 'provisional_bridge_conflict' };
    }
    if (options.nextSaveTargetIndex < bridge.originalFullCheckpointIndex) {
      return { ok: false, error: `nextSaveTargetIndex=${options.nextSaveTargetIndex} 尚未到达原 full 边界，不能 finalize。` };
    }

    const boundary = bridge.originalFullCheckpointIndex - 1;
    let replay;
    try {
      replay = await loadTableStateFromFramesV2Detailed_ACU(chat, isolationKey, {
        maxMessageIndex: boundary,
        updateRuntimeState: false,
        compatibilityMode: 'disabled',
      });
    } catch (error: any) {
      return { ok: false, error: `bridge finalize 前 provisional replay 失败：${error?.message || String(error)}`, diagnosticCode: 'bridge_replay_mismatch' };
    }
    if (!replay || replay.baseKind !== 'full_checkpoint' || !replay.data) {
      return { ok: false, error: 'bridge finalize 前 provisional replay 未建立正式基底。', diagnosticCode: 'bridge_replay_mismatch' };
    }
    if (replay.requiresCheckpointConvergence || replay.compatibilityRepairs?.length) {
      return { ok: false, error: 'bridge finalize 前 provisional replay 依赖兼容修复，不能汇合。', diagnosticCode: 'bridge_replay_mismatch' };
    }
    const provisionalSnapshotByKey: Record<string, any> = {};
    for (const sheetKey of bridge.selectedSheetKeys) {
      const sheetData = replay.data[sheetKey];
      if (!sheetData || typeof sheetData !== 'object') {
        return { ok: false, error: `bridge finalize 前 provisional replay 缺少 selected sheet：${sheetKey}。`, diagnosticCode: 'bridge_replay_mismatch' };
      }
      provisionalSnapshotByKey[sheetKey] = JSON.parse(JSON.stringify(sheetData));
    }

    const { candidateChat, baseline: candidateBaseline } = cloneChatForCandidate_ACU(chat);
    const originalMessage = candidateChat[bridge.originalFullCheckpointIndex];
    if (!originalMessage) {
      return { ok: false, error: `原 full checkpoint 楼层 ${bridge.originalFullCheckpointIndex} 不存在，无法恢复原根。` };
    }
    const originalContainer = readIsolatedDataContainer_ACU(originalMessage) || {};
    const originalTagData = isV2TagData_ACU(originalContainer[isolationKey])
      ? JSON.parse(JSON.stringify(originalContainer[isolationKey]))
      : { _acu_storage_version: 2, storageFrame: { version: 2, logEntries: [] } };
    originalTagData.storageFrame = JSON.parse(JSON.stringify(bridge.originalFullFrame));
    delete (originalTagData as Record<string, unknown>)[MANUAL_CATCH_UP_BRIDGE_FIELD_ACU];

    const frame = originalTagData.storageFrame as TableStorageFrameV2_ACU;
    const maxSeq = Math.max(0, ...(frame.logEntries || []).map(entry => Number(entry.seq) || 0));
    const now = Date.now();
    const perSheetCheckpoints = { ...(frame.perSheetCheckpoints || {}) };
    for (const sheetKey of bridge.selectedSheetKeys) {
      const sheetCheckpointResult = buildCanonicalSheetCheckpoint_ACU({
        createdAt: now,
        reason: 'manual',
        sheetKey,
        data: provisionalSnapshotByKey[sheetKey],
        event: { filledSheetKeys: [sheetKey], changedSheetKeys: [sheetKey], groupKeys: [] },
        context: { messageIndex: bridge.originalFullCheckpointIndex, isolationKey, reason: 'manual' },
      });
      if (!sheetCheckpointResult.checkpoint) {
        return { ok: false, error: `bridge finalize 无法构建 selected sheet rebase：${sheetKey}：${sheetCheckpointResult.error}`, diagnosticCode: 'bridge_replay_mismatch' };
      }
      perSheetCheckpoints[sheetKey] = {
        ...sheetCheckpointResult.checkpoint,
        timeline: {
          kind: 'sheet_rebase',
          activateAtMessageIndex: bridge.originalFullCheckpointIndex,
          afterSeq: maxSeq,
        },
      };
    }
    frame.perSheetCheckpoints = perSheetCheckpoints;
    originalContainer[isolationKey] = originalTagData;
    originalMessage.TavernDB_ACU_IsolatedData = originalContainer;

    const cleanupEvidence: Array<{ messageIndex: number; storageFrame: TableStorageFrameV2_ACU }> = [];
    const provisionalRootIndex = bridge.provisionalRootIndex;
    const candidateProvisionalMessage = candidateChat[provisionalRootIndex];
    if (candidateProvisionalMessage) {
      const provisionalContainer = readIsolatedDataContainer_ACU(candidateProvisionalMessage);
      if (provisionalContainer && isV2TagData_ACU(provisionalContainer[isolationKey])) {
        const provisionalTag = provisionalContainer[isolationKey];
        cleanupEvidence.push({
          messageIndex: provisionalRootIndex,
          storageFrame: JSON.parse(JSON.stringify(provisionalTag.storageFrame || { version: 2, logEntries: [] })),
        });
        delete (provisionalTag as unknown as Record<string, unknown>)[MANUAL_CATCH_UP_BRIDGE_FIELD_ACU];
        provisionalTag.storageFrame = { version: 2, logEntries: [] };
        candidateProvisionalMessage.TavernDB_ACU_IsolatedData = provisionalContainer;
      }
    }

    try {
      const boundaryStates = await loadTableStatesAtBoundariesFromFramesV2Detailed_ACU(
        candidateChat, isolationKey,
        [bridge.originalFullCheckpointIndex, candidateChat.length - 1],
        { updateRuntimeState: false, compatibilityMode: 'disabled' },
      );
      for (const [boundary, verifyReplay] of boundaryStates) {
        if (!verifyReplay || verifyReplay.baseKind !== 'full_checkpoint' || !verifyReplay.data) {
          return { ok: false, error: `bridge finalize 候选 replay 未建立正式基底：boundary=${boundary}。`, diagnosticCode: 'bridge_replay_mismatch' };
        }
        if (verifyReplay.requiresCheckpointConvergence || verifyReplay.compatibilityRepairs?.length) {
          return { ok: false, error: `bridge finalize 候选 replay 依赖兼容修复：boundary=${boundary}。`, diagnosticCode: 'bridge_replay_mismatch' };
        }
        for (const sheetKey of bridge.selectedSheetKeys) {
          const verifySheet = verifyReplay.data?.[sheetKey] as { content?: unknown } | undefined;
          const snapshotSheet = provisionalSnapshotByKey[sheetKey] as { content?: unknown } | undefined;
          if (JSON.stringify(verifySheet?.content) !== JSON.stringify(snapshotSheet?.content)) {
            return { ok: false, error: `bridge finalize 后 selected sheet 回放不一致：${sheetKey}。`, diagnosticCode: 'bridge_replay_mismatch' };
          }
        }
        const originalCheckpointData = bridge.originalFullFrame.checkpoint?.data || {};
        for (const [sheetKey, sheetValue] of Object.entries(originalCheckpointData)) {
          if (!sheetKey.startsWith('sheet_') || bridge.selectedSheetKeys.includes(sheetKey)) continue;
          const verifySheet = verifyReplay.data?.[sheetKey] as { content?: unknown } | undefined;
          const originalSheet = sheetValue as { content?: unknown } | undefined;
          if (JSON.stringify(verifySheet?.content) !== JSON.stringify(originalSheet?.content)) {
            return { ok: false, error: `bridge finalize 后非目标表回放不一致：${sheetKey}。`, diagnosticCode: 'bridge_replay_mismatch' };
          }
        }
      }
    } catch (error: any) {
      return { ok: false, error: `bridge finalize 候选 replay 验证异常：${error?.message || String(error)}`, diagnosticCode: 'bridge_replay_mismatch' };
    }

    try {
      ctx.assertFresh('finalize provisional bridge before chat mutation');
    } catch (error: any) {
      return { ok: false, error: `bridge finalize runtime revision 已过期：${error?.message || String(error)}`, diagnosticCode: 'bridge_finalize_failed' };
    }
    let committed: { ok: true; finalizeSummary: { selectedSheetKeys: string[]; originalFullCheckpointIndex: number } };
    try {
      committed = await ctx.runCommit(async () => {
        ctx.assertFresh('bridge direct chat mutation after commit lock');
        const rollback = applyCandidateTableFieldsToLiveChat_ACU(chat, candidateChat, candidateBaseline, bridge.originalFullCheckpointIndex, bridge.originalFullCheckpointIndex);
        try {
          await saveChatToHostStrict_ACU();
          return {
            ok: true as const,
            finalizeSummary: {
              selectedSheetKeys: [...bridge.selectedSheetKeys],
              originalFullCheckpointIndex: bridge.originalFullCheckpointIndex,
            },
          };
        } catch (error: any) {
          rollback();
          throw error;
        }
      }, [{ kind: 'all' }]);
    } catch (error: any) {
      return { ok: false, error: `bridge finalize 严格保存失败：${error?.message || String(error)}`, diagnosticCode: 'bridge_finalize_failed' };
    }
    logDebug_ACU(`[ManualCatchUpBridge] 已原子汇合：runId=${runId}, originalFull=${bridge.originalFullCheckpointIndex}, sheets=${bridge.selectedSheetKeys.join('、')}, cleanup=${cleanupEvidence.length}。`);
    scheduleSummaryVectorMirrorFlushAfterPersist_ACU({
      changedSheetKeys: [...bridge.selectedSheetKeys],
      reason: 'provisional_bridge_finalize',
    });
    return committed;
  });
}


export async function rollbackProvisionalBridge_ACU(
  runId: string,
  options: {
    chatKey?: string;
    isolationKey?: string;
  } = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  const isolationKey = options.isolationKey ?? getCurrentIsolationKey_ACU();
  const chatKey = options.chatKey ?? currentChatFileIdentifier_ACU;

  return runTableWriteTransaction_ACU({
    source: 'manual_fill',
    reason: 'rollbackManualCatchUpProvisionalBridge',
    chatKey,
    isolationKey,
    writeSet: [{ kind: 'all' }],
    maintenanceMode: 'exclusive',
  }, async (ctx) => {
    const chat = getChatArray_ACU();
    const bridge = readActiveProvisionalBridge_ACU(chat, isolationKey);
    if (!bridge) return { ok: true };
    if (bridge.runId !== runId) {
      return { ok: false, error: `provisional bridge runId 不匹配：expected=${bridge.runId}, actual=${runId}。` };
    }
    if (bridge.lastCommittedTargetIndex >= 0) {
      return { ok: false, error: `provisional bridge 已有 ${bridge.lastCommittedTargetIndex + 1} 个已提交 bucket，禁止回滚；请先 finalize。` };
    }
    const scopeCheck = assertBridgeScopeMatchesLiveChat_ACU(bridge, chat);
    if (!scopeCheck.ok) {
      return { ok: false, error: (scopeCheck as { ok: false; error: string }).error };
    }

    const { candidateChat, baseline: candidateBaseline } = cloneChatForCandidate_ACU(chat);
    const originalMessage = candidateChat[bridge.originalFullCheckpointIndex];
    if (!originalMessage) return { ok: false, error: 'rollback 未找到原 full 楼层。' };
    const originalContainer = readIsolatedDataContainer_ACU(originalMessage) || {};
    const originalTagData = isV2TagData_ACU(originalContainer[isolationKey])
      ? JSON.parse(JSON.stringify(originalContainer[isolationKey]))
      : { _acu_storage_version: 2, storageFrame: { version: 2, logEntries: [] } };
    originalTagData.storageFrame = JSON.parse(JSON.stringify(bridge.originalFullFrame));
    delete (originalTagData as Record<string, unknown>)[MANUAL_CATCH_UP_BRIDGE_FIELD_ACU];
    originalContainer[isolationKey] = originalTagData;
    originalMessage.TavernDB_ACU_IsolatedData = originalContainer;

    const provisionalMessage = candidateChat[bridge.provisionalRootIndex];
    if (provisionalMessage) {
      const provisionalContainer = readIsolatedDataContainer_ACU(provisionalMessage);
      if (provisionalContainer && isV2TagData_ACU(provisionalContainer[isolationKey])) {
        const provisionalTag = provisionalContainer[isolationKey];
        delete (provisionalTag as unknown as Record<string, unknown>)[MANUAL_CATCH_UP_BRIDGE_FIELD_ACU];
        provisionalTag.storageFrame = { version: 2, logEntries: [] };
        provisionalMessage.TavernDB_ACU_IsolatedData = provisionalContainer;
      }
    }

    try {
      ctx.assertFresh('rollback provisional bridge before chat mutation');
    } catch (error: any) {
      return { ok: false, error: `provisional bridge rollback runtime revision 已过期：${error?.message || String(error)}` };
    }
    let committed: { ok: true };
    try {
      committed = await ctx.runCommit(async () => {
        ctx.assertFresh('bridge direct chat mutation after commit lock');
        const rollback = applyCandidateTableFieldsToLiveChat_ACU(chat, candidateChat, candidateBaseline, bridge.originalFullCheckpointIndex, null);
        try {
          await saveChatToHostStrict_ACU();
          return { ok: true as const };
        } catch (error: any) {
          rollback();
          throw error;
        }
      }, [{ kind: 'all' }]);
    } catch (error: any) {
      return { ok: false, error: `provisional bridge rollback 严格保存失败：${error?.message || String(error)}` };
    }
    logDebug_ACU(`[ManualCatchUpBridge] 已回滚 provisional bridge：runId=${runId}。`);
    return committed;
  });
}

export async function ensureNoActiveProvisionalBridgeForCurrentScope_ACU(
  options: {
    chatKey?: string;
    isolationKey?: string;
  } = {},
): Promise<
  | { ok: true; action: 'none' | 'rolled_back' | 'finalized' }
  | { ok: false; error: string; recoveryRequired: true }
> {
  const isolationKey = options.isolationKey ?? getCurrentIsolationKey_ACU();
  const chat = getChatArray_ACU();
  if (!Array.isArray(chat) || chat.length === 0) {
    return { ok: true, action: 'none' };
  }

  const currentBridge = readActiveProvisionalBridge_ACU(chat, isolationKey);
  if (currentBridge) {
    return recoverProvisionalBridgeSession_ACU({ chatKey: options.chatKey, isolationKey });
  }

  if (hasActiveProvisionalBridgeAnywhere_ACU(chat)) {
    return {
      ok: false,
      error: '检测到其他隔离键存在 active provisional bridge session；当前作用域无法安全恢复，已阻止写入。请切换回原会话完成汇合/回滚后再操作。',
      recoveryRequired: true,
    };
  }

  return { ok: true, action: 'none' };
}



export async function recoverProvisionalBridgeSession_ACU(
  options: {
    chatKey?: string;
    isolationKey?: string;
  } = {},
): Promise<
  | { ok: true; action: 'none' | 'rolled_back' | 'finalized' }
  | { ok: false; error: string; recoveryRequired: true }
> {
  const isolationKey = options.isolationKey ?? getCurrentIsolationKey_ACU();
  const chat = getChatArray_ACU();
  const bridge = readActiveProvisionalBridge_ACU(chat, isolationKey);
  if (!bridge) return { ok: true, action: 'none' };

  const validation = validateProvisionalBridge_ACU(bridge);
  if (!validation.valid) {
    return { ok: false, error: `provisional bridge 结构非法，无法自动恢复：${validation.error}`, recoveryRequired: true };
  }
  const scopeCheck = assertBridgeScopeMatchesLiveChat_ACU(bridge, chat);
  if (!scopeCheck.ok) {
    return { ok: false, error: (scopeCheck as { ok: false; error: string }).error, recoveryRequired: true };
  }

  if (bridge.lastCommittedTargetIndex < 0) {
    const rollback = await rollbackProvisionalBridge_ACU(bridge.runId, { isolationKey });
    if (!rollback.ok) {
      return { ok: false, error: (rollback as { ok: false; error: string }).error, recoveryRequired: true };
    }
    logWarn_ACU(`[ManualCatchUpBridge] 崩溃残留自动回滚：runId=${bridge.runId}（零提交）。`);
    return { ok: true, action: 'rolled_back' };
  }

  const finalize = await finalizeProvisionalBridge_ACU(bridge.runId, {
    isolationKey,
    nextSaveTargetIndex: bridge.originalFullCheckpointIndex,
  });
  if (!finalize.ok) {
    return { ok: false, error: (finalize as { ok: false; error: string; diagnosticCode?: string }).error, recoveryRequired: true };
  }
  logWarn_ACU(`[ManualCatchUpBridge] 崩溃残留自动 finalize：runId=${bridge.runId}（${bridge.lastCommittedTargetIndex + 1} 个已提交 bucket）。`);
  return { ok: true, action: 'finalized' };
}
