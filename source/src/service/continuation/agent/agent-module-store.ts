
import { getChatArray_ACU, saveChatToHostStrict_ACU } from '../../../data/gateways/chat-gateway';
import { isAiFloor_ACU } from '../../../shared/ai-floor';
import { getActiveChatStorageIdentity_ACU } from '../../../data/storage/chat-history';
import { findLatestTableFullCheckpointIndex_ACU } from '../../chat/material-checkpoint-sync';
import {
  foldAgentModuleSnapshot_ACU,
  planAgentModuleFieldWrite_ACU,
  planAgentModuleSnapshotWrite_ACU,
  readMessageSwipeId_ACU,
  type AgentModuleFoldResult_ACU,
  type AgentModuleFrameDeps_ACU,
} from './agent-module-frame';
import { materializeAgentModuleSqlView_ACU } from './agent-module-sql-view';
import {
  parseAgentModuleSqlFieldWrites_ACU,
  type AgentModuleSqlFieldIntent_ACU,
  type AgentModuleSqlFieldRejection_ACU,
} from './agent-protocol';
import { ContinuationValidationError_ACU, createContinuationError_ACU } from '../model';
import { applyAgentModuleDelta_ACU, applyAgentWebRefsDelta_ACU } from './agent-transaction';
import {
  AGENT_BLOCK_CHAR_LIMIT_ACU,
  AGENT_CHRONOLOGY_PRECISIONS_ACU,
  AGENT_HOOK_IMPORTANCES_ACU,
  AGENT_HOOK_STATUSES_ACU,
  AGENT_HOT_HOOK_LIMIT_ACU,
  AGENT_MATERIAL_COMPLETION_STATES_ACU,
  AGENT_MODULE_FIELD_ACU,
  AGENT_MODULE_FIELD_MATRIX_ACU,
  AGENT_MODULE_SCHEMA_VERSION_ACU,
  AGENT_MODULE_SCHEMA_VERSION_V1_ACU,
  AGENT_MODULE_SCHEMA_VERSION_V2_ACU,
  AGENT_PENDING_FIX_CAP_ACU,
  AGENT_PENDING_FIX_SOURCES_ACU,
  AGENT_REVEAL_STATUSES_ACU,
  AGENT_STORY_ARC_SCOPES_ACU,
  AGENT_STORY_ARC_STATUSES_ACU,
  AGENT_VOLUME_NARRATIVE_ROLES_ACU,
  AGENT_WEB_REF_SOURCES_ACU,
  AGENT_WEB_REF_STATUSES_ACU,
  type AgentChronologyEntry_ACU,
  type AgentConstraintEntry_ACU,
  type AgentHookEntry_ACU,
  type AgentInfoGapEntry_ACU,
  type AgentMaterialCompletionRecord_ACU,
  type AgentModuleFieldRecord_ACU,
  type AgentModuleFieldSnapshot_ACU,
  type AgentModuleFieldUpserts_ACU,
  type AgentModuleSnapshot_ACU,
  type AgentModuleDelta_ACU,
  type AgentModuleWriterRole_ACU,
  type AgentPendingFix_ACU,
  type AgentWebRefResolvedItem_ACU,
  type AgentSettlementBoundary_ACU,
  type AgentStoryArcEntry_ACU,
  type AgentSubagentName_ACU,
  type AgentWebRefEntry_ACU,
  type AgentWritableModule_ACU,
  isAgentWritableModule_ACU,
} from './agent-model';

const IMPORTANCE_WEIGHTS_ACU: Record<string, number> = { high: 3, mid: 2, low: 1 };

function isRecord_ACU(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readText_ACU(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function readIndex_ACU(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : -1;
}

function chatPrefixFingerprint_ACU(messages: any[], throughIndex: number): string {
  const end = Math.min(Math.max(throughIndex, -1), messages.length - 1);
  let hash = 2166136261;
  const add = (text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    hash ^= 0x1f;
    hash = Math.imul(hash, 16777619);
  };
  add(`count:${end + 1}`);
  for (let index = 0; index <= end; index += 1) {
    const message = isRecord_ACU(messages[index]) ? messages[index] : {};
    const stableId = message.message_id ?? message.id ?? '';
    add(`${index}:${String(stableId)}:${String(message.role ?? '')}:${message.is_user ? 1 : 0}:${message.is_system ? 1 : 0}:${readText_ACU(message.mes)}`);
  }
  return `${end + 1}:${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export function refreshAgentModuleSnapshotChatPrefix_ACU(snapshot: AgentModuleSnapshot_ACU, chat: any[]): AgentModuleSnapshot_ACU {
  return {
    ...snapshot,
    settledPrefixFingerprint: chatPrefixFingerprint_ACU(chat, snapshot.settledThroughIndex),
  };
}

export function alignAgentModuleSnapshotToFloor_ACU(
  snapshot: AgentModuleSnapshot_ACU,
  chat: any[],
  targetIndex: number,
): AgentModuleSnapshot_ACU {
  if (snapshot.settledThroughIndex <= targetIndex) return snapshot;
  if (!isChatPrefixCompatible_ACU(snapshot, chat)) {
    throw new ContinuationValidationError_ACU(createContinuationError_ACU(
      'CONTINUATION_AGENT_SNAPSHOT_INVALID',
      'agent_persist',
      '资料快照引用的聊天前缀已变化，拒绝写入以避免删楼后按旧下标结算',
      false,
      { targetIndex, settledThroughIndex: snapshot.settledThroughIndex },
    ));
  }
  return refreshAgentModuleSnapshotChatPrefix_ACU({ ...snapshot, settledThroughIndex: targetIndex }, chat);
}

function isChatPrefixCompatible_ACU(snapshot: AgentModuleSnapshot_ACU, messages: any[]): boolean {
  if (!snapshot.settledPrefixFingerprint) return true;
  return snapshot.settledPrefixFingerprint === chatPrefixFingerprint_ACU(messages, snapshot.settledThroughIndex);
}

function readEnum_ACU(value: unknown, allowed: readonly string[], fallback: string): string {
  return typeof value === 'string' && allowed.includes(value) ? value : fallback;
}

export function buildEmptyAgentModuleSnapshot_ACU(): AgentModuleSnapshot_ACU {
  return {
    schemaVersion: AGENT_MODULE_SCHEMA_VERSION_ACU,
    settledThroughIndex: -1,
    updatedAt: 0,
    revisions: { hooks: 0, infoGap: 0, constraints: 0, storyArc: 0, chronology: 0, webRefs: 0, userRequirements: 0 },
    hooks: [],
    infoGap: [],
    constraints: [],
    storyArc: [],
    chronology: [],
    webRefs: [],
    userRequirements: [],
    materialCompletion: { state: 'legacy_unknown', rangeStartIndex: -1, rangeEndIndex: -1, modules: {}, updatedAt: 0 },
    pendingFixes: [],
  };
}

export function normalizeEvidenceIndexes_ACU(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  const indexes: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 0) return null;
    indexes.push(item);
  }
  return [...new Set(indexes)].sort((left, right) => left - right);
}

export function normalizeStageNumbers_ACU(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const numbers = value.filter((item): item is number => typeof item === 'number' && Number.isInteger(item) && item >= 1);
  return [...new Set(numbers)].sort((left, right) => left - right);
}

function validateHookEntry_ACU(raw: unknown): AgentHookEntry_ACU | null {
  if (!isRecord_ACU(raw)) return null;
  const id = readText_ACU(raw.id).trim();
  const summary = readText_ACU(raw.summary).trim();
  if (!id || !summary) return null;
  return {
    id,
    summary,
    status: readEnum_ACU(raw.status, AGENT_HOOK_STATUSES_ACU, 'planted') as AgentHookEntry_ACU['status'],
    importance: readEnum_ACU(raw.importance, AGENT_HOOK_IMPORTANCES_ACU, 'mid') as AgentHookEntry_ACU['importance'],
    plantedIndex: readIndex_ACU(raw.plantedIndex),
    updatedIndex: readIndex_ACU(raw.updatedIndex),
    plannedPayoff: readText_ACU(raw.plannedPayoff),
    retired: raw.retired === true,
    retiredReason: readText_ACU(raw.retiredReason),
  };
}

function validateInfoGapEntry_ACU(raw: unknown): AgentInfoGapEntry_ACU | null {
  if (!isRecord_ACU(raw)) return null;
  const id = readText_ACU(raw.id).trim();
  const topic = readText_ACU(raw.topic).trim();
  if (!id || !topic) return null;
  const knowledge = Array.isArray(raw.characterKnowledge) ? raw.characterKnowledge : [];
  const revealStatus = readEnum_ACU(raw.revealStatus, AGENT_REVEAL_STATUSES_ACU, 'unrevealed') as AgentInfoGapEntry_ACU['revealStatus'];
  const revealIndex = readIndex_ACU(raw.revealIndex);
  return {
    id,
    topic,
    objectiveFact: readText_ACU(raw.objectiveFact),
    readerKnown: readText_ACU(raw.readerKnown),
    characterKnowledge: knowledge.flatMap(item => {
      if (!isRecord_ACU(item)) return [];
      const name = readText_ACU(item.name).trim();
      return name ? [{ name, knows: readText_ACU(item.knows) }] : [];
    }),
    revealStatus,
    revealIndex: revealStatus === 'unrevealed' || revealIndex < 0 ? null : revealIndex,
    retired: raw.retired === true,
    retiredReason: readText_ACU(raw.retiredReason),
  };
}

function readOptionalStoryArcText_ACU(raw: Record<string, unknown>, key: string): string | undefined | null {
  if (!Object.prototype.hasOwnProperty.call(raw, key)) return undefined;
  return typeof raw[key] === 'string' ? raw[key].trim() : null;
}

function readOptionalStoryArcTextList_ACU(raw: Record<string, unknown>, key: string): string[] | undefined | null {
  if (!Object.prototype.hasOwnProperty.call(raw, key)) return undefined;
  const value = raw[key];
  if (!Array.isArray(value)) return null;
  const normalized: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) return null;
    normalized.push(item.trim());
  }
  return normalized;
}

function readOptionalTargetStageRange_ACU(raw: Record<string, unknown>): { min: number; max: number } | undefined | null {
  if (!Object.prototype.hasOwnProperty.call(raw, 'targetStageRange')) return undefined;
  const value = raw.targetStageRange;
  if (!isRecord_ACU(value)) return null;
  const { min, max } = value;
  if (!Number.isInteger(min) || (min as number) < 1 || !Number.isInteger(max) || (max as number) < 1 || (min as number) > (max as number)) return null;
  return { min: min as number, max: max as number };
}

function validateStoryArcEntry_ACU(raw: unknown): AgentStoryArcEntry_ACU | null {
  if (!isRecord_ACU(raw)) return null;
  const id = readText_ACU(raw.id).trim();
  const title = readText_ACU(raw.title).trim();
  if (!id || !title) return null;
  const narrativeRole = Object.prototype.hasOwnProperty.call(raw, 'narrativeRole')
    ? readEnum_ACU(raw.narrativeRole, AGENT_VOLUME_NARRATIVE_ROLES_ACU, '')
    : undefined;
  const targetStageRange = readOptionalTargetStageRange_ACU(raw);
  const targetTimeSpan = readOptionalStoryArcText_ACU(raw, 'targetTimeSpan');
  const progressCeiling = readOptionalStoryArcText_ACU(raw, 'progressCeiling');
  const sustainingThreads = readOptionalStoryArcTextList_ACU(raw, 'sustainingThreads');
  const payoffTargets = readOptionalStoryArcTextList_ACU(raw, 'payoffTargets');
  const completionRationale = readOptionalStoryArcText_ACU(raw, 'completionRationale');
  if (narrativeRole === '' || targetStageRange === null || targetTimeSpan === null || progressCeiling === null || sustainingThreads === null || payoffTargets === null || completionRationale === null) return null;
  return {
    id,
    scope: readEnum_ACU(raw.scope, AGENT_STORY_ARC_SCOPES_ACU, 'volume') as AgentStoryArcEntry_ACU['scope'],
    title,
    direction: readText_ACU(raw.direction),
    escalation: readText_ACU(raw.escalation),
    withheld: readText_ACU(raw.withheld),
    status: readEnum_ACU(raw.status, AGENT_STORY_ARC_STATUSES_ACU, 'planned') as AgentStoryArcEntry_ACU['status'],
    stageNumbers: normalizeStageNumbers_ACU(raw.stageNumbers),
    completionStageNumber: typeof raw.completionStageNumber === 'number' && Number.isInteger(raw.completionStageNumber) && raw.completionStageNumber >= 1 ? raw.completionStageNumber : null,
    completionState: readText_ACU(raw.completionState),
    continuationRationale: readText_ACU(raw.continuationRationale),
    narrativeRole: narrativeRole as AgentStoryArcEntry_ACU['narrativeRole'],
    targetStageRange,
    targetTimeSpan,
    progressCeiling,
    sustainingThreads,
    payoffTargets,
    completionRationale,
    retired: raw.retired === true,
    retiredReason: readText_ACU(raw.retiredReason),
  };
}

function validateChronologyEntry_ACU(raw: unknown): AgentChronologyEntry_ACU | null {
  if (!isRecord_ACU(raw)) return null;
  const id = readText_ACU(raw.id).trim();
  const anchor = readText_ACU(raw.anchor).trim();
  const elapsed = readText_ACU(raw.elapsed).trim();
  const transition = readText_ACU(raw.transition).trim();
  if (!id || !anchor || !elapsed || !transition) return null;
  const precision = typeof raw.precision === 'string' && (AGENT_CHRONOLOGY_PRECISIONS_ACU as readonly string[]).includes(raw.precision) ? raw.precision : null;
  if (!precision) return null;
  const evidenceIndexes = normalizeEvidenceIndexes_ACU(raw.evidenceIndexes);
  if (!evidenceIndexes || !evidenceIndexes.length) return null;
  const updatedIndex = readIndex_ACU(raw.updatedIndex);
  if (updatedIndex < 0) return null;
  const retired = raw.retired === true;
  const retiredReason = readText_ACU(raw.retiredReason);
  if (retired && !retiredReason.trim()) return null;
  return {
    id,
    anchor,
    elapsed,
    precision: precision as AgentChronologyEntry_ACU['precision'],
    transition,
    evidenceIndexes,
    updatedIndex,
    retired,
    retiredReason,
  };
}

function validateConstraintEntry_ACU(raw: unknown): AgentConstraintEntry_ACU | null {
  if (!isRecord_ACU(raw)) return null;
  const id = readText_ACU(raw.id).trim();
  const text = readText_ACU(raw.text).trim();
  if (!id || !text) return null;
  return { id, text, reason: readText_ACU(raw.reason), createdIndex: readIndex_ACU(raw.createdIndex) };
}

function validateUserRequirementLine_ACU(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  return text ? text : null;
}

export function firstSentence_ACU(text: string): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const cut = flat.split(/(?<=[。！？!?\.])\s*|\n/)[0] ?? flat;
  return cut.length > 80 ? `${cut.slice(0, 80)}…` : cut;
}

export function validateWebRefEntry_ACU(raw: unknown): AgentWebRefEntry_ACU | null {
  if (!isRecord_ACU(raw)) return null;
  const id = readText_ACU(raw.id).trim();
  const title = readText_ACU(raw.title).trim();
  const url = readText_ACU(raw.url).trim();
  if (!id || !title || !url) return null;
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((item): item is string => typeof item === 'string' && !!item.trim()).map(item => item.trim())
    : [];
  return {
    id,
    title,
    source: readEnum_ACU(raw.source, AGENT_WEB_REF_SOURCES_ACU, 'web') as AgentWebRefEntry_ACU['source'],
    url,
    query: readText_ACU(raw.query),
    tags,
    brief: readText_ACU(raw.brief).trim() || firstSentence_ACU(readText_ACU(raw.summary)),
    summary: readText_ACU(raw.summary),
    sourceStatus: readEnum_ACU(raw.sourceStatus, AGENT_WEB_REF_STATUSES_ACU, 'unavailable') as AgentWebRefEntry_ACU['sourceStatus'],
    fetchedAt: typeof raw.fetchedAt === 'number' && raw.fetchedAt >= 0 ? raw.fetchedAt : 0,
    retired: raw.retired === true,
    retiredReason: readText_ACU(raw.retiredReason),
  };
}

export function validateAgentModuleSnapshot_ACU(raw: unknown): AgentModuleSnapshot_ACU | null {
  if (!isRecord_ACU(raw)) return null;
  if (raw.schemaVersion !== AGENT_MODULE_SCHEMA_VERSION_V1_ACU && raw.schemaVersion !== AGENT_MODULE_SCHEMA_VERSION_V2_ACU && raw.schemaVersion !== AGENT_MODULE_SCHEMA_VERSION_ACU) return null;
  const legacy = raw.schemaVersion !== AGENT_MODULE_SCHEMA_VERSION_ACU;
  const updatedAt = typeof raw.updatedAt === 'number' && raw.updatedAt >= 0 ? raw.updatedAt : 0;
  if (!isRecord_ACU(raw.revisions)) return null;
  if (!Array.isArray(raw.hooks) || !Array.isArray(raw.infoGap) || !Array.isArray(raw.constraints)) return null;
  const settledThroughIndex = readIndex_ACU(raw.settledThroughIndex);
  if (settledThroughIndex < 0) return null;
  if (Object.prototype.hasOwnProperty.call(raw, 'storyArc') && !Array.isArray(raw.storyArc)) return null;
  const storyArc = Array.isArray(raw.storyArc) ? raw.storyArc : [];
  const validatedStoryArc = storyArc.map(validateStoryArcEntry_ACU);
  if (validatedStoryArc.some(entry => entry === null)) return null;
  if (Object.prototype.hasOwnProperty.call(raw, 'chronology') && !Array.isArray(raw.chronology)) return null;
  const chronology = Array.isArray(raw.chronology) ? raw.chronology : [];
  const validatedChronology = chronology.map(validateChronologyEntry_ACU);
  if (validatedChronology.some(entry => entry === null)) return null;
  if (Object.prototype.hasOwnProperty.call(raw, 'webRefs') && !Array.isArray(raw.webRefs)) return null;
  const webRefs = Array.isArray(raw.webRefs) ? raw.webRefs : [];
  if (Object.prototype.hasOwnProperty.call(raw, 'userRequirements') && !Array.isArray(raw.userRequirements)) return null;
  const userRequirementsRaw = Array.isArray(raw.userRequirements) ? raw.userRequirements : [];
  const validatedUserRequirements = userRequirementsRaw.map(validateUserRequirementLine_ACU);
  if (validatedUserRequirements.some(entry => entry === null)) return null;
  const pendingPresent = Object.prototype.hasOwnProperty.call(raw, 'pendingFixes');
  const pendingFixes = validatePendingFixes_ACU(raw.pendingFixes, pendingPresent, legacy, updatedAt);
  if (!pendingFixes) return null;
  const completionPresent = Object.prototype.hasOwnProperty.call(raw, 'materialCompletion');
  const materialCompletion = validateMaterialCompletion_ACU(raw.materialCompletion, completionPresent, legacy, updatedAt);
  if (!materialCompletion) return null;
  const settlementBoundary = validateSettlementBoundary_ACU(raw.settlementBoundary);
  if (settlementBoundary === null) return null;
  return {
    schemaVersion: AGENT_MODULE_SCHEMA_VERSION_ACU,
    settledThroughIndex,
    ...(typeof raw.settledPrefixFingerprint === 'string' && raw.settledPrefixFingerprint
      ? { settledPrefixFingerprint: raw.settledPrefixFingerprint }
      : {}),
    updatedAt,
    revisions: {
      hooks: Math.max(0, readIndex_ACU(raw.revisions.hooks)),
      infoGap: Math.max(0, readIndex_ACU(raw.revisions.infoGap)),
      constraints: Math.max(0, readIndex_ACU(raw.revisions.constraints)),
      storyArc: Math.max(0, readIndex_ACU(raw.revisions.storyArc)),
      chronology: Math.max(0, readIndex_ACU(raw.revisions.chronology)),
      webRefs: Math.max(0, readIndex_ACU(raw.revisions.webRefs)),
      userRequirements: Math.max(0, readIndex_ACU(raw.revisions.userRequirements)),
    },
    hooks: raw.hooks.flatMap(item => { const entry = validateHookEntry_ACU(item); return entry ? [entry] : []; }),
    infoGap: raw.infoGap.flatMap(item => { const entry = validateInfoGapEntry_ACU(item); return entry ? [entry] : []; }),
    constraints: raw.constraints.flatMap(item => { const entry = validateConstraintEntry_ACU(item); return entry ? [entry] : []; }),
    storyArc: validatedStoryArc as AgentStoryArcEntry_ACU[],
    chronology: validatedChronology as AgentChronologyEntry_ACU[],
    webRefs: webRefs.flatMap(item => { const entry = validateWebRefEntry_ACU(item); return entry ? [entry] : []; }),
    userRequirements: validatedUserRequirements as string[],
    materialCompletion,
    pendingFixes,
    ...(settlementBoundary ? { settlementBoundary } : {}),
  };
}

function readRangeIndex_ACU(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= -1 ? value : null;
}

function validateMaterialCompletion_ACU(raw: unknown, present: boolean, legacy: boolean, fallbackUpdatedAt: number): AgentMaterialCompletionRecord_ACU | null {
  if (!present) return legacy
    ? { state: 'legacy_unknown', rangeStartIndex: -1, rangeEndIndex: -1, modules: {}, updatedAt: fallbackUpdatedAt }
    : null;
  if (!isRecord_ACU(raw) || !AGENT_MATERIAL_COMPLETION_STATES_ACU.includes(raw.state as any)) return null;
  const rangeStartIndex = readRangeIndex_ACU(raw.rangeStartIndex);
  const rangeEndIndex = readRangeIndex_ACU(raw.rangeEndIndex);
  if (rangeStartIndex === null || rangeEndIndex === null || (rangeStartIndex === -1) !== (rangeEndIndex === -1) || rangeEndIndex < rangeStartIndex) return null;
  if (!isRecord_ACU(raw.modules)) return null;
  const modules: AgentMaterialCompletionRecord_ACU['modules'] = {};
  for (const [module, state] of Object.entries(raw.modules)) {
    if (!isAgentWritableModule_ACU(module) || !AGENT_MATERIAL_COMPLETION_STATES_ACU.includes(state as any)) return null;
    modules[module] = state as AgentMaterialCompletionRecord_ACU['state'];
  }
  if (typeof raw.updatedAt !== 'number' || !Number.isInteger(raw.updatedAt) || raw.updatedAt < 0) return null;
  return { state: raw.state as AgentMaterialCompletionRecord_ACU['state'], rangeStartIndex, rangeEndIndex, modules, updatedAt: raw.updatedAt };
}

function validatePendingFixes_ACU(raw: unknown, present: boolean, legacy: boolean, fallbackUpdatedAt: number): AgentPendingFix_ACU[] | null {
  if (!present) return [];
  if (!Array.isArray(raw) || raw.length > AGENT_PENDING_FIX_CAP_ACU) return null;
  const fixes: AgentPendingFix_ACU[] = [];
  for (const item of raw) {
    if (!isRecord_ACU(item) || !isAgentWritableModule_ACU(item.module)) return null;
    if (typeof item.attempts !== 'number' || !Number.isInteger(item.attempts) || item.attempts < 1 || item.attempts > 99) return null;
    if (typeof item.firstFailedAtIndex !== 'number' || !Number.isInteger(item.firstFailedAtIndex) || item.firstFailedAtIndex < -1) return null;
    if (!Array.isArray(item.violations) || item.violations.length > 32) return null;
    const violations: AgentPendingFix_ACU['violations'] = [];
    for (const violation of item.violations) {
      if (!isRecord_ACU(violation) || typeof violation.path !== 'string' || typeof violation.message !== 'string' || !violation.message.trim()) return null;
      violations.push({ path: violation.path, message: violation.message });
    }
    if (typeof item.agentName !== 'string' || !item.agentName.trim() || typeof item.lastError !== 'string' || !item.lastError.trim()) return null;
    const source = AGENT_PENDING_FIX_SOURCES_ACU.includes(item.source as any) ? item.source as AgentPendingFix_ACU['source'] : legacy ? 'transaction_rejected' : null;
    const completion = item.completion === 'partial' || item.completion === 'failed' ? item.completion : legacy ? 'failed' : null;
    const rangeStartIndex = readRangeIndex_ACU(item.rangeStartIndex ?? (legacy ? item.firstFailedAtIndex : undefined));
    const rangeEndIndex = readRangeIndex_ACU(item.rangeEndIndex ?? (legacy ? item.firstFailedAtIndex : undefined));
    const acceptedKeys = Array.isArray(item.acceptedKeys)
      ? item.acceptedKeys.filter((value): value is string => typeof value === 'string' && !!value.trim())
      : legacy ? [] : null;
    const createdAt = typeof item.createdAt === 'number' && Number.isInteger(item.createdAt) && item.createdAt >= 0
      ? item.createdAt : legacy ? fallbackUpdatedAt : null;
    const updatedAt = typeof item.updatedAt === 'number' && Number.isInteger(item.updatedAt) && item.updatedAt >= 0
      ? item.updatedAt : legacy ? fallbackUpdatedAt : null;
    if (!source || !completion || rangeStartIndex === null || rangeEndIndex === null || rangeEndIndex < rangeStartIndex || !acceptedKeys || createdAt === null || updatedAt === null || updatedAt < createdAt) return null;
    fixes.push({
      module: item.module,
      agentName: item.agentName,
      violations,
      attempts: item.attempts,
      firstFailedAtIndex: item.firstFailedAtIndex,
      lastError: item.lastError,
      source,
      completion,
      rangeStartIndex,
      rangeEndIndex,
      acceptedKeys: [...new Set(acceptedKeys)],
      createdAt,
      updatedAt,
    });
  }
  return fixes;
}

function validateSettlementBoundary_ACU(raw: unknown): AgentSettlementBoundary_ACU | null | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord_ACU(raw) || typeof raw.startIndex !== 'number' || !Number.isInteger(raw.startIndex) || raw.startIndex < 0
    || typeof raw.userMessageId !== 'number' || !Number.isInteger(raw.userMessageId) || raw.userMessageId < 1
    || typeof raw.reason !== 'string' || !raw.reason.trim()
    || typeof raw.updatedAt !== 'number' || !Number.isInteger(raw.updatedAt) || raw.updatedAt < 0) return null;
  const skippedPendingFixes = validatePendingFixes_ACU(raw.skippedPendingFixes, true, false, raw.updatedAt);
  if (!skippedPendingFixes) return null;
  return {
    startIndex: raw.startIndex,
    userMessageId: raw.userMessageId,
    reason: raw.reason,
    updatedAt: raw.updatedAt,
    skippedPendingFixes,
  };
}

export function salvageAgentModuleSnapshot_ACU(raw: unknown): { snapshot: AgentModuleSnapshot_ACU; problems: string[] } | null {
  if (!isRecord_ACU(raw)) return null;
  const problems: string[] = [];
  if (raw.schemaVersion !== AGENT_MODULE_SCHEMA_VERSION_V1_ACU && raw.schemaVersion !== AGENT_MODULE_SCHEMA_VERSION_V2_ACU && raw.schemaVersion !== AGENT_MODULE_SCHEMA_VERSION_ACU) {
    problems.push(`schemaVersion=${String(raw.schemaVersion)} 与当前 ${AGENT_MODULE_SCHEMA_VERSION_ACU} 不一致`);
  }
  const revisions = isRecord_ACU(raw.revisions) ? raw.revisions : {};
  const pick = <T>(list: unknown, validate: (item: unknown) => T | null, label: string): T[] => {
    if (!Array.isArray(list)) { if (list !== undefined) problems.push(`${label} 不是数组`); return []; }
    const kept: T[] = [];
    list.forEach((item, index) => { const entry = validate(item); if (entry) kept.push(entry); else problems.push(`${label}[${index}] 结构非法，已丢弃`); });
    return kept;
  };
  const settledThroughIndex = readIndex_ACU(raw.settledThroughIndex);
  if (settledThroughIndex < 0) problems.push(`settledThroughIndex=${String(raw.settledThroughIndex)} 非法，按 0 处理`);
  const updatedAt = typeof raw.updatedAt === 'number' && raw.updatedAt >= 0 ? raw.updatedAt : 0;
  const legacy = raw.schemaVersion !== AGENT_MODULE_SCHEMA_VERSION_ACU;
  const pendingPresent = Object.prototype.hasOwnProperty.call(raw, 'pendingFixes');
  const pendingFixes = validatePendingFixes_ACU(raw.pendingFixes, pendingPresent, legacy, updatedAt);
  if (!pendingFixes) problems.push('pendingFixes 结构非法，已按空数组读取');
  const completionPresent = Object.prototype.hasOwnProperty.call(raw, 'materialCompletion');
  const materialCompletion = validateMaterialCompletion_ACU(raw.materialCompletion, completionPresent, legacy, updatedAt);
  if (!materialCompletion) problems.push('materialCompletion 结构非法，已按 legacy_unknown 读取');
  const settlementBoundary = validateSettlementBoundary_ACU(raw.settlementBoundary);
  if (settlementBoundary === null) problems.push('settlementBoundary 结构非法，已按无追溯边界读取');
  const snapshot: AgentModuleSnapshot_ACU = {
    schemaVersion: AGENT_MODULE_SCHEMA_VERSION_ACU,
    settledThroughIndex: Math.max(0, settledThroughIndex),
    ...(typeof raw.settledPrefixFingerprint === 'string' && raw.settledPrefixFingerprint
      ? { settledPrefixFingerprint: raw.settledPrefixFingerprint }
      : {}),
    updatedAt,
    revisions: {
      hooks: Math.max(0, readIndex_ACU(revisions.hooks)),
      infoGap: Math.max(0, readIndex_ACU(revisions.infoGap)),
      constraints: Math.max(0, readIndex_ACU(revisions.constraints)),
      storyArc: Math.max(0, readIndex_ACU(revisions.storyArc)),
      chronology: Math.max(0, readIndex_ACU(revisions.chronology)),
      webRefs: Math.max(0, readIndex_ACU(revisions.webRefs)),
      userRequirements: Math.max(0, readIndex_ACU(revisions.userRequirements)),
    },
    hooks: pick(raw.hooks, validateHookEntry_ACU, 'hooks'),
    infoGap: pick(raw.infoGap, validateInfoGapEntry_ACU, 'infoGap'),
    constraints: pick(raw.constraints, validateConstraintEntry_ACU, 'constraints'),
    storyArc: pick(raw.storyArc, validateStoryArcEntry_ACU, 'storyArc'),
    chronology: pick(raw.chronology, validateChronologyEntry_ACU, 'chronology'),
    webRefs: pick(raw.webRefs, validateWebRefEntry_ACU, 'webRefs'),
    userRequirements: pick(raw.userRequirements, validateUserRequirementLine_ACU, 'userRequirements'),
    materialCompletion: materialCompletion ?? { state: 'legacy_unknown', rangeStartIndex: -1, rangeEndIndex: -1, modules: {}, updatedAt },
    pendingFixes: pendingFixes ?? [],
    ...(settlementBoundary ? { settlementBoundary } : {}),
  };
  return { snapshot, problems };
}

export interface AgentModuleSnapshotReadDiagnostics_ACU {
  candidates: Array<{ index: number; valid: boolean; problems: string[] }>;
  adoptedIndex: number | null;
  salvaged: boolean;
  checkpointIndex: number | null;
  foldedDeltaCount: number;
}

let lastReadDiagnostics_ACU: AgentModuleSnapshotReadDiagnostics_ACU = {
  candidates: [],
  adoptedIndex: null,
  salvaged: false,
  checkpointIndex: null,
  foldedDeltaCount: 0,
};

const AGENT_MODULE_FRAME_DEPS_ACU: AgentModuleFrameDeps_ACU = Object.freeze({
  validateSnapshot: validateAgentModuleSnapshot_ACU,
  salvageSnapshot: salvageAgentModuleSnapshot_ACU,
  emptySnapshot: buildEmptyAgentModuleSnapshot_ACU,
  isSnapshotPrefixCompatible: (snapshot: AgentModuleSnapshot_ACU, chat: readonly unknown[]) => isChatPrefixCompatible_ACU(snapshot, chat as any[]),
  alignSnapshotToFloor: (snapshot: AgentModuleSnapshot_ACU, chat: readonly unknown[], floor: number) => {
    if (snapshot.settledThroughIndex <= floor) return snapshot;
    if (!isChatPrefixCompatible_ACU(snapshot, chat as any[])) return null;
    return refreshAgentModuleSnapshotChatPrefix_ACU({ ...snapshot, settledThroughIndex: floor }, chat as any[]);
  },
  restampPrefix: (snapshot: AgentModuleSnapshot_ACU, chat: readonly unknown[]) =>
    refreshAgentModuleSnapshotChatPrefix_ACU(snapshot, chat as any[]),
});

export function agentModuleFrameDeps_ACU(): AgentModuleFrameDeps_ACU {
  return AGENT_MODULE_FRAME_DEPS_ACU;
}

export function readAgentModuleSnapshotDiagnostics_ACU(): AgentModuleSnapshotReadDiagnostics_ACU {
  return lastReadDiagnostics_ACU;
}

function foldAndRecordReadDiagnostics_ACU(messages: any[]): AgentModuleFoldResult_ACU {
  const folded = foldAgentModuleSnapshot_ACU(messages, agentModuleFrameDeps_ACU());
  lastReadDiagnostics_ACU = {
    candidates: folded.candidates,
    adoptedIndex: folded.adoptedIndex,
    salvaged: folded.salvaged,
    checkpointIndex: folded.checkpointIndex,
    foldedDeltaCount: folded.foldedDeltaCount,
  };
  return folded;
}

export function readAgentModuleSnapshot_ACU(chat?: any[]): AgentModuleSnapshot_ACU {
  const messages = Array.isArray(chat) ? chat : getChatArray_ACU();
  const folded = foldAndRecordReadDiagnostics_ACU(messages);
  warnIfSalvagedRead_ACU(folded);
  return folded.snapshot;
}

export function readAgentModuleFieldSnapshot_ACU(chat?: any[]): AgentModuleFieldSnapshot_ACU {
  const messages = Array.isArray(chat) ? chat : getChatArray_ACU();
  return foldAndRecordReadDiagnostics_ACU(messages).fields;
}

function warnIfSalvagedRead_ACU(folded: AgentModuleFoldResult_ACU): void {
  if (!folded.salvaged) return;
  console.warn(`[UB·数据库][续写资料] 楼层 ${folded.adoptedIndex} 的资料快照未通过严格校验，已按宽容模式读取：${folded.candidates.find(item => item.index === folded.adoptedIndex)?.problems.join('；') ?? ''}`);
}

export async function writeAgentModuleSnapshot_ACU(chat: any[], targetIndex: number, snapshot: AgentModuleSnapshot_ACU): Promise<number | null> {
  const message = Array.isArray(chat) ? chat[targetIndex] : null;
  if (!message || typeof message !== 'object') {
    throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', 'agent_persist', 'Agent 资料快照的目标楼层不可用', false, { targetIndex }));
  }
  const settledThroughIndex = Math.min(Math.max(snapshot.settledThroughIndex, 0), targetIndex);
  if (snapshot.settledPrefixFingerprint && snapshot.settledPrefixFingerprint !== chatPrefixFingerprint_ACU(chat, settledThroughIndex)) {
    throw new ContinuationValidationError_ACU(createContinuationError_ACU(
      'CONTINUATION_AGENT_SNAPSHOT_INVALID',
      'agent_persist',
      '资料快照引用的聊天前缀已变化，拒绝写入以避免删楼后按旧下标结算',
      false,
      { targetIndex, settledThroughIndex },
    ));
  }
  const revisionDrifts: string[] = [];
  const floorState = foldAndRecordReadDiagnostics_ACU(chat);
  warnIfSalvagedRead_ACU(floorState);
  const floorSnapshot = floorState.snapshot;
  const revisionPairs: Array<[string, number, number]> = [
    ['hooks', floorSnapshot.revisions.hooks, snapshot.revisions.hooks],
    ['infoGap', floorSnapshot.revisions.infoGap, snapshot.revisions.infoGap],
    ['constraints', floorSnapshot.revisions.constraints, snapshot.revisions.constraints],
    ['storyArc', floorSnapshot.revisions.storyArc, snapshot.revisions.storyArc],
    ['chronology', floorSnapshot.revisions.chronology, snapshot.revisions.chronology],
    ['webRefs', floorSnapshot.revisions.webRefs, snapshot.revisions.webRefs],
    ['userRequirements', floorSnapshot.revisions.userRequirements, snapshot.revisions.userRequirements],
  ];
  for (const [name, floorRevision, incomingRevision] of revisionPairs) {
    if (floorRevision > incomingRevision) revisionDrifts.push(`${name} 楼层=${floorRevision} 写入=${incomingRevision}`);
  }
  if (revisionDrifts.length > 0) {
    console.warn(`[UB·数据库][续写资料] 检测到楼层快照修订号已被外部更新（疑似用户手动保存），放弃本次写入防止整份覆盖：${revisionDrifts.join('；')}（目标楼层 ${targetIndex}）`);
    throw new ContinuationValidationError_ACU(createContinuationError_ACU(
      'CONTINUATION_AGENT_WRITE_REJECTED',
      'agent_persist',
      '资料快照修订号已漂移，写入被拒绝以停止当前结算',
      false,
      { targetIndex, revisionDrifts },
    ));
  }
  const stamped: AgentModuleSnapshot_ACU = {
    ...snapshot,
    settledThroughIndex,
    settledPrefixFingerprint: snapshot.settledPrefixFingerprint ?? chatPrefixFingerprint_ACU(chat, settledThroughIndex),
  };
  const plan = planAgentModuleSnapshotWrite_ACU(
    chat,
    targetIndex,
    stamped,
    agentModuleFrameDeps_ACU(),
    findLatestTableFullCheckpointIndex_ACU(chat),
    floorState,
  );
  if (!plan.changed) {
    if (plan.reason) console.warn(`[UB·数据库][续写资料] 快照未落盘（目标楼层 ${targetIndex}）：${plan.reason}`);
    return null;
  }
  try {
    for (const assignment of plan.assignments) {
      const container = chat[assignment.index] as Record<string, unknown>;
      if (assignment.value === undefined) delete container[AGENT_MODULE_FIELD_ACU];
      else container[AGENT_MODULE_FIELD_ACU] = assignment.value;
    }
    await saveChatToHostStrict_ACU();
  } catch (error) {
    for (const assignment of plan.assignments) {
      const container = chat[assignment.index] as Record<string, unknown>;
      if (assignment.existed) container[AGENT_MODULE_FIELD_ACU] = assignment.previous;
      else delete container[AGENT_MODULE_FIELD_ACU];
    }
    throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', 'agent_persist', 'Agent 资料快照写盘失败，已还原楼层字段', false, { targetIndex, message: error instanceof Error ? error.message : String(error) }));
  }
  return plan.frameFloor ?? null;
}

export async function writeAgentModuleFields_ACU(chat: any[], targetIndex: number, fieldUpserts: AgentModuleFieldUpserts_ACU): Promise<boolean> {
  const message = Array.isArray(chat) ? chat[targetIndex] : null;
  if (!message || typeof message !== 'object') {
    throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', 'agent_persist', 'Agent 逐栏写入的目标楼层不可用', false, { targetIndex }));
  }
  const plan = planAgentModuleFieldWrite_ACU(chat, targetIndex, fieldUpserts, agentModuleFrameDeps_ACU());
  if (!plan.changed) return false;
  try {
    for (const assignment of plan.assignments) {
      const container = chat[assignment.index] as Record<string, unknown>;
      if (assignment.value === undefined) delete container[AGENT_MODULE_FIELD_ACU];
      else container[AGENT_MODULE_FIELD_ACU] = assignment.value;
    }
    await saveChatToHostStrict_ACU();
    return true;
  } catch (error) {
    for (const assignment of plan.assignments) {
      const container = chat[assignment.index] as Record<string, unknown>;
      if (assignment.existed) container[AGENT_MODULE_FIELD_ACU] = assignment.previous;
      else delete container[AGENT_MODULE_FIELD_ACU];
    }
    throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', 'agent_persist', 'Agent 逐栏写入写盘失败，已还原楼层字段', false, { targetIndex, message: error instanceof Error ? error.message : String(error) }));
  }
}

export function readAgentModuleFoldState_ACU(chat: any[]): AgentModuleFoldResult_ACU {
  return foldAgentModuleSnapshot_ACU(chat, agentModuleFrameDeps_ACU());
}

export interface AgentFieldPage_ACU {
  title: string;
  source: AgentWebRefEntry_ACU['source'];
  url: string;
  query: string;
  sourceStatus: AgentWebRefEntry_ACU['sourceStatus'];
}

export interface AgentModuleFieldAccepted_ACU { module: AgentWritableModule_ACU; id: string; field: string; revision: number }

export interface AgentModuleFieldReceipt_ACU {
  status: 'committed' | 'rejected' | 'persist_failed' | 'readback_failed';
  accepted: AgentModuleFieldAccepted_ACU[];
  alreadySaved?: Array<AgentModuleFieldAccepted_ACU & { value: unknown }>;
  rejected: AgentModuleSqlFieldRejection_ACU[];
  partials: Array<{ module: AgentWritableModule_ACU; id: string; missingFields: string[]; promotionError?: string }> | null;
  revisions: AgentModuleSnapshot_ACU['revisions'] | null;
  constraintProposals: string[];
  sqlDiagnostics?: string;
  recovery?: 'saved' | 'failed' | 'unavailable';
}

type FieldCommitModule_ACU = 'hooks' | 'infoGap' | 'storyArc' | 'chronology' | 'webRefs';
export type AgentModuleRevisionWindow_ACU = Partial<Record<FieldCommitModule_ACU, { base: number; head: number }>>;

function syncRevisionWindow_ACU(window: AgentModuleRevisionWindow_ACU | undefined, receipt: AgentModuleFieldReceipt_ACU): void {
  if (!window) return;
  for (const module of Object.keys(window) as FieldCommitModule_ACU[]) {
    if (receipt.revisions === null) delete window[module];
    else if (receipt.status === 'committed') window[module]!.head = receipt.revisions[module];
  }
}

const FIELD_COMMIT_ROLE_MODULES_ACU: Readonly<Partial<Record<AgentModuleWriterRole_ACU, readonly AgentWritableModule_ACU[]>>> = {
  'arc-architect': ['storyArc'],
  'hook-cognition-maintainer': ['hooks', 'infoGap', 'chronology'],
  'web-researcher': ['webRefs'],
  main: ['hooks', 'infoGap', 'chronology', 'storyArc'],
};

function fieldCommitText_ACU(value: unknown): value is string { return typeof value === 'string'; }
function fieldCommitNonempty_ACU(value: unknown): boolean { return fieldCommitText_ACU(value) && !!value.trim(); }
function fieldCommitIndex_ACU(value: unknown): boolean { return typeof value === 'number' && Number.isInteger(value) && value >= 0; }
function fieldCommitStringArray_ACU(value: unknown): boolean { return Array.isArray(value) && value.every(fieldCommitNonempty_ACU); }
function fieldCommitRecord_ACU(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function fieldCommitInList_ACU(value: unknown, list: readonly string[]): boolean { return fieldCommitText_ACU(value) && list.includes(value); }

function fieldCommitEvidenceRepair_ACU(bound: number, evidence: ReadonlySet<number>): string {
  const indexes = [...evidence].filter(item => item <= bound).sort((a, b) => a - b);
  return `；本次引用上限 ${bound}，可核对的 AI 正文楼层号：${indexes.join(', ') || '无'}。使用正文标注的原始楼层号，不要按第几条 AI 回复重新计数；须核对对应正文，不得仅为通过校验换号`;
}

function fieldCommitProblem_ACU(module: FieldCommitModule_ACU, field: string, value: unknown, bound: number, evidence: ReadonlySet<number>): string | null {
  switch (module) {
    case 'hooks':
      if (field === 'status') return fieldCommitInList_ACU(value, AGENT_HOOK_STATUSES_ACU) ? null : 'status 枚举非法';
      if (field === 'importance') return fieldCommitInList_ACU(value, AGENT_HOOK_IMPORTANCES_ACU) ? null : 'importance 枚举非法';
      if (field === 'plantedIndex') return fieldCommitIndex_ACU(value) && (value as number) <= bound && evidence.has(value as number) ? null : 'plantedIndex 必须引用已结算正文楼层' + fieldCommitEvidenceRepair_ACU(bound, evidence);
      return field === 'summary' ? (fieldCommitNonempty_ACU(value) ? null : 'summary 必须为非空文本') : (fieldCommitText_ACU(value) ? null : '必须为字符串');
    case 'infoGap':
      if (field === 'revealStatus') return fieldCommitInList_ACU(value, AGENT_REVEAL_STATUSES_ACU) ? null : 'revealStatus 枚举非法';
      if (field === 'revealIndex') return value === null || (fieldCommitIndex_ACU(value) && (value as number) <= bound && evidence.has(value as number)) ? null : 'revealIndex 必须为空或已结算正文楼层' + fieldCommitEvidenceRepair_ACU(bound, evidence);
      if (field === 'characterKnowledge') return Array.isArray(value) && value.every(item => fieldCommitRecord_ACU(item) && fieldCommitNonempty_ACU(item.name) && fieldCommitText_ACU(item.knows)) ? null : 'characterKnowledge 需要带 name / knows 的数组；SQL 列名 character_knowledge，值用单引号包裹完整 JSON 数组，如 \'[{"name":"角色","knows":"亲眼所见"}]\'；JSON 结构双引号不加反斜杠，字符串内容中的双引号按 JSON 规则转义，SQL 文本内部单引号须写成两个单引号';
      return field === 'topic' ? (fieldCommitNonempty_ACU(value) ? null : 'topic 必须为非空文本') : (fieldCommitText_ACU(value) ? null : '必须为字符串');
    case 'chronology':
      if (field === 'precision') return fieldCommitInList_ACU(value, AGENT_CHRONOLOGY_PRECISIONS_ACU) ? null : 'precision 枚举非法';
      if (field === 'evidenceIndexes') {
        const indexes = normalizeEvidenceIndexes_ACU(value);
        return indexes?.length && indexes.every(item => item <= bound && evidence.has(item)) ? null : 'evidenceIndexes 必须是非空、已结算正文楼层数组' + fieldCommitEvidenceRepair_ACU(bound, evidence);
      }
      return fieldCommitNonempty_ACU(value) ? null : '时间事实栏目必须为非空文本';
    case 'storyArc':
      if (field === 'scope') return fieldCommitInList_ACU(value, AGENT_STORY_ARC_SCOPES_ACU) ? null : 'scope 枚举非法';
      if (field === 'status') return fieldCommitInList_ACU(value, AGENT_STORY_ARC_STATUSES_ACU) ? null : 'status 枚举非法';
      if (field === 'narrativeRole') return fieldCommitInList_ACU(value, AGENT_VOLUME_NARRATIVE_ROLES_ACU) ? null : 'narrativeRole 枚举非法';
      if (field === 'stageNumbers') return Array.isArray(value) && value.every(item => Number.isInteger(item) && item >= 1) ? null : 'stageNumbers 必须是正整数数组';
      if (field === 'completionStageNumber') return value === null || (Number.isInteger(value) && (value as number) >= 1) ? null : 'completionStageNumber 必须为正整数或 null';
      if (field === 'targetStageRange') return fieldCommitRecord_ACU(value) && Number.isInteger(value.min) && (value.min as number) >= 1 && Number.isInteger(value.max) && (value.max as number) >= (value.min as number) ? null : 'targetStageRange 需要 min/max 正整数且 max≥min';
      if (field === 'sustainingThreads' || field === 'payoffTargets') return fieldCommitStringArray_ACU(value) ? null : '必须是非空字符串数组';
      return ['title', 'direction'].includes(field) ? (fieldCommitNonempty_ACU(value) ? null : '必须为非空文本') : (fieldCommitText_ACU(value) ? null : '必须为字符串');
    case 'webRefs':
      if (field === 'tags') return Array.isArray(value) && value.every(fieldCommitNonempty_ACU) ? null : 'tags 必须是非空字符串数组';
      return ['title', 'brief'].includes(field) ? (fieldCommitNonempty_ACU(value) ? null : '必须为非空文本') : (fieldCommitText_ACU(value) ? null : '必须为字符串');
  }
}

function fieldCommitDomainRow_ACU(snapshot: AgentModuleSnapshot_ACU, module: FieldCommitModule_ACU, id: string): Record<string, unknown> | null {
  return (snapshot[module] as unknown as Array<Record<string, unknown>>).find(item => item.id === id) ?? null;
}

function fieldCommitCanonical_ACU(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(fieldCommitCanonical_ACU).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    return `{${Object.keys(row).filter(key => row[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${fieldCommitCanonical_ACU(row[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function fieldCommitConfirmedPartials_ACU(fields: AgentModuleFieldSnapshot_ACU): NonNullable<AgentModuleFieldReceipt_ACU['partials']> {
  const partials: NonNullable<AgentModuleFieldReceipt_ACU['partials']> = [];
  for (const module of ['hooks', 'infoGap', 'storyArc', 'chronology', 'webRefs'] as const) {
    for (const [id, record] of Object.entries(fields.records[module] ?? {})) {
      if (record.status !== 'partial') continue;
      partials.push({ module, id, missingFields: [...record.missingFields] });
    }
  }
  return partials;
}

function fieldCommitNextWebRefId_ACU(snapshot: AgentModuleSnapshot_ACU, taken: ReadonlySet<string>): string {
  let max = 0;
  for (const id of [...snapshot.webRefs.map(entry => entry.id), ...taken]) {
    const matched = /^WR-(\d+)$/.exec(id);
    if (matched) max = Math.max(max, Number.parseInt(matched[1], 10));
  }
  return `WR-${String(max + 1).padStart(3, '0')}`;
}

function nextSequentialId_ACU(prefix: string, width: number, taken: ReadonlySet<string>): string {
  const pattern = new RegExp(`^${prefix}(\\d+)$`);
  let max = 0;
  for (const id of taken) {
    const matched = pattern.exec(id);
    if (matched) max = Math.max(max, Number(matched[1]));
  }
  return `${prefix}${String(max + 1).padStart(width, '0')}`;
}

function fieldCommitModuleTakenIds_ACU(
  module: FieldCommitModule_ACU,
  folded: AgentModuleFoldResult_ACU,
  upserts: AgentModuleFieldUpserts_ACU,
  reserved: ReadonlySet<string>,
): Set<string> {
  const taken = new Set<string>();
  for (const row of folded.snapshot[module] as unknown as Array<{ id?: string }>) if (row?.id) taken.add(row.id);
  for (const id of Object.keys(folded.fields.records[module] ?? {})) taken.add(id);
  for (const id of Object.keys(upserts[module] ?? {})) taken.add(id);
  const prefix = `${module}#`;
  for (const key of reserved) if (key.startsWith(prefix)) taken.add(key.slice(prefix.length));
  return taken;
}

function fieldCommitStoryArcMeta_ACU(
  folded: AgentModuleFoldResult_ACU,
  upserts: AgentModuleFieldUpserts_ACU,
): Array<{ scope?: unknown; status?: unknown; retired?: unknown }> {
  const rows: Array<{ scope?: unknown; status?: unknown; retired?: unknown }> = folded.snapshot.storyArc.map(entry => ({ scope: entry.scope, status: entry.status, retired: entry.retired }));
  for (const record of Object.values(folded.fields.records.storyArc ?? {})) rows.push({ scope: record.fields.scope?.value, status: record.fields.status?.value });
  for (const values of Object.values(upserts.storyArc ?? {})) rows.push({ scope: values.scope?.value, status: values.status?.value });
  return rows;
}

const fieldCommitQueue_ACU = new WeakMap<unknown[], Promise<void>>();

function emptyPromotionDelta_ACU(): AgentModuleDelta_ACU {
  return { expectedRevisions: {}, hooks: [], hookPatches: [], infoGap: [], infoGapPatches: [], storyArc: [], storyArcPatches: [], chronology: [], chronologyPatches: [], constraintProposals: [] };
}

function fieldCommitPromotionItem_ACU(module: FieldCommitModule_ACU, id: string, values: Record<string, unknown>, existing: Record<string, unknown> | null): unknown {
  const value = (field: string): unknown => values[field];
  const has = (field: string): boolean => Object.prototype.hasOwnProperty.call(values, field);
  switch (module) {
    case 'hooks':
      return { action: 'upsert', id, summary: value('summary'), status: value('status'), importance: value('importance'), plantedIndex: value('plantedIndex'), plannedPayoff: value('plannedPayoff'), reason: '' };
    case 'infoGap':
      return { action: 'upsert', id, topic: value('topic'), objectiveFact: value('objectiveFact'), readerKnown: value('readerKnown'), characterKnowledge: value('characterKnowledge'), revealStatus: value('revealStatus'), revealIndex: value('revealIndex') ?? null, reason: '' };
    case 'chronology':
      return { action: 'upsert', id, anchor: value('anchor'), elapsed: value('elapsed'), precision: value('precision'), transition: value('transition'), evidenceIndexes: value('evidenceIndexes'), reason: '' };
    case 'storyArc': {
      const item: Record<string, unknown> = {
        action: 'upsert', id, scope: value('scope'), title: value('title'), direction: value('direction'), escalation: value('escalation'), withheld: value('withheld'),
        status: value('status'), statusProvided: true, stageNumbers: value('stageNumbers') ?? [], completionStageNumber: value('completionStageNumber') ?? null,
        completionState: value('completionState') ?? '', continuationRationale: value('continuationRationale') ?? '', reason: '',
      };
      for (const field of ['narrativeRole', 'targetStageRange', 'targetTimeSpan', 'progressCeiling', 'sustainingThreads', 'payoffTargets', 'completionRationale']) {
        if (has(field)) item[field] = value(field);
      }
      return item;
    }
    case 'webRefs':
      return {
        action: 'upsert', id, title: value('title'), url: value('url'), tags: value('tags') ?? [], brief: value('brief'), summary: value('summary') ?? '',
        source: value('source') ?? existing?.source ?? 'web', query: value('query') ?? existing?.query ?? '', sourceStatus: value('sourceStatus') ?? existing?.sourceStatus ?? 'ok', reason: '',
      };
  }
}

function fieldCommitApplyPromotion_ACU(
  snapshot: AgentModuleSnapshot_ACU,
  module: FieldCommitModule_ACU,
  items: unknown[],
  settledIndex: number,
  completedStageNumbers: readonly number[],
  evidence: ReadonlySet<number>,
  now: number,
): AgentModuleSnapshot_ACU {
  if (module === 'webRefs') {
    return applyAgentWebRefsDelta_ACU(snapshot, { summary: '', expectedRevision: undefined, items: items as AgentWebRefResolvedItem_ACU[], patches: [] }, undefined, now).snapshot;
  }
  const delta = emptyPromotionDelta_ACU();
  (delta[module] as unknown[]).push(...items);
  return applyAgentModuleDelta_ACU(snapshot, delta, [module], settledIndex, completedStageNumbers, evidence).snapshot;
}

function fieldCommitPromote_ACU(input: {
  snapshot: AgentModuleSnapshot_ACU;
  baseFields: AgentModuleFieldSnapshot_ACU;
  touched: AgentModuleFieldUpserts_ACU;
  settledIndex: number;
  completedStageNumbers: readonly number[];
  evidence: ReadonlySet<number>;
  now: number;
}): { snapshot: AgentModuleSnapshot_ACU; changed: boolean; errors: Array<{ module: FieldCommitModule_ACU; id: string; reason: string }> } {
  let snapshot = input.snapshot;
  let changed = false;
  const errors: Array<{ module: FieldCommitModule_ACU; id: string; reason: string }> = [];
  for (const module of ['hooks', 'infoGap', 'chronology', 'webRefs', 'storyArc'] as const) {
    const ids = Object.keys(input.touched[module] ?? {});
    const candidates: Array<{ id: string; item: unknown }> = [];
    for (const id of ids) {
      const values: Record<string, unknown> = Object.fromEntries(Object.entries(input.baseFields.records[module]?.[id]?.fields ?? {}).map(([field, entry]) => [field, entry.value]));
      for (const [field, write] of Object.entries(input.touched[module]?.[id] ?? {})) {
        if (write.unset === true) delete values[field];
        else if (Object.prototype.hasOwnProperty.call(write, 'value')) values[field] = write.value;
      }
      if (AGENT_MODULE_FIELD_MATRIX_ACU[module].required.some(field => !Object.prototype.hasOwnProperty.call(values, field))) continue;
      candidates.push({ id, item: fieldCommitPromotionItem_ACU(module, id, values, fieldCommitDomainRow_ACU(snapshot, module, id)) });
    }
    if (!candidates.length) continue;
    const apply = (base: AgentModuleSnapshot_ACU, items: unknown[]) => fieldCommitApplyPromotion_ACU(base, module, items, input.settledIndex, input.completedStageNumbers, input.evidence, input.now);
    const reasonOf = (error: unknown) => error instanceof ContinuationValidationError_ACU ? error.error.message : (error instanceof Error ? error.message : String(error));
    let accepted = candidates;
    if (module !== 'storyArc') {
      accepted = [];
      for (const candidate of candidates) {
        try { apply(snapshot, [candidate.item]); accepted.push(candidate); }
        catch (error) { errors.push({ module, id: candidate.id, reason: reasonOf(error) }); }
      }
      if (!accepted.length) continue;
    }
    try {
      const next = apply(snapshot, accepted.map(candidate => candidate.item));
      snapshot = { ...next, pendingFixes: input.snapshot.pendingFixes };
      changed = true;
    } catch (error) {
      for (const candidate of accepted) errors.push({ module, id: candidate.id, reason: reasonOf(error) });
    }
  }
  return { snapshot, changed, errors };
}

export function commitAgentModuleFieldWrites_ACU(input: {
  chat: any[];
  targetIndex: number;
  sql: string;
  role: AgentModuleWriterRole_ACU;
  resolvePage?: (handle: string) => AgentFieldPage_ACU | null;
  isCurrent?: () => boolean;
  completedStageNumbers?: readonly number[];
  revisionWindow?: AgentModuleRevisionWindow_ACU;
}): Promise<AgentModuleFieldReceipt_ACU> {
  const prior = fieldCommitQueue_ACU.get(input.chat) ?? Promise.resolve();
  const run = prior.catch(() => {}).then(async (): Promise<AgentModuleFieldReceipt_ACU> => {
    const parsed = parseAgentModuleSqlFieldWrites_ACU(input.sql, input.role);
    const folded = readAgentModuleFoldState_ACU(input.chat);
    const receipt: AgentModuleFieldReceipt_ACU = {
      status: 'rejected', accepted: [], alreadySaved: [], rejected: [...parsed.rejected],
      partials: fieldCommitConfirmedPartials_ACU(folded.fields),
      revisions: { ...folded.snapshot.revisions }, constraintProposals: parsed.constraintProposals,
    };
    if (input.isCurrent?.() === false || getChatArray_ACU() !== input.chat
      || !input.chat[input.targetIndex] || (input.chat[input.targetIndex] as { is_user?: unknown }).is_user === true
      || input.targetIndex !== input.chat.length - 1) {
      const target = input.chat[input.targetIndex] as { is_user?: unknown } | undefined;
      const cause = input.isCurrent?.() === false ? '派工租约已失效'
        : getChatArray_ACU() !== input.chat ? '活动聊天已切换'
        : !target ? '目标消息不存在'
        : target.is_user === true ? '目标楼层现在是用户楼（派工在途时聊天已追加新消息）'
        : '末楼位置已变化';
      receipt.rejected.push({ path: 'chat', reason: `当前聊天或目标楼层已变化：${cause}。本次逐栏写入作废，停止旧任务，不重发 SQL` });
      receipt.partials = null; receipt.revisions = null; return receipt;
    }
    if (folded.salvaged || folded.candidates.some(item => !item.valid)) {
      receipt.rejected.push({ path: 'frame', reason: '资料帧损坏，拒绝在宽容抢救结果上写入' });
      receipt.partials = null; receipt.revisions = null; return receipt;
    }
    if (input.revisionWindow) for (const module of Object.keys(input.revisionWindow) as FieldCommitModule_ACU[]) {
      const current = folded.snapshot.revisions[module];
      if (input.revisionWindow[module]!.head !== current) input.revisionWindow[module] = { base: current, head: current };
    }
    const evidence = new Set<number>();
    input.chat.forEach((message, index) => {
      if (isAiFloor_ACU(message)) evidence.add(index);
    });
    const now = Date.now();
    const modules = FIELD_COMMIT_ROLE_MODULES_ACU[input.role] ?? [];
    const upserts: AgentModuleFieldUpserts_ACU = {};
    const accepted: AgentModuleFieldAccepted_ACU[] = [];
    const reserved = new Set<string>();
    for (const intent of parsed.intents) {
      const module = intent.module as FieldCommitModule_ACU;
      if (!modules.includes(intent.module)) { receipt.rejected.push({ path: `${module}#${intent.id || '(无 ID)'}`, reason: '角色无权写入该模块' }); continue; }
      if (intent.kind === 'delete') { receipt.rejected.push({ path: `${module}#${intent.id || '(无 ID)'}`, reason: 'TT 逐栏路径不支持删除/退役：既有条目请走整行 retire，草稿请逐栏 unset' }); continue; }
      if (intent.kind === 'insert' && !intent.id) {
        const taken = fieldCommitModuleTakenIds_ACU(module, folded, upserts, reserved);
        if (module === 'storyArc') {
          const meta = fieldCommitStoryArcMeta_ACU(folded, upserts);
          const volumeLike = intent.fields.scope === 'volume' || intent.fields.narrativeRole !== undefined
            || intent.fields.targetStageRange !== undefined || intent.fields.sustainingThreads !== undefined || intent.fields.payoffTargets !== undefined;
          const storyTaken = meta.some(row => row.scope === 'story' && row.retired !== true);
          if (intent.fields.scope === 'story' || (!volumeLike && !storyTaken)) {
            intent.id = nextSequentialId_ACU('STORY-', 2, taken);
            if (intent.fields.scope === undefined) intent.fields.scope = 'story';
          } else {
            intent.id = nextSequentialId_ACU('VOL-', 2, taken);
            if (intent.fields.scope === undefined) intent.fields.scope = 'volume';
          }
        } else if (module === 'hooks') intent.id = nextSequentialId_ACU('H', 3, taken);
        else if (module === 'infoGap') intent.id = nextSequentialId_ACU('E', 3, taken);
        else if (module === 'chronology') intent.id = nextSequentialId_ACU('T', 3, taken);
        else intent.id = fieldCommitNextWebRefId_ACU(folded.snapshot, taken);
      }
      const id = intent.id;
      const path = `${module}#${id || '(无 ID)'}`;
      if (!id || id.includes('#') || ['__proto__', 'prototype', 'constructor'].includes(id) || id.length > 128) {
        receipt.rejected.push({ path, reason: '条目 ID 无效' }); continue;
      }
      if (module === 'storyArc' && intent.kind === 'insert') {
        if (intent.fields.scope === undefined && /^STORY-\d+$/.test(id)) intent.fields.scope = 'story';
        if (intent.fields.scope === undefined && /^VOL-\d+$/.test(id)) intent.fields.scope = 'volume';
      }
      const key = `${module}#${id}`;
      const existing = fieldCommitDomainRow_ACU(folded.snapshot, module, id);
      const record = folded.fields.records[module]?.[id];
      if (intent.kind === 'insert' && !reserved.has(key)) {
        const intentFields = Object.keys(intent.fields);
        const allSame = intentFields.length > 0 && !!record && intentFields.every(field =>
          fieldCommitCanonical_ACU(record?.fields[field]?.value) === fieldCommitCanonical_ACU(intent.fields[field])
          && (!existing || !Object.prototype.hasOwnProperty.call(existing, field)
            || fieldCommitCanonical_ACU(existing[field]) === fieldCommitCanonical_ACU(intent.fields[field])));
        if (allSame) {
          for (const field of intentFields) {
            (receipt.alreadySaved ??= []).push({
              module, id, field,
              revision: record?.fields[field]?.revision ?? folded.snapshot.revisions[module],
              value: record?.fields[field]?.value,
            });
          }
          continue;
        }
      }
      const newInsert = intent.kind === 'insert' && !existing && !record && !reserved.has(key);
      if (intent.expectedRevision === undefined) intent.expectedRevision = newInsert ? 0 : folded.snapshot.revisions[module];
      const window = input.revisionWindow?.[module];
      if (window && window.head === folded.snapshot.revisions[module]
        && intent.expectedRevision >= window.base && intent.expectedRevision <= window.head) intent.expectedRevision = window.head;
      const revisionOk = intent.expectedRevision === folded.snapshot.revisions[module] || (newInsert && intent.expectedRevision === 0);
      if (!revisionOk) {
        receipt.rejected.push({ path, reason: `revision_conflict: expected=${intent.expectedRevision}, actual=${folded.snapshot.revisions[module]}` }); continue;
      }
      if (intent.kind === 'insert' && (existing || record || reserved.has(key))) { receipt.rejected.push({ path, reason: 'id_exists' }); continue; }
      if (intent.kind !== 'insert' && !existing && !record) { receipt.rejected.push({ path, reason: 'not_found' }); continue; }
      if (existing?.retired) { receipt.rejected.push({ path, reason: 'retired: 已退役条目不可修改' }); continue; }
      const writable: Record<string, unknown> = {};
      for (const [field, raw] of Object.entries(intent.fields)) {
        const fieldPath = `${path}.${field}`;
        if (!AGENT_MODULE_FIELD_MATRIX_ACU[module].fields.includes(field) || ['retired', 'retiredReason', 'updatedIndex', 'fetchedAt', 'source', 'url', 'query', 'sourceStatus'].includes(field)) {
          receipt.rejected.push({ path: fieldPath, reason: 'field_forbidden' }); continue;
        }
        if ((field === 'plantedIndex' && existing) || (field === 'scope' && existing && existing.scope !== raw)) {
          receipt.rejected.push({ path: fieldPath, reason: '已登记的不可变栏目不能改写' }); continue;
        }
        if (record && fieldCommitCanonical_ACU(record?.fields[field]?.value) === fieldCommitCanonical_ACU(raw)
          && (!existing || !Object.prototype.hasOwnProperty.call(existing, field)
            || fieldCommitCanonical_ACU(existing[field]) === fieldCommitCanonical_ACU(raw))) {
          (receipt.alreadySaved ??= []).push({
            module, id, field,
            revision: record?.fields[field]?.revision ?? folded.snapshot.revisions[module],
            value: record?.fields[field]?.value,
          });
          continue;
        }
        const problem = fieldCommitProblem_ACU(module, field, raw, input.targetIndex, evidence);
        if (problem) { receipt.rejected.push({ path: fieldPath, reason: problem }); continue; }
        writable[field] = raw;
      }
      if (intent.pageRef) {
        if (module !== 'webRefs') receipt.rejected.push({ path: `${path}.pageRef`, reason: 'field_forbidden' });
        else {
          const page = input.resolvePage?.(intent.pageRef) ?? null;
          if (!page || page.sourceStatus !== 'ok' || !fieldCommitNonempty_ACU(page.url) || !fieldCommitNonempty_ACU(page.title)) {
            receipt.rejected.push({ path: `${path}.pageRef`, reason: '页面句柄未在本次派工成功抓取' });
          } else {
            const urlProblem = fieldCommitProblem_ACU(module, 'title', page.title, input.targetIndex, evidence);
            if (urlProblem) receipt.rejected.push({ path: `${path}.pageRef`, reason: urlProblem });
            else {
              writable.title = writable.title ?? page.title.trim();
              (writable as Record<string, unknown>).__pageUrl_ACU = page.url.trim();
              (writable as Record<string, unknown>).__page_ACU = page;
            }
          }
        }
      }
      if (!Object.keys(writable).length) continue;
      if (module === 'infoGap' && (Object.prototype.hasOwnProperty.call(writable, 'revealStatus') || Object.prototype.hasOwnProperty.call(writable, 'revealIndex'))) {
        const baseline: Record<string, unknown> = existing ? { ...existing } : Object.fromEntries(Object.entries(record?.fields ?? {}).map(([field, entry]) => [field, entry.value]));
        const merged = { ...baseline, ...writable };
        if (merged.revealStatus !== undefined && (merged.revealIndex !== undefined || !!existing)) {
          const status = merged.revealStatus;
          const reveal = merged.revealIndex ?? null;
          if (status === 'unrevealed' && reveal !== null
            && Object.prototype.hasOwnProperty.call(writable, 'revealStatus')
            && !Object.prototype.hasOwnProperty.call(writable, 'revealIndex')
            && Object.keys(writable).length === 1) {
            writable.revealIndex = null;
          } else if ((status === 'unrevealed' && reveal !== null) || (status !== 'unrevealed' && reveal === null)) {
            for (const field of ['revealStatus', 'revealIndex']) if (Object.prototype.hasOwnProperty.call(writable, field)) {
              receipt.rejected.push({ path: `${path}.${field}`, reason: 'consistency_group: 揭示状态与楼层必须一致' }); delete writable[field];
            }
          }
        }
      }
      if (!Object.keys(writable).length) continue;
      if (module === 'storyArc' && !existing && !Object.prototype.hasOwnProperty.call(writable, 'status')) {
        const baseline: Record<string, unknown> = Object.fromEntries(
          Object.entries(record?.fields ?? {}).map(([field, entry]) => [field, entry.value]),
        );
        if (!Object.prototype.hasOwnProperty.call(baseline, 'status')) {
          const scope = writable.scope ?? baseline.scope;
          if (scope === 'story') writable.status = 'active';
          if (scope === 'volume') {
            const activeVolume = fieldCommitStoryArcMeta_ACU(folded, upserts).some(row => row.scope === 'volume' && row.status === 'active' && row.retired !== true);
            writable.status = activeVolume ? 'planned' : 'active';
          }
        }
      }
      const bucket = (upserts[module] ??= {});
      const cell = (bucket[id] ??= {});
      for (const [field, value] of Object.entries(writable)) {
        if (field === '__pageUrl_ACU' || field === '__page_ACU') continue;
        cell[field] = { value };
        accepted.push({ module, id, field, revision: 0 });
      }
      if (typeof (writable as Record<string, unknown>).__pageUrl_ACU === 'string') {
        cell.url = { value: (writable as Record<string, unknown>).__pageUrl_ACU as string };
        const page = (writable as Record<string, unknown>).__page_ACU as AgentFieldPage_ACU;
        cell.source = { value: page.source };
        cell.query = { value: page.query };
        cell.sourceStatus = { value: page.sourceStatus };
        accepted.push({ module, id, field: 'url', revision: 0 });
      }
      if (intent.kind === 'insert') reserved.add(key);
    }
    if (!Object.keys(upserts).length) {
      if ((receipt.rejected.length || (receipt.alreadySaved?.length ?? 0) > 0)
        && receipt.rejected.every(item => item.reason.startsWith('already_absent'))) receipt.status = 'committed';
      return receipt;
    }
    let view: Awaited<ReturnType<typeof materializeAgentModuleSqlView_ACU>> | undefined;
    try {
      view = await materializeAgentModuleSqlView_ACU(folded.snapshot, folded.fields);
      for (const [moduleKey, bucket] of Object.entries(upserts)) {
        const module = moduleKey as AgentWritableModule_ACU;
        view.applyFieldBatch({ module, expectedRevision: folded.snapshot.revisions[module], updatedAt: now, fieldWrites: bucket as Record<string, Record<string, { value?: unknown; unset?: boolean }>> });
      }
      const exported = view.exportDelta();
      for (const [moduleKey, bucket] of Object.entries(upserts)) {
        const got = (exported.fieldUpserts as Record<string, Record<string, Record<string, unknown>>> | undefined)?.[moduleKey];
        if (fieldCommitCanonical_ACU(got ?? null) !== fieldCommitCanonical_ACU(bucket)) {
          throw new Error(`模块 ${moduleKey} 的 SQL 分栏复算与计划写集不一致`);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      receipt.rejected.push({ path: 'sql', reason: message });
      receipt.sqlDiagnostics = message;
      return receipt;
    } finally { view?.dispose(); }
    const asJson = (value: unknown): string | undefined => JSON.stringify(value);
    const baselineIdentity = getActiveChatStorageIdentity_ACU(input.chat);
    const baselineFloors = input.chat.map(message => ({
      message,
      swipeId: readMessageSwipeId_ACU(message),
      existed: !!message && typeof message === 'object' && Object.prototype.hasOwnProperty.call(message, AGENT_MODULE_FIELD_ACU),
      content: asJson((message as Record<string, unknown> | null)?.[AGENT_MODULE_FIELD_ACU]),
    }));
    const plan = planAgentModuleFieldWrite_ACU(input.chat, input.targetIndex, upserts, agentModuleFrameDeps_ACU());
    if (!plan.changed) {
      receipt.rejected.push({ path: 'frame', reason: plan.reason ?? '资料帧未能规划出可回读的写入' });
      return receipt;
    }
    try {
      for (const assignment of plan.assignments) {
        const container = input.chat[assignment.index] as Record<string, unknown>;
        if (assignment.value === undefined) delete container[AGENT_MODULE_FIELD_ACU];
        else container[AGENT_MODULE_FIELD_ACU] = assignment.value;
      }
      await saveChatToHostStrict_ACU();
    } catch (error) {
      for (const assignment of plan.assignments) {
        const container = input.chat[assignment.index] as Record<string, unknown>;
        if (assignment.existed) container[AGENT_MODULE_FIELD_ACU] = assignment.previous;
        else delete container[AGENT_MODULE_FIELD_ACU];
      }
      receipt.status = 'persist_failed';
      receipt.recovery = 'unavailable';
      receipt.partials = null; receipt.revisions = null; receipt.alreadySaved = [];
      receipt.rejected.push({ path: 'host', reason: error instanceof Error ? error.message : String(error) });
      return receipt;
    }
    const plannedFloorIndexes = new Set(plan.assignments.map(item => item.index));
    const intact = getChatArray_ACU() === input.chat && getActiveChatStorageIdentity_ACU(input.chat) === baselineIdentity
      && input.chat.length === baselineFloors.length && baselineFloors.every((entry, index) => {
        if (plannedFloorIndexes.has(index)) return input.chat[index] === entry.message && readMessageSwipeId_ACU(entry.message) === entry.swipeId;
        return input.chat[index] === entry.message && readMessageSwipeId_ACU(entry.message) === entry.swipeId
          && (Object.prototype.hasOwnProperty.call(entry.message as object, AGENT_MODULE_FIELD_ACU) === entry.existed)
          && asJson(((entry.message as Record<string, unknown>)[AGENT_MODULE_FIELD_ACU])) === entry.content;
      });
    const confirmed = readAgentModuleFoldState_ACU(input.chat);
    const expectedRecords = new Map<string, AgentModuleFieldRecord_ACU | null>();
    for (const [moduleKey, bucket] of Object.entries(upserts)) {
      for (const id of Object.keys(bucket)) {
        expectedRecords.set(`${moduleKey}#${id}`, confirmed.fields.records[moduleKey as AgentWritableModule_ACU]?.[id] ?? null);
      }
    }
    const readable = [...expectedRecords.values()].every(item => item !== null)
      && !confirmed.salvaged && confirmed.candidates.every(item => item.valid);
    if (!intact || !readable || input.isCurrent?.() === false) {
      receipt.status = 'readback_failed';
      receipt.recovery = 'saved';
      receipt.rejected.push({ path: 'host', reason: '保存成功但回读未能确认逐栏记录' });
      return receipt;
    }
    receipt.status = 'committed';
    let settled = confirmed;
    const promotion = fieldCommitPromote_ACU({
      snapshot: confirmed.snapshot, baseFields: folded.fields, touched: upserts, settledIndex: input.targetIndex,
      completedStageNumbers: input.completedStageNumbers ?? [], evidence, now,
    });
    if (promotion.changed) {
      try {
        if (input.isCurrent?.() === false || getChatArray_ACU() !== input.chat) throw new Error('当前聊天已变化');
        await writeAgentModuleSnapshot_ACU(input.chat, input.targetIndex, promotion.snapshot);
        settled = readAgentModuleFoldState_ACU(input.chat);
      } catch (error) {
        receipt.rejected.push({ path: 'promotion', reason: `栏目已保存，但未能提升为正式条目：${error instanceof Error ? error.message : String(error)}` });
      }
    }
    receipt.revisions = settled.snapshot.revisions;
    receipt.partials = fieldCommitConfirmedPartials_ACU(settled.fields);
    for (const error of promotion.errors) {
      receipt.partials.push({ module: error.module, id: error.id, missingFields: [], promotionError: error.reason });
    }
    receipt.accepted = accepted.map(item => ({ ...item, revision: confirmed.fields.records[item.module]?.[item.id]?.fields[item.field]?.revision ?? 0 }));
    return receipt;
  }).then(receipt => { syncRevisionWindow_ACU(input.revisionWindow, receipt); return receipt; });
  fieldCommitQueue_ACU.set(input.chat, run.then(() => {}, () => {}));
  return run;
}

function rejectSnapshotEdit_ACU(message: string, details?: Record<string, unknown>): never {
  throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', 'agent_persist', message, false, details));
}

export async function replaceAgentModuleSnapshotByUser_ACU(
  raw: unknown,
  chat?: any[],
  options: { expectedRevisions?: Partial<Record<keyof AgentModuleSnapshot_ACU['revisions'], number>> } = {},
): Promise<AgentModuleSnapshot_ACU> {
  const messages = Array.isArray(chat) ? chat : getChatArray_ACU();
  const targetIndex = messages.length - 1;
  if (targetIndex < 0) rejectSnapshotEdit_ACU('当前聊天没有可承载资料快照的楼层');
  if (!messages.some(message => isAiFloor_ACU(message))) rejectSnapshotEdit_ACU('当前聊天没有可承载资料快照的 AI 楼层（用户楼、工具楼、隐藏楼都不能承载）');
  if (!isRecord_ACU(raw)) rejectSnapshotEdit_ACU('资料快照必须是 JSON 对象');
  const current = readAgentModuleSnapshot_ACU(messages);
  for (const [module, expected] of Object.entries(options.expectedRevisions || {})) {
    const actual = (current.revisions as unknown as Record<string, number>)[module];
    if (typeof expected === 'number' && actual !== expected) {
      rejectSnapshotEdit_ACU(`资料「${module}」在你编辑期间已被更新（通常是续写 Agent 写入），本次保存未执行；请重新载入后再改`, { module, expected, actual });
    }
  }
  const merged = {
    ...current,
    ...raw,
    schemaVersion: AGENT_MODULE_SCHEMA_VERSION_ACU,
    settledThroughIndex: Math.max(current.settledThroughIndex, 0),
    revisions: {
      hooks: current.revisions.hooks + 1,
      infoGap: current.revisions.infoGap + 1,
      constraints: current.revisions.constraints + 1,
      storyArc: current.revisions.storyArc + 1,
      chronology: current.revisions.chronology + 1,
      webRefs: current.revisions.webRefs + 1,
      userRequirements: current.revisions.userRequirements + 1,
    },
  };
  const validated = validateAgentModuleSnapshot_ACU(merged);
  if (!validated) rejectSnapshotEdit_ACU('资料快照结构非法：hooks / infoGap / constraints 必须是数组；storyArc / chronology 一旦提供必须整体结构合法（chronology 每条需要非空 id/anchor/elapsed/transition、合法 precision、非空非负整数 evidenceIndexes 与非负 updatedIndex，retire 需给理由）');
  const checks: Array<[string, unknown, readonly unknown[]]> = [
    ['伏笔账本 hooks', merged.hooks, validated.hooks],
    ['信息差 infoGap', merged.infoGap, validated.infoGap],
    ['长期约束 constraints', merged.constraints, validated.constraints],
    ['故事总纲 storyArc', merged.storyArc, validated.storyArc],
    ['故事年代学账本 chronology', merged.chronology, validated.chronology],
    ['百科资料库 webRefs', merged.webRefs, validated.webRefs],
    ['用户要求 userRequirements', merged.userRequirements, validated.userRequirements],
  ];
  for (const [label, input, accepted] of checks) {
    const inputLength = Array.isArray(input) ? input.length : 0;
    if (inputLength !== accepted.length) {
      rejectSnapshotEdit_ACU(`${label} 中有 ${inputLength - accepted.length} 条记录不符合结构要求（id 与关键文本字段不能为空），整份编辑未保存`, { label, inputLength, acceptedLength: accepted.length });
    }
  }
  await writeAgentModuleSnapshot_ACU(messages, targetIndex, validated);
  return validated;
}

export async function clearAgentModuleField_ACU(chat?: any[]): Promise<boolean> {
  const messages = Array.isArray(chat) ? chat : getChatArray_ACU();
  let changed = false;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    if (!Object.prototype.hasOwnProperty.call(message, AGENT_MODULE_FIELD_ACU)) continue;
    delete (message as Record<string, unknown>)[AGENT_MODULE_FIELD_ACU];
    changed = true;
  }
  if (changed) await saveChatToHostStrict_ACU();
  return changed;
}

function truncateAgentBlock_ACU(text: string): string {
  if (text.length <= AGENT_BLOCK_CHAR_LIMIT_ACU) return text;
  return `${text.slice(0, AGENT_BLOCK_CHAR_LIMIT_ACU)}\n（本资料块超出 ${AGENT_BLOCK_CHAR_LIMIT_ACU} 字上限，已截断；未展示部分不代表不存在）`;
}

function compareHooks_ACU(left: AgentHookEntry_ACU, right: AgentHookEntry_ACU): number {
  const weight = (IMPORTANCE_WEIGHTS_ACU[right.importance] ?? 0) - (IMPORTANCE_WEIGHTS_ACU[left.importance] ?? 0);
  return weight !== 0 ? weight : right.plantedIndex - left.plantedIndex;
}

export function renderAgentHooksLedger_ACU(snapshot: AgentModuleSnapshot_ACU): string {
  const head = `当前修订号=${snapshot.revisions.hooks}`;
  const active = snapshot.hooks.filter(hook => !hook.retired);
  if (!active.length) return `${head}\n当前没有活跃伏笔。`;
  const sorted = [...active].sort(compareHooks_ACU);
  const shown = sorted.slice(0, AGENT_HOT_HOOK_LIMIT_ACU);
  const lines = shown.map(hook => [
    `- [${hook.id}] 重要度=${hook.importance} 状态=${hook.status} 埋设楼层=${hook.plantedIndex} 最近变动楼层=${hook.updatedIndex}`,
    `  内容：${hook.summary}`,
    hook.plannedPayoff ? `  计划回收：${hook.plannedPayoff}` : '',
  ].filter(Boolean).join('\n'));
  const hidden = sorted.length - shown.length;
  const tail = hidden > 0 ? `\n另有 ${hidden} 条活跃伏笔未进入本次热上下文，需要时请派工读取完整账本。` : '';
  return truncateAgentBlock_ACU(`${head}\n${lines.join('\n')}${tail}`);
}

export function renderAgentInfoGap_ACU(snapshot: AgentModuleSnapshot_ACU): string {
  const head = `当前修订号=${snapshot.revisions.infoGap}`;
  const active = snapshot.infoGap.filter(entry => !entry.retired);
  if (!active.length) return `${head}\n当前没有登记的信息差条目。`;
  const lines = active.map(entry => [
    `- [${entry.id}] ${entry.topic}（揭示状态=${entry.revealStatus}${entry.revealIndex === null ? '' : `，揭示楼层=${entry.revealIndex}`}）`,
    `  客观事实：${entry.objectiveFact || '（未登记）'}`,
    `  读者已知：${entry.readerKnown || '（未登记）'}`,
    entry.characterKnowledge.length ? `  角色知晓：${entry.characterKnowledge.map(item => `${item.name}=${item.knows}`).join('；')}` : '',
  ].filter(Boolean).join('\n'));
  return truncateAgentBlock_ACU(`${head}\n${lines.join('\n')}`);
}

export function renderAgentConstraints_ACU(snapshot: AgentModuleSnapshot_ACU): string {
  const head = `当前修订号=${snapshot.revisions.constraints}`;
  if (!snapshot.constraints.length) return `${head}\n当前没有登记的长期约束。`;
  const lines = snapshot.constraints.map(item => `- [${item.id}] ${item.text}${item.reason ? `（理由：${item.reason}）` : ''}`);
  return truncateAgentBlock_ACU(`${head}\n${lines.join('\n')}`);
}

const STORY_ARC_STATUS_WEIGHTS_ACU: Record<string, number> = { active: 0, planned: 1, done: 2 };

function compareStoryArc_ACU(left: AgentStoryArcEntry_ACU, right: AgentStoryArcEntry_ACU): number {
  if (left.scope !== right.scope) return left.scope === 'story' ? -1 : 1;
  return (STORY_ARC_STATUS_WEIGHTS_ACU[left.status] ?? 3) - (STORY_ARC_STATUS_WEIGHTS_ACU[right.status] ?? 3);
}

function renderStoryArcEntry_ACU(entry: AgentStoryArcEntry_ACU): string {
  const head = entry.scope === 'story' ? '全书方向' : '卷台阶';
  return [
    `- [${entry.id}] ${head}「${entry.title}」状态=${entry.status}${entry.stageNumbers.length ? ` 已承载阶段=${entry.stageNumbers.join('、')}` : ' 尚未由任何阶段承载'}${entry.retired ? ' 已废止' : ''}`,
    entry.narrativeRole ? `  结构职责：${entry.narrativeRole}` : '',
    entry.targetStageRange ? `  阶段容量：${entry.targetStageRange.min}–${entry.targetStageRange.max} 个阶段` : '',
    entry.targetTimeSpan ? `  故事时间目标：${entry.targetTimeSpan}` : '',
    entry.direction ? `  方向：${entry.direction}` : '',
    entry.escalation ? `  升级目标：${entry.escalation}` : '',
    entry.progressCeiling ? `  主线进度上限：${entry.progressCeiling}` : '',
    entry.sustainingThreads?.length ? `  持续经营线：${entry.sustainingThreads.join('；')}` : '',
    entry.payoffTargets?.length ? `  兑现目标：${entry.payoffTargets.join('；')}` : '',
    entry.withheld ? `  禁止提前翻的底牌：${entry.withheld}` : '',
    entry.completionStageNumber === null ? '' : `  完成依据：第 ${entry.completionStageNumber} 阶段；卷末状态=${entry.completionState || '（未登记）'}`,
    entry.completionRationale ? `  容量偏离说明：${entry.completionRationale}` : '',
    entry.continuationRationale ? `  续卷依据：${entry.continuationRationale}` : '',
    entry.retired && entry.retiredReason ? `  废止原因：${entry.retiredReason}` : '',
  ].filter(Boolean).join('\n');
}

export function hasActiveStoryArc_ACU(snapshot: AgentModuleSnapshot_ACU): boolean {
  return snapshot.storyArc.some(entry => !entry.retired);
}

export function hasActiveStoryArcVolume_ACU(snapshot: AgentModuleSnapshot_ACU): boolean {
  return snapshot.storyArc.some(entry => (
    entry.scope === 'volume'
    && !entry.retired
    && entry.status === 'active'
  ));
}

export function findUnregisteredStageNumbers_ACU(snapshot: AgentModuleSnapshot_ACU, completedStageNumbers: readonly number[]): number[] {
  const registered = new Set<number>();
  for (const entry of snapshot.storyArc) {
    if (entry.retired) continue;
    for (const stageNumber of entry.stageNumbers) registered.add(stageNumber);
  }
  return [...new Set(completedStageNumbers)].filter(stageNumber => !registered.has(stageNumber)).sort((left, right) => left - right);
}

export function renderAgentActiveVolumePlanningContext_ACU(snapshot: AgentModuleSnapshot_ACU, completedStageNumbers: readonly number[]): string {
  const volumes = snapshot.storyArc.filter(entry => entry.scope === 'volume' && !entry.retired);
  const active = volumes.filter(entry => entry.status === 'active');
  const completed = new Set(completedStageNumbers);
  if (!volumes.length) return '【活动卷规划上下文】\n当前没有卷台阶；必须由 arc-architect 建立总纲后才能创建阶段大纲。';
  if (!active.length) {
    return '【活动卷规划上下文】\n所有既有卷均已完成。用户继续写作时，arc-architect 必须先根据最后一卷的结果、代价、关系变化或未解决问题在末尾追加一个 active 卷，再由 outline-architect 创建下一阶段大纲。';
  }
  if (active.length > 1) return `【活动卷规划上下文】\n总纲状态无效：当前存在 ${active.length} 个 active 卷（${active.map(entry => entry.id).join('、')}），必须先由 arc-architect 修复。`;
  const volume = active[0];
  const completedCarriers = volume.stageNumbers.filter(stageNumber => completed.has(stageNumber));
  const pendingCarriers = volume.stageNumbers.filter(stageNumber => !completed.has(stageNumber));
  return [
    '【活动卷规划上下文】',
    `当前 active 卷：[${volume.id}]「${volume.title}」`,
    `卷级结构职责：${volume.narrativeRole ?? '旧快照未标注'}`,
    `目标阶段容量：${volume.targetStageRange ? `${volume.targetStageRange.min}–${volume.targetStageRange.max} 个阶段` : '旧快照未标注'}`,
    `目标故事时间：${volume.targetTimeSpan || '旧快照未标注'}`,
    `已承载阶段：${volume.stageNumbers.length ? volume.stageNumbers.join('、') : '（尚无）'}`,
    `真实完成进度：${completedCarriers.length ? `已完成阶段 ${completedCarriers.join('、')}` : '尚未有已完成阶段'}${pendingCarriers.length ? `；已登记但尚未完成阶段 ${pendingCarriers.join('、')}` : ''}`,
    `本阶段只承担本卷尚未完成的一段：${volume.direction}`,
    `卷级收束条件：${volume.escalation}`,
    `主线进度上限：${volume.progressCeiling || '旧快照未标注'}`,
    `持续经营线：${volume.sustainingThreads?.length ? volume.sustainingThreads.join('；') : '旧快照未标注'}`,
    `兑现目标：${volume.payoffTargets?.length ? volume.payoffTargets.join('；') : '旧快照未标注'}`,
    `禁止提前释放：${volume.withheld || '（无额外底牌）'}`,
  ].join('\n');
}

export function renderAgentStoryArc_ACU(snapshot: AgentModuleSnapshot_ACU, completedStageNumbers: readonly number[] = []): string {
  const head = `当前修订号=${snapshot.revisions.storyArc}`;
  const active = snapshot.storyArc.filter(entry => !entry.retired);
  if (!active.length) return `${head}\n当前还没有故事总纲。可 delegate arc-architect 建立全书方向与卷台阶，或用 open_round 固定工作流先建立总纲；已有总纲可由主会话用 correct_materials 修正或委派维护。`;
  const sorted = [...active].sort(compareStoryArc_ACU);
  return truncateAgentBlock_ACU(`${head}\n${sorted.map(renderStoryArcEntry_ACU).join('\n')}\n\n${renderAgentActiveVolumePlanningContext_ACU(snapshot, completedStageNumbers)}`);
}

function renderHookFull_ACU(hook: AgentHookEntry_ACU): string {
  return [
    `- [${hook.id}] 重要度=${hook.importance} 状态=${hook.status} 埋设楼层=${hook.plantedIndex} 最近变动楼层=${hook.updatedIndex}${hook.retired ? ' 已退休' : ''}`,
    `  内容：${hook.summary}`,
    hook.plannedPayoff ? `  计划回收：${hook.plannedPayoff}` : '',
    hook.retired && hook.retiredReason ? `  退休原因：${hook.retiredReason}` : '',
  ].filter(Boolean).join('\n');
}

function renderInfoGapFull_ACU(entry: AgentInfoGapEntry_ACU): string {
  return [
    `- [${entry.id}] ${entry.topic}（揭示状态=${entry.revealStatus}${entry.revealIndex === null ? '' : `，揭示楼层=${entry.revealIndex}`}${entry.retired ? '，已退休' : ''}）`,
    `  客观事实：${entry.objectiveFact || '（未登记）'}`,
    `  读者已知：${entry.readerKnown || '（未登记）'}`,
    entry.characterKnowledge.length ? `  角色知晓：${entry.characterKnowledge.map(item => `${item.name}=${item.knows}`).join('；')}` : '',
    entry.retired && entry.retiredReason ? `  退休原因：${entry.retiredReason}` : '',
  ].filter(Boolean).join('\n');
}

function renderConstraintFull_ACU(item: AgentConstraintEntry_ACU): string {
  return `- [${item.id}] ${item.text}${item.reason ? `（理由：${item.reason}）` : ''}（登记楼层=${item.createdIndex}）`;
}

interface AgentModuleReadSpec_ACU<Entry extends { id: string }> {
  label: string;
  revision: number;
  entries: readonly Entry[];
  render: (entry: Entry) => string;
}

interface RetirableEntry_ACU {
  id: string;
  retired?: boolean;
}

function renderModuleEntries_ACU<Entry extends RetirableEntry_ACU>(spec: AgentModuleReadSpec_ACU<Entry>, ids?: readonly string[]): string {
  const head = `当前修订号=${spec.revision}`;
  if (!ids || !ids.length) {
    const active = spec.entries.filter(entry => entry.retired !== true);
    const retiredCount = spec.entries.length - active.length;
    if (!active.length) return `${head}\n${spec.label}当前没有活跃条目。${retiredCount ? `另有 ${retiredCount} 条已退休条目，可用 search 命中后按 ID 精读。` : ''}`;
    const tail = retiredCount ? `\n另有 ${retiredCount} 条已退休条目未列出，可用 search 命中后按 ID 精读。` : '';
    return `${head}\n${spec.label}活跃条目 ${active.length} 条：\n${active.map(spec.render).join('\n')}${tail}`;
  }
  const wanted = ids.map(id => id.trim()).filter(Boolean);
  const found = spec.entries.filter(entry => wanted.includes(entry.id));
  const missing = wanted.filter(id => !spec.entries.some(entry => entry.id === id));
  const lines: string[] = [head];
  if (found.length) lines.push(...found.map(spec.render));
  if (missing.length) lines.push(`以下 ID 不存在于${spec.label}：${missing.join('、')}。可先读全量或 search 确认可用 ID。`);
  if (!found.length && !missing.length) lines.push('未指定有效 ID。');
  return lines.join('\n');
}

export function renderAgentHooksByIds_ACU(snapshot: AgentModuleSnapshot_ACU, ids?: readonly string[]): string {
  return renderModuleEntries_ACU({ label: '伏笔账本', revision: snapshot.revisions.hooks, entries: snapshot.hooks, render: renderHookFull_ACU }, ids);
}

export function renderAgentInfoGapByIds_ACU(snapshot: AgentModuleSnapshot_ACU, ids?: readonly string[]): string {
  return renderModuleEntries_ACU({ label: '信息差时间线', revision: snapshot.revisions.infoGap, entries: snapshot.infoGap, render: renderInfoGapFull_ACU }, ids);
}

export function renderAgentConstraintsByIds_ACU(snapshot: AgentModuleSnapshot_ACU, ids?: readonly string[]): string {
  return renderModuleEntries_ACU({ label: '长期约束清单', revision: snapshot.revisions.constraints, entries: snapshot.constraints, render: renderConstraintFull_ACU }, ids);
}

export function renderAgentStoryArcByIds_ACU(snapshot: AgentModuleSnapshot_ACU, ids?: readonly string[], completedStageNumbers: readonly number[] = []): string {
  const entries = renderModuleEntries_ACU({ label: '故事总纲', revision: snapshot.revisions.storyArc, entries: snapshot.storyArc, render: renderStoryArcEntry_ACU }, ids);
  return ids?.length ? entries : `${entries}\n\n${renderAgentActiveVolumePlanningContext_ACU(snapshot, completedStageNumbers)}`;
}

const CHRONOLOGY_PRECISION_LABELS_ACU: Record<string, string> = { exact: '精确', approximate: '近似', unknown: '未知' };

function renderChronologyEntry_ACU(entry: AgentChronologyEntry_ACU): string {
  return [
    `- [${entry.id}] 时间锚：${entry.anchor}（精度=${CHRONOLOGY_PRECISION_LABELS_ACU[entry.precision] ?? entry.precision}${entry.retired ? '，已作废' : ''}）`,
    `  累计经过：${entry.elapsed}`,
    `  时间转换：${entry.transition}`,
    `  证据楼层：${entry.evidenceIndexes.join('、')}（结算楼层=${entry.updatedIndex}）`,
    entry.retired && entry.retiredReason ? `  作废原因：${entry.retiredReason}` : '',
  ].filter(Boolean).join('\n');
}

function sortChronology_ACU(entries: readonly AgentChronologyEntry_ACU[]): AgentChronologyEntry_ACU[] {
  return [...entries].sort((left, right) => left.updatedIndex - right.updatedIndex);
}

export function renderAgentChronology_ACU(snapshot: AgentModuleSnapshot_ACU): string {
  const head = `当前修订号=${snapshot.revisions.chronology}`;
  const active = sortChronology_ACU(snapshot.chronology.filter(entry => !entry.retired));
  const retiredCount = snapshot.chronology.length - active.length;
  const retiredNote = retiredCount ? `\n另有 ${retiredCount} 条已作废记录未列出，可用 search 命中后按 ID 精读。` : '';
  if (!active.length) return `${head}\n当前没有已结算的故事时间记录。时间事实只能由结算维护代理依据真实正文登记；大纲里的时间字段是计划，不是事实。${retiredNote}`;
  const latest = active[active.length - 1];
  return truncateAgentBlock_ACU([
    head,
    `当前时间锚：${latest.anchor}（精度=${CHRONOLOGY_PRECISION_LABELS_ACU[latest.precision] ?? latest.precision}）；自故事起点累计经过：${latest.elapsed}。`,
    ...active.map(renderChronologyEntry_ACU),
  ].join('\n') + retiredNote);
}

export function renderAgentChronologyByIds_ACU(snapshot: AgentModuleSnapshot_ACU, ids?: readonly string[]): string {
  return renderModuleEntries_ACU({ label: '故事年代学账本', revision: snapshot.revisions.chronology, entries: sortChronology_ACU(snapshot.chronology), render: renderChronologyEntry_ACU }, ids);
}

export const WEB_REF_SOURCE_LABELS_ACU: Record<AgentWebRefEntry_ACU['source'], string> = {
  moegirl: '萌娘百科',
  wikipedia_zh: '中文维基',
  wikipedia_en: '英文维基',
  baidu: '百度百科',
  web: '网页',
};

const WEB_REF_STATUS_LABELS_ACU: Record<AgentWebRefEntry_ACU['sourceStatus'], string> = {
  ok: '正常',
  unavailable: '来源不可用',
  blocked: '被拦截',
};

function renderWebRefPreview_ACU(entry: AgentWebRefEntry_ACU): string {
  const flags = [
    entry.tags.length ? entry.tags.join('/') : '',
    entry.sourceStatus !== 'ok' ? WEB_REF_STATUS_LABELS_ACU[entry.sourceStatus] : '',
    entry.retired ? '已退休' : '',
  ].filter(Boolean);
  return `- [${entry.id}]「${entry.title}」${entry.brief || '（无简介）'}${flags.length ? `（${flags.join('；')}）` : ''}`;
}

function renderWebRefFull_ACU(entry: AgentWebRefEntry_ACU): string {
  return [
    `- [${entry.id}]「${entry.title}」来源=${WEB_REF_SOURCE_LABELS_ACU[entry.source]} 状态=${WEB_REF_STATUS_LABELS_ACU[entry.sourceStatus]}${entry.retired ? ' 已退休' : ''}`,
    `  简介：${entry.brief || '（无）'}`,
    `  链接：${entry.url}`,
    entry.query ? `  检索词：${entry.query}` : '',
    entry.tags.length ? `  标签：${entry.tags.join('、')}` : '',
    entry.summary ? `  详情：\n${entry.summary}` : '  详情：（未写）',
    entry.retired && entry.retiredReason ? `  退休原因：${entry.retiredReason}` : '',
  ].filter(Boolean).join('\n');
}

export function renderAgentWebRefsCatalog_ACU(snapshot: AgentModuleSnapshot_ACU, enabled: boolean): string {
  const active = snapshot.webRefs.filter(entry => !entry.retired);
  if (!active.length) {
    return enabled
      ? '百科资料库为空。开场检索尚未产出条目，或来源均不可达；需要原作/公开设定时派工 web-researcher。'
      : '百科资料库为空（网页检索功能未启用）。';
  }
  return truncateAgentBlock_ACU([
    `百科资料库 ${active.length} 条（外部参考资料，非本故事已发生事实；与世界书或正文冲突时以后者为准）。下面只是名称与一句话简介，详情用 read $WEB_REFS:ID 精读：`,
    ...active.map(renderWebRefPreview_ACU),
  ].join('\n'));
}

export function renderAgentWebRefsByIds_ACU(snapshot: AgentModuleSnapshot_ACU, ids?: readonly string[]): string {
  if (!ids || !ids.length) {
    const head = `当前修订号=${snapshot.revisions.webRefs}`;
    const active = snapshot.webRefs.filter(entry => !entry.retired);
    const retiredCount = snapshot.webRefs.length - active.length;
    const tail = retiredCount ? `\n另有 ${retiredCount} 条已退休条目未列出，可用 search 命中后按 ID 精读。` : '';
    if (!active.length) return `${head}\n百科资料库当前没有活跃条目。${tail}`;
    return `${head}\n百科资料库活跃条目 ${active.length} 条（预览：名称 + 一句话简介；详情用 $WEB_REFS:ID 精读）：\n${active.map(renderWebRefPreview_ACU).join('\n')}${tail}`;
  }
  return renderModuleEntries_ACU({ label: '百科资料库', revision: snapshot.revisions.webRefs, entries: snapshot.webRefs, render: renderWebRefFull_ACU }, ids);
}
