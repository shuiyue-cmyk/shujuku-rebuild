/**
 * Legacy UI bridge for smart continuation (`presentation-v2` / `presentation-v3`).
 *
 * Re-exports the legacy `_ACU` contracts on top of vNext `core/types/continuation`
 * and bridges the restored UI onto vNext `services/continuation` primitives,
 * vNext chat/settings storage, and the host input boundary.
 */

import {
  CONTINUATION_AGENT_API_PRESET_ROLES,
  CONTINUATION_AGENT_PROMPT_KEYS,
  CONTINUATION_RECOVERABLE_STOP_REASONS,
  type AgentPendingFix,
  type ContinuationAgentApiPresets,
  type ContinuationAgentPrompts,
  type ContinuationEnvelope,
  type ContinuationError,
  type ContinuationErrorPhase,
  type ContinuationPendingHostTurn,
  type ContinuationPromptSegment,
  type ContinuationSettings,
  type ContinuationStage,
  type ContinuationTask,
  type ContinuationWritableModuleId,
  type StageOutline,
  type StageRevision,
  type TurnAttemptIdentity,
} from '../../core/types/continuation';
import { deepClone, deepMerge, isPlainObject } from '../../core/utils/json';
import { isAiFloor } from '../../core/utils/text';
import { getSillyTavernContext } from '../../core/host/bridge';
import { setHostInputText, triggerHostSend } from '../../core/host/input';
import {
  getActiveChatStorageIdentity,
  getChatArray,
  saveChatImmediate,
} from '../../data/storage/chat-history';
import {
  CONTINUATION_WRITABLE_MODULE_IDS,
  isContinuationWritableModule,
  normalizeStageOutline,
} from '../../services/continuation';
import { getRuntime } from '../../services/runtime';

// ─── Legacy-compatible type aliases ──────────────────────────────────────────

export type ContinuationEnvelope_ACU = ContinuationEnvelope;
export type ContinuationTask_ACU = ContinuationTask;
export type ContinuationStage_ACU = ContinuationStage;
export type StageRevision_ACU = StageRevision;
export type StageOutline_ACU = StageOutline;
export type ContinuationPromptSegment_ACU = ContinuationPromptSegment;
export type ContinuationSettings_ACU = ContinuationSettings;
export type AgentPendingFix_ACU = AgentPendingFix;
export type AgentWritableModule_ACU = ContinuationWritableModuleId;

export type ContinuationPromptKind_ACU =
  | 'outline'
  | 'agent_main'
  | 'agent_arc'
  | 'agent_maintainer'
  | 'agent_mainline'
  | 'agent_beat'
  | 'agent_reviewer'
  | 'agent_final_reviewer'
  | 'agent_web_researcher'
  | 'agent_instruction_composer'
  | 'agent_requirements_maintainer';

export const CONTINUATION_AGENT_PROMPT_KEYS_ACU = CONTINUATION_AGENT_PROMPT_KEYS;
export const CONTINUATION_RECOVERABLE_STOP_REASONS_ACU = CONTINUATION_RECOVERABLE_STOP_REASONS;
export const CONTINUATION_MAX_CONSECUTIVE_PRESSURE_TURNS_MAX_ACU = 20;
export const INTERRUPTED_HOST_TURN_UNCERTAIN_ACU = '重启前的正文无法安全归属当前轮。请核对聊天记录，再选择是否重新规划这一轮。';
export const SESSION_ENTRY_LIMIT_ACU = 300;

export class ContinuationValidationError_ACU extends Error {
  readonly error: ContinuationError;

  constructor(error: ContinuationError) {
    super(error.message);
    this.name = 'ContinuationValidationError_ACU';
    this.error = error;
  }
}

function continuationError(
  code: string,
  phase: ContinuationErrorPhase,
  message: string,
  retryable = false,
  details?: Record<string, unknown>,
): ContinuationError {
  return details ? { code, message, phase, retryable, details } : { code, message, phase, retryable };
}

function fail_ACU(code: string, phase: ContinuationErrorPhase, message: string, details?: Record<string, unknown>): never {
  throw new ContinuationValidationError_ACU(continuationError(code, phase, message, false, details));
}

// ─── Agent session log (in-memory event channel) ─────────────────────────────

export type AgentSessionEventKind_ACU =
  | 'run_started'
  | 'run_resumed'
  | 'user_message'
  | 'thought'
  | 'main_action'
  | 'protocol_retry'
  | 'tool_read'
  | 'delegation'
  | 'outline_op'
  | 'handoff'
  | 'finalize'
  | 'block'
  | 'run_failed'
  | 'run_completed';

export type AgentSessionEntryStatus_ACU = 'running' | 'done' | 'failed';

export interface AgentSessionEntry_ACU {
  id: number;
  at: number;
  kind: AgentSessionEventKind_ACU;
  title: string;
  detail: string;
  agentName: string;
  ok: boolean;
  status: AgentSessionEntryStatus_ACU;
}

export interface AgentSessionEventInput_ACU {
  kind: AgentSessionEventKind_ACU;
  title: string;
  detail?: string;
  agentName?: string;
  ok?: boolean;
  status?: AgentSessionEntryStatus_ACU;
}

const SESSION_DETAIL_LIMIT_ACU = 2000;

let sessionEntries_ACU: AgentSessionEntry_ACU[] = [];
let sessionNextId_ACU = 1;
let sessionRunning_ACU = false;
const sessionListeners_ACU = new Set<() => void>();

function notifySessionLog_ACU(): void {
  for (const listener of Array.from(sessionListeners_ACU)) {
    try { listener(); } catch { /* session log is a side channel; subscriber errors never propagate. */ }
  }
}

function truncateSessionDetail_ACU(text: string): string {
  if (text.length <= SESSION_DETAIL_LIMIT_ACU) return text;
  return `${text.slice(0, SESSION_DETAIL_LIMIT_ACU)}\n（内容过长，已截断）`;
}

function beginAgentSessionRun_ACU(label: string, detail = '', resume = false): void {
  sessionRunning_ACU = true;
  logAgentSession_ACU({ kind: resume ? 'run_resumed' : 'run_started', title: label, detail });
}

export function logAgentSession_ACU(input: AgentSessionEventInput_ACU): number {
  const id = sessionNextId_ACU++;
  const ok = input.ok !== false;
  sessionEntries_ACU.push({
    id,
    at: Date.now(),
    kind: input.kind,
    title: input.title,
    detail: truncateSessionDetail_ACU(String(input.detail ?? '')),
    agentName: String(input.agentName ?? ''),
    ok,
    status: input.status ?? (ok ? 'done' : 'failed'),
  });
  if (sessionEntries_ACU.length > SESSION_ENTRY_LIMIT_ACU) {
    sessionEntries_ACU = sessionEntries_ACU.slice(-SESSION_ENTRY_LIMIT_ACU);
  }
  if (input.kind === 'run_completed' || input.kind === 'run_failed' || input.kind === 'block') {
    sessionRunning_ACU = false;
  }
  notifySessionLog_ACU();
  return id;
}

export function readAgentSessionLog_ACU(): AgentSessionEntry_ACU[] {
  return [...sessionEntries_ACU];
}

export function hasAgentSessionEntries_ACU(): boolean {
  return sessionEntries_ACU.length > 0;
}

export function hydrateAgentSessionLog_ACU(items: readonly AgentSessionEventInput_ACU[]): number {
  if (sessionEntries_ACU.length || !items.length) return 0;
  for (const item of items) {
    const ok = item.ok !== false;
    sessionEntries_ACU.push({
      id: sessionNextId_ACU++,
      at: Date.now(),
      kind: item.kind,
      title: item.title,
      detail: truncateSessionDetail_ACU(String(item.detail ?? '')),
      agentName: String(item.agentName ?? ''),
      ok,
      status: item.status ?? (ok ? 'done' : 'failed'),
    });
  }
  if (sessionEntries_ACU.length > SESSION_ENTRY_LIMIT_ACU) {
    sessionEntries_ACU = sessionEntries_ACU.slice(-SESSION_ENTRY_LIMIT_ACU);
  }
  notifySessionLog_ACU();
  return items.length;
}

export function clearAgentSessionLog_ACU(options: { keepRunning?: boolean } = {}): void {
  sessionEntries_ACU = [];
  if (!options.keepRunning) sessionRunning_ACU = false;
  notifySessionLog_ACU();
}

export function isAgentSessionRunning_ACU(): boolean {
  return sessionRunning_ACU;
}

export function subscribeAgentSessionLog_ACU(listener: () => void): () => void {
  sessionListeners_ACU.add(listener);
  return () => { sessionListeners_ACU.delete(listener); };
}

// ─── Agent conversation floor-anchored store ─────────────────────────────────

export type AgentConversationMessageKind_ACU = 'user' | 'agent' | 'tool' | 'runtime' | 'turn' | 'handoff';

export interface AgentConversationMessage_ACU {
  id: number;
  kind: AgentConversationMessageKind_ACU;
  text: string;
  digest: string;
  turnKey: string;
  at: number;
  readKey?: string;
}

interface AgentConversationCompactionMark_ACU {
  compactedThroughId: number;
  report: string;
  at: number;
}

interface AgentConversationFloorRecord_ACU {
  schemaVersion: 2;
  updatedAt: number;
  segment: AgentConversationMessage_ACU[];
  compaction?: AgentConversationCompactionMark_ACU;
}

const AGENT_MODULE_FIELD_ACU = '_qrf_continuation_agent';
const AGENT_CONVERSATION_FIELD_ACU = '_qrf_continuation_agent_chat';
const AGENT_CONVERSATION_TEXT_LIMIT_ACU = 8000;

function isRecord_ACU(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const CONVERSATION_KINDS_ACU: readonly AgentConversationMessageKind_ACU[] = ['user', 'agent', 'tool', 'runtime', 'turn', 'handoff'];

function isConversationKind_ACU(value: unknown): value is AgentConversationMessageKind_ACU {
  return typeof value === 'string' && (CONVERSATION_KINDS_ACU as readonly string[]).includes(value);
}

function validateConversationMessage_ACU(raw: unknown): AgentConversationMessage_ACU | null {
  if (!isRecord_ACU(raw) || !isConversationKind_ACU(raw.kind)) return null;
  const text = typeof raw.text === 'string' ? raw.text : '';
  if (!text.trim()) return null;
  const id = typeof raw.id === 'number' && Number.isInteger(raw.id) && raw.id > 0 ? raw.id : 0;
  if (!id) return null;
  const message: AgentConversationMessage_ACU = {
    id,
    kind: raw.kind,
    text,
    digest: typeof raw.digest === 'string' ? raw.digest : '',
    turnKey: typeof raw.turnKey === 'string' ? raw.turnKey : '',
    at: typeof raw.at === 'number' && raw.at >= 0 ? raw.at : 0,
  };
  if (typeof raw.readKey === 'string' && raw.readKey.trim()) message.readKey = raw.readKey;
  return message;
}

function validateConversationCompaction_ACU(raw: unknown): AgentConversationCompactionMark_ACU | null {
  if (!isRecord_ACU(raw)) return null;
  const compactedThroughId = typeof raw.compactedThroughId === 'number' && Number.isInteger(raw.compactedThroughId) && raw.compactedThroughId > 0
    ? raw.compactedThroughId : 0;
  const report = typeof raw.report === 'string' ? raw.report : '';
  const at = typeof raw.at === 'number' && Number.isInteger(raw.at) && raw.at >= 0 ? raw.at : -1;
  if (!compactedThroughId || !report.trim() || at < 0) return null;
  return { compactedThroughId, report, at };
}

/**
 * Reads the display timeline (user/agent/tool/turn/handoff) from floor-anchored segments,
 * applying the non-destructive compaction projection and the optional tail window.
 */
export function readAgentConversationTimeline_ACU(
  chat?: any[],
  options?: { maxEntries?: number },
): AgentConversationMessage_ACU[] {
  const messages: unknown[] = Array.isArray(chat) ? chat : getChatArray();
  const maxEntries = options?.maxEntries;
  const limit = typeof maxEntries === 'number' && Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : Infinity;
  const segments: unknown[][] = [];
  const marksById = new Map<number, AgentConversationCompactionMark_ACU>();
  for (const message of messages) {
    if (!isRecord_ACU(message) || !Object.prototype.hasOwnProperty.call(message, AGENT_CONVERSATION_FIELD_ACU)) continue;
    const raw = message[AGENT_CONVERSATION_FIELD_ACU];
    if (!isRecord_ACU(raw)) continue;
    if (raw.schemaVersion === 2 && Array.isArray(raw.segment)) {
      segments.push(raw.segment);
      const compaction = validateConversationCompaction_ACU(raw.compaction);
      if (compaction) {
        const existing = marksById.get(compaction.compactedThroughId);
        if (!existing || compaction.at > existing.at) marksById.set(compaction.compactedThroughId, compaction);
      }
      continue;
    }
    if (raw.schemaVersion === 1 && Array.isArray(raw.messages)) {
      segments.length = 0;
      segments.push(raw.messages);
      marksById.clear();
    }
  }
  const collected: AgentConversationMessage_ACU[] = [];
  for (let s = segments.length - 1; s >= 0 && collected.length < limit; s -= 1) {
    const segment = segments[s];
    for (let i = segment.length - 1; i >= 0 && collected.length < limit; i -= 1) {
      const item = validateConversationMessage_ACU(segment[i]);
      if (item) collected.push(item);
    }
  }
  collected.reverse();
  const marks = [...marksById.values()].sort((a, b) => a.compactedThroughId - b.compactedThroughId).slice(-limit);
  if (!marks.length) return collected;
  const latestThroughId = marks[marks.length - 1].compactedThroughId;
  const describe = (mark: AgentConversationCompactionMark_ACU): string =>
    mark.compactedThroughId === latestThroughId
      ? '早期会话交接报告（此前内容对当前 AI 不可见）'
      : '早期会话交接报告（已被更晚的总结取代）';
  const timeline: AgentConversationMessage_ACU[] = [];
  let markIndex = 0;
  for (const item of collected) {
    while (markIndex < marks.length && item.id > marks[markIndex].compactedThroughId) {
      timeline.push({
        id: marks[markIndex].compactedThroughId,
        kind: 'handoff',
        text: marks[markIndex].report,
        digest: describe(marks[markIndex]),
        turnKey: '',
        at: marks[markIndex].at,
      });
      markIndex += 1;
    }
    timeline.push(item);
  }
  while (markIndex < marks.length) {
    timeline.push({
      id: marks[markIndex].compactedThroughId,
      kind: 'handoff',
      text: marks[markIndex].report,
      digest: describe(marks[markIndex]),
      turnKey: '',
      at: marks[markIndex].at,
    });
    markIndex += 1;
  }
  return timeline;
}

function resolveConversationFloor_ACU(chat: readonly unknown[]): number {
  const tail = chat.length - 1;
  if (tail < 0) return -1;
  let aiFloor = -1;
  for (let index = tail; index >= 0; index -= 1) {
    if (isAiFloor(chat[index])) { aiFloor = index; break; }
  }
  if (aiFloor < 0) return tail;
  for (let index = aiFloor + 1; index <= tail; index += 1) {
    const message = chat[index];
    if (isRecord_ACU(message) && Object.prototype.hasOwnProperty.call(message, AGENT_CONVERSATION_FIELD_ACU)) return tail;
  }
  return aiFloor;
}

function readFloorRecord_ACU(message: unknown): AgentConversationFloorRecord_ACU {
  const raw = isRecord_ACU(message) ? message[AGENT_CONVERSATION_FIELD_ACU] : undefined;
  if (isRecord_ACU(raw) && raw.schemaVersion === 2 && Array.isArray(raw.segment)) {
    const segment = raw.segment
      .map(validateConversationMessage_ACU)
      .filter((item): item is AgentConversationMessage_ACU => item !== null);
    const record: AgentConversationFloorRecord_ACU = {
      schemaVersion: 2,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
      segment,
    };
    const compaction = validateConversationCompaction_ACU(raw.compaction);
    if (compaction) record.compaction = compaction;
    return record;
  }
  if (isRecord_ACU(raw) && raw.schemaVersion === 1 && Array.isArray(raw.messages)) {
    const segment = raw.messages
      .map(validateConversationMessage_ACU)
      .filter((item): item is AgentConversationMessage_ACU => item !== null);
    return { schemaVersion: 2, updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0, segment };
  }
  return { schemaVersion: 2, updatedAt: 0, segment: [] };
}

function maxConversationMessageId_ACU(chat: readonly unknown[]): number {
  let max = 0;
  for (const message of chat) {
    if (!isRecord_ACU(message)) continue;
    const raw = message[AGENT_CONVERSATION_FIELD_ACU];
    if (!isRecord_ACU(raw)) continue;
    const list = Array.isArray(raw.segment) ? raw.segment : Array.isArray(raw.messages) ? raw.messages : [];
    for (const item of list) {
      if (isRecord_ACU(item) && typeof item.id === 'number' && Number.isInteger(item.id) && item.id > max) max = item.id;
    }
    const mark = validateConversationCompaction_ACU(raw.compaction);
    if (mark && mark.compactedThroughId > max) max = mark.compactedThroughId;
  }
  return max;
}

async function appendConversationMessages_ACU(appends: readonly {
  kind: AgentConversationMessageKind_ACU;
  text: string;
  digest?: string;
  turnKey?: string;
  readKey?: string;
}[]): Promise<boolean> {
  const usable = appends.filter(item => String(item.text ?? '').trim());
  if (!usable.length) return false;
  const chat = getChatArray();
  const targetIndex = resolveConversationFloor_ACU(chat);
  if (targetIndex < 0) return false;
  const container = chat[targetIndex];
  if (!isRecord_ACU(container)) return false;
  const record = readFloorRecord_ACU(container);
  let nextId = Math.max(maxConversationMessageId_ACU(chat) + 1, 1);
  const now = Date.now();
  const added: AgentConversationMessage_ACU[] = usable.map((item) => {
    let text = String(item.text);
    if (item.kind !== 'runtime' && text.length > AGENT_CONVERSATION_TEXT_LIMIT_ACU) {
      text = `${text.slice(0, AGENT_CONVERSATION_TEXT_LIMIT_ACU)}\n（本条内容超出 ${AGENT_CONVERSATION_TEXT_LIMIT_ACU} 字上限，已截断）`;
    }
    const message: AgentConversationMessage_ACU = {
      id: nextId++,
      kind: item.kind,
      text,
      digest: String(item.digest ?? ''),
      turnKey: String(item.turnKey ?? ''),
      at: now,
    };
    if (item.readKey) message.readKey = item.readKey;
    return message;
  });
  const hadPrevious = Object.prototype.hasOwnProperty.call(container, AGENT_CONVERSATION_FIELD_ACU);
  const previous = container[AGENT_CONVERSATION_FIELD_ACU];
  try {
    container[AGENT_CONVERSATION_FIELD_ACU] = {
      ...record,
      schemaVersion: 2,
      updatedAt: now,
      segment: [...record.segment, ...added],
    };
    await saveChatImmediate();
    return true;
  } catch (error) {
    if (hadPrevious) container[AGENT_CONVERSATION_FIELD_ACU] = previous;
    else delete container[AGENT_CONVERSATION_FIELD_ACU];
    throw new ContinuationValidationError_ACU(continuationError(
      'CONTINUATION_AGENT_SNAPSHOT_INVALID',
      'agent_persist',
      'Agent 会话记录写盘失败，已还原楼层字段',
      false,
      { targetIndex, message: error instanceof Error ? error.message : String(error) },
    ));
  }
}

// ─── Agent module floor-anchored snapshot store ──────────────────────────────

export interface AgentModuleFieldValue_ACU {
  value: unknown;
  revision: number;
  updatedAt: number;
}

export interface AgentModuleFieldRecord_ACU {
  module: AgentWritableModule_ACU;
  id: string;
  status: 'complete' | 'partial' | 'legacy_unknown';
  fields: Record<string, AgentModuleFieldValue_ACU>;
  missingFields: string[];
  updatedAt: number;
}

export interface AgentModuleFieldSnapshot_ACU {
  records: Partial<Record<AgentWritableModule_ACU, Record<string, AgentModuleFieldRecord_ACU>>>;
}

export interface AgentModuleSnapshotReadDiagnostics_ACU {
  candidates: Array<{ index: number; valid: boolean; problems: string[] }>;
  adoptedIndex: number | null;
  salvaged: boolean;
  checkpointIndex: number | null;
  foldedDeltaCount: number;
}

export interface AgentMaterialCompletionRecord_ACU {
  state: string;
  rangeStartIndex: number;
  rangeEndIndex: number;
  modules: Partial<Record<AgentWritableModule_ACU, string>>;
  updatedAt: number;
}

export interface AgentHookEntry_ACU {
  id: string;
  summary: string;
  status: string;
  importance: string;
  plantedIndex: number;
  updatedIndex: number;
  plannedPayoff: string;
  retired: boolean;
  retiredReason: string;
  [key: string]: unknown;
}

export interface AgentInfoGapEntry_ACU {
  id: string;
  topic: string;
  objectiveFact: string;
  readerKnown: string;
  characterKnowledge: Array<{ name: string; knows: string }>;
  revealStatus: string;
  revealIndex: number | null;
  retired: boolean;
  retiredReason: string;
  [key: string]: unknown;
}

export interface AgentConstraintEntry_ACU {
  id: string;
  text: string;
  reason: string;
  createdIndex: number;
  [key: string]: unknown;
}

export interface AgentStoryArcEntry_ACU {
  id: string;
  scope: string;
  title: string;
  direction: string;
  escalation: string;
  withheld: string;
  status: string;
  stageNumbers: number[];
  completionStageNumber: number | null;
  completionState: string;
  retired: boolean;
  retiredReason: string;
  [key: string]: unknown;
}

export interface AgentChronologyEntry_ACU {
  id: string;
  anchor: string;
  elapsed: string;
  precision: string;
  transition: string;
  evidenceIndexes: number[];
  updatedIndex: number;
  retired: boolean;
  retiredReason: string;
  [key: string]: unknown;
}

export interface AgentWebRefEntry_ACU {
  id: string;
  title: string;
  source: string;
  url: string;
  query: string;
  tags: string[];
  brief: string;
  summary: string;
  sourceStatus: string;
  fetchedAt: number;
  retired: boolean;
  retiredReason: string;
  [key: string]: unknown;
}

export interface AgentModuleSnapshot_ACU {
  schemaVersion: number;
  settledThroughIndex: number;
  settledPrefixFingerprint?: string;
  updatedAt: number;
  revisions: Record<AgentWritableModule_ACU | 'userRequirements', number>;
  hooks: AgentHookEntry_ACU[];
  infoGap: AgentInfoGapEntry_ACU[];
  constraints: AgentConstraintEntry_ACU[];
  storyArc: AgentStoryArcEntry_ACU[];
  chronology: AgentChronologyEntry_ACU[];
  webRefs: AgentWebRefEntry_ACU[];
  userRequirements: string[];
  materialCompletion: AgentMaterialCompletionRecord_ACU;
  pendingFixes: AgentPendingFix_ACU[];
  settlementBoundary?: unknown;
}

const AGENT_MODULE_KEYS_ACU: readonly AgentWritableModule_ACU[] = ['hooks', 'infoGap', 'constraints', 'storyArc', 'chronology', 'webRefs'];
const AGENT_MODULE_FIELD_REQUIRED_ACU: Record<AgentWritableModule_ACU, readonly string[]> = {
  hooks: ['summary', 'status', 'importance', 'plantedIndex', 'plannedPayoff'],
  infoGap: ['topic', 'objectiveFact', 'readerKnown', 'characterKnowledge', 'revealStatus'],
  constraints: ['text'],
  storyArc: ['scope', 'title', 'direction', 'escalation', 'withheld', 'status'],
  chronology: ['anchor', 'elapsed', 'precision', 'transition', 'evidenceIndexes'],
  webRefs: ['title', 'brief', 'url'],
};

function createEmptyModuleSnapshot_ACU(): AgentModuleSnapshot_ACU {
  return {
    schemaVersion: 4,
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

function normalizePendingFix_ACU(raw: unknown): AgentPendingFix_ACU | null {
  if (!isRecord_ACU(raw)) return null;
  if (typeof raw.module !== 'string' || !isContinuationWritableModule(raw.module)) return null;
  const violations = Array.isArray(raw.violations)
    ? raw.violations.filter(isRecord_ACU).map(item => ({ path: String(item.path ?? ''), message: String(item.message ?? '') }))
    : [];
  return {
    module: raw.module,
    agentName: typeof raw.agentName === 'string' ? raw.agentName : '',
    violations,
    attempts: typeof raw.attempts === 'number' ? raw.attempts : 1,
    firstFailedAtIndex: typeof raw.firstFailedAtIndex === 'number' ? raw.firstFailedAtIndex : -1,
    lastError: typeof raw.lastError === 'string' ? raw.lastError : '',
    source: typeof raw.source === 'string' ? raw.source as AgentPendingFix_ACU['source'] : 'protocol_failed',
    completion: raw.completion === 'partial' ? 'partial' : 'failed',
    rangeStartIndex: typeof raw.rangeStartIndex === 'number' ? raw.rangeStartIndex : -1,
    rangeEndIndex: typeof raw.rangeEndIndex === 'number' ? raw.rangeEndIndex : -1,
    acceptedKeys: Array.isArray(raw.acceptedKeys) ? raw.acceptedKeys.filter((item): item is string => typeof item === 'string') : [],
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
  };
}

function normalizeModuleSnapshot_ACU(raw: Record<string, any>, updatedAtFallback: number): AgentModuleSnapshot_ACU {
  const empty = createEmptyModuleSnapshot_ACU();
  const revisions = { ...empty.revisions };
  if (isRecord_ACU(raw.revisions)) {
    for (const key of [...AGENT_MODULE_KEYS_ACU, 'userRequirements'] as const) {
      const value = raw.revisions[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) revisions[key] = Math.floor(value);
    }
  }
  const mcRaw = isRecord_ACU(raw.materialCompletion) ? raw.materialCompletion : null;
  const materialCompletion: AgentMaterialCompletionRecord_ACU = mcRaw ? {
    state: typeof mcRaw.state === 'string' ? mcRaw.state : 'legacy_unknown',
    rangeStartIndex: typeof mcRaw.rangeStartIndex === 'number' ? mcRaw.rangeStartIndex : -1,
    rangeEndIndex: typeof mcRaw.rangeEndIndex === 'number' ? mcRaw.rangeEndIndex : -1,
    modules: isRecord_ACU(mcRaw.modules) ? deepClone(mcRaw.modules) as Partial<Record<AgentWritableModule_ACU, string>> : {},
    updatedAt: typeof mcRaw.updatedAt === 'number' ? mcRaw.updatedAt : 0,
  } : empty.materialCompletion;
  const pickEntries = <T,>(value: unknown): T[] => (
    Array.isArray(value) ? value.filter(isRecord_ACU).map(item => deepClone(item)) as unknown as T[] : []
  );
  const snapshot: AgentModuleSnapshot_ACU = {
    schemaVersion: typeof raw.schemaVersion === 'number' ? raw.schemaVersion : 4,
    settledThroughIndex: typeof raw.settledThroughIndex === 'number' && Number.isFinite(raw.settledThroughIndex)
      ? Math.floor(raw.settledThroughIndex) : -1,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : updatedAtFallback,
    revisions,
    hooks: pickEntries<AgentHookEntry_ACU>(raw.hooks),
    infoGap: pickEntries<AgentInfoGapEntry_ACU>(raw.infoGap),
    constraints: pickEntries<AgentConstraintEntry_ACU>(raw.constraints),
    storyArc: pickEntries<AgentStoryArcEntry_ACU>(raw.storyArc),
    chronology: pickEntries<AgentChronologyEntry_ACU>(raw.chronology),
    webRefs: pickEntries<AgentWebRefEntry_ACU>(raw.webRefs),
    userRequirements: Array.isArray(raw.userRequirements)
      ? raw.userRequirements.filter((item: unknown): item is string => typeof item === 'string')
      : [],
    materialCompletion,
    pendingFixes: Array.isArray(raw.pendingFixes)
      ? raw.pendingFixes.map(normalizePendingFix_ACU).filter((item): item is AgentPendingFix_ACU => item !== null)
      : [],
  };
  if (typeof raw.settledPrefixFingerprint === 'string') snapshot.settledPrefixFingerprint = raw.settledPrefixFingerprint;
  if (isRecord_ACU(raw.settlementBoundary)) snapshot.settlementBoundary = deepClone(raw.settlementBoundary);
  return snapshot;
}

function hasSnapshotArrays_ACU(raw: Record<string, any>): boolean {
  return AGENT_MODULE_KEYS_ACU.some(key => Array.isArray(raw[key])) || Array.isArray(raw.userRequirements);
}

let lastModuleDiagnostics_ACU: AgentModuleSnapshotReadDiagnostics_ACU = {
  candidates: [],
  adoptedIndex: null,
  salvaged: false,
  checkpointIndex: null,
  foldedDeltaCount: 0,
};

function upsertModuleEntries_ACU(
  target: Array<{ id: string; [key: string]: unknown }>,
  incoming: unknown[],
): Array<{ id: string; [key: string]: unknown }> {
  const next = [...target];
  for (const rawItem of incoming) {
    if (!isRecord_ACU(rawItem) || typeof rawItem.id !== 'string' || !rawItem.id.trim()) continue;
    const cloned = deepClone(rawItem) as { id: string; [key: string]: unknown };
    const index = next.findIndex(item => item.id === cloned.id);
    if (index >= 0) next[index] = cloned;
    else next.push(cloned);
  }
  return next;
}

function applyModuleDelta_ACU(
  snapshot: AgentModuleSnapshot_ACU,
  raw: Record<string, any>,
  fields: AgentModuleFieldSnapshot_ACU['records'],
  fallbackUpdatedAt: number,
): void {
  const updatedAt = typeof raw.updatedAt === 'number' ? raw.updatedAt : fallbackUpdatedAt;
  if (isRecord_ACU(raw.writes)) {
    for (const module of AGENT_MODULE_KEYS_ACU) {
      const incoming = raw.writes[module];
      if (!Array.isArray(incoming)) continue;
      (snapshot as unknown as Record<string, unknown>)[module] = upsertModuleEntries_ACU(
        snapshot[module] as unknown as Array<{ id: string; [key: string]: unknown }>,
        incoming,
      );
    }
  }
  if (isRecord_ACU(raw.removedIds)) {
    for (const module of AGENT_MODULE_KEYS_ACU) {
      const ids = raw.removedIds[module];
      if (!Array.isArray(ids)) continue;
      const removeSet = new Set(ids.filter((item: unknown): item is string => typeof item === 'string'));
      if (!removeSet.size) continue;
      (snapshot as unknown as Record<string, unknown>)[module] = (snapshot[module] as unknown as Array<{ id: string }>)
        .filter(item => !removeSet.has(item.id));
    }
  }
  if (Array.isArray(raw.userRequirements)) {
    snapshot.userRequirements = raw.userRequirements.filter((item: unknown): item is string => typeof item === 'string');
  }
  if (isRecord_ACU(raw.revisions)) {
    for (const key of [...AGENT_MODULE_KEYS_ACU, 'userRequirements'] as const) {
      const value = raw.revisions[key];
      if (typeof value === 'number' && Number.isFinite(value) && value > snapshot.revisions[key]) {
        snapshot.revisions[key] = Math.floor(value);
      }
    }
  }
  if (Array.isArray(raw.pendingFixes)) {
    for (const item of raw.pendingFixes.map(normalizePendingFix_ACU)) {
      if (!item) continue;
      snapshot.pendingFixes = snapshot.pendingFixes.filter(existing => existing.module !== item.module);
      snapshot.pendingFixes.push(item);
    }
  }
  if (isRecord_ACU(raw.materialCompletion)) {
    snapshot.materialCompletion = normalizeModuleSnapshot_ACU({ materialCompletion: raw.materialCompletion }, updatedAt).materialCompletion;
  }
  if (isRecord_ACU(raw.settlementBoundary)) snapshot.settlementBoundary = deepClone(raw.settlementBoundary);
  if (typeof raw.settledThroughIndex === 'number' && Number.isFinite(raw.settledThroughIndex)) {
    const nextWatermark = Math.floor(raw.settledThroughIndex);
    if (nextWatermark >= snapshot.settledThroughIndex) snapshot.settledThroughIndex = nextWatermark;
  }
  if (isRecord_ACU(raw.fieldUpserts)) {
    for (const module of AGENT_MODULE_KEYS_ACU) {
      const byId = raw.fieldUpserts[module];
      if (!isRecord_ACU(byId)) continue;
      const moduleFields = { ...(fields[module] ?? {}) };
      const revision = typeof raw.revisions?.[module] === 'number' ? raw.revisions[module] : snapshot.revisions[module];
      for (const [id, rawFields] of Object.entries(byId)) {
        if (!isRecord_ACU(rawFields)) continue;
        const existing = moduleFields[id] ?? {
          module,
          id,
          status: 'partial' as const,
          fields: {},
          missingFields: [],
          updatedAt,
        };
        const nextFields: Record<string, AgentModuleFieldValue_ACU> = { ...existing.fields };
        for (const [fieldName, write] of Object.entries(rawFields)) {
          if (!isRecord_ACU(write)) continue;
          if (write.unset === true) delete nextFields[fieldName];
          else nextFields[fieldName] = { value: deepClone(write.value), revision, updatedAt };
        }
        const missingFields = AGENT_MODULE_FIELD_REQUIRED_ACU[module].filter(required => !Object.prototype.hasOwnProperty.call(nextFields, required));
        moduleFields[id] = {
          module,
          id,
          status: missingFields.length ? 'partial' : 'complete',
          fields: nextFields,
          missingFields,
          updatedAt,
        };
      }
      fields[module] = moduleFields;
    }
  }
  snapshot.updatedAt = Math.max(snapshot.updatedAt, updatedAt);
}

interface FoldedModuleState_ACU {
  snapshot: AgentModuleSnapshot_ACU;
  fields: AgentModuleFieldSnapshot_ACU;
}

function foldModuleSnapshot_ACU(chat: readonly unknown[]): FoldedModuleState_ACU {
  interface Frame {
    index: number;
    swipeId: string;
    checkpoint?: { snapshot: AgentModuleSnapshot_ACU };
    rawSnapshot?: AgentModuleSnapshot_ACU;
    deltas: Record<string, any>[];
    hasCheckpointMismatch: boolean;
  }
  const candidates: Array<{ index: number; valid: boolean; problems: string[] }> = [];
  const frames: Frame[] = [];
  chat.forEach((message, index) => {
    if (!isRecord_ACU(message) || !Object.prototype.hasOwnProperty.call(message, AGENT_MODULE_FIELD_ACU)) return;
    const raw = message[AGENT_MODULE_FIELD_ACU];
    if (!isRecord_ACU(raw)) {
      candidates.push({ index, valid: false, problems: ['资料字段不是对象'] });
      return;
    }
    const swipeId = String(message.swipe_id ?? message.swipeId ?? '');
    if (raw.schemaVersion === 3 && Array.isArray(raw.deltas)) {
      const problems: string[] = [];
      const deltas = raw.deltas.filter(isRecord_ACU);
      let checkpoint: { snapshot: AgentModuleSnapshot_ACU } | undefined;
      let hasCheckpointMismatch = false;
      if (isRecord_ACU(raw.checkpoint)) {
        if (isRecord_ACU(raw.checkpoint.snapshot)) {
          const cpSwipe = String(raw.checkpoint.swipeId ?? '');
          if (cpSwipe === swipeId) {
            checkpoint = { snapshot: normalizeModuleSnapshot_ACU(raw.checkpoint.snapshot, 0) };
          } else {
            hasCheckpointMismatch = true;
            problems.push('基线 swipe 与当前楼层不一致，已忽略');
          }
        } else {
          problems.push('基线缺少快照');
        }
      }
      // A frame that only carries a mismatched checkpoint contributes nothing.
      if (checkpoint || deltas.length) {
        frames.push({ index, swipeId, checkpoint, deltas, hasCheckpointMismatch });
        candidates.push({ index, valid: !(hasCheckpointMismatch && !deltas.length), problems });
      } else {
        candidates.push({ index, valid: true, problems });
      }
      return;
    }
    if (hasSnapshotArrays_ACU(raw)) {
      frames.push({
        index,
        swipeId,
        rawSnapshot: normalizeModuleSnapshot_ACU(raw, 0),
        deltas: [],
        hasCheckpointMismatch: false,
      });
      candidates.push({ index, valid: true, problems: [] });
      return;
    }
    candidates.push({ index, valid: false, problems: ['无法识别的资料帧结构'] });
  });

  let baseFrameIndex = -1;
  for (let i = frames.length - 1; i >= 0; i -= 1) {
    if (frames[i].checkpoint || frames[i].rawSnapshot) { baseFrameIndex = i; break; }
  }
  const snapshot = baseFrameIndex >= 0
    ? deepClone((frames[baseFrameIndex].checkpoint?.snapshot ?? frames[baseFrameIndex].rawSnapshot) as AgentModuleSnapshot_ACU)
    : createEmptyModuleSnapshot_ACU();
  const fields: AgentModuleFieldSnapshot_ACU['records'] = {};
  let checkpointIndex: number | null = null;
  let adoptedIndex: number | null = null;
  let foldedDeltaCount = 0;
  if (baseFrameIndex >= 0) {
    checkpointIndex = frames[baseFrameIndex].index;
    adoptedIndex = frames[baseFrameIndex].index;
  }
  for (let i = Math.max(baseFrameIndex, 0); i < frames.length; i += 1) {
    const frame = frames[i];
    for (const delta of frame.deltas) {
      if (typeof delta.swipeId === 'string' && delta.swipeId !== frame.swipeId) continue;
      applyModuleDelta_ACU(snapshot, delta, fields, Date.now());
      foldedDeltaCount += 1;
    }
  }
  lastModuleDiagnostics_ACU = {
    candidates,
    adoptedIndex,
    salvaged: false,
    checkpointIndex,
    foldedDeltaCount,
  };
  return {
    snapshot,
    fields: { records: fields },
  };
}

/** Reads the folded floor-anchored module snapshot for the given chat (defaults to the active chat). */
export function readAgentModuleSnapshot_ACU(chat?: any[]): AgentModuleSnapshot_ACU {
  const messages: unknown[] = Array.isArray(chat) ? chat : getChatArray();
  return foldModuleSnapshot_ACU(messages).snapshot;
}

/** Reads the partial field-level projection from the same fold pass as the snapshot. */
export function readAgentModuleFieldSnapshot_ACU(chat?: any[]): AgentModuleFieldSnapshot_ACU {
  const messages: unknown[] = Array.isArray(chat) ? chat : getChatArray();
  return foldModuleSnapshot_ACU(messages).fields;
}

export function readAgentModuleSnapshotDiagnostics_ACU(): AgentModuleSnapshotReadDiagnostics_ACU {
  return {
    candidates: lastModuleDiagnostics_ACU.candidates.map(item => ({
      index: item.index,
      valid: item.valid,
      problems: [...item.problems],
    })),
    adoptedIndex: lastModuleDiagnostics_ACU.adoptedIndex,
    salvaged: lastModuleDiagnostics_ACU.salvaged,
    checkpointIndex: lastModuleDiagnostics_ACU.checkpointIndex,
    foldedDeltaCount: lastModuleDiagnostics_ACU.foldedDeltaCount,
  };
}

async function persistModuleSnapshot_ACU(chat: any[], snapshot: AgentModuleSnapshot_ACU): Promise<number> {
  let targetIndex = -1;
  for (let index = chat.length - 1; index >= 0; index -= 1) {
    if (isAiFloor(chat[index])) { targetIndex = index; break; }
  }
  if (targetIndex < 0) {
    fail_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', 'agent_persist', '当前聊天没有可承载资料快照的 AI 楼层（用户楼、工具楼、隐藏楼都不能承载）');
  }
  const target = chat[targetIndex];
  if (!isRecord_ACU(target)) {
    fail_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', 'agent_persist', 'Agent 资料快照的目标楼层不可用', { targetIndex });
  }
  const backups = new Map<number, { existed: boolean; previous: unknown }>();
  const assign = (index: number, value: unknown): void => {
    const container = chat[index] as Record<string, unknown>;
    if (!backups.has(index)) {
      backups.set(index, {
        existed: Object.prototype.hasOwnProperty.call(container, AGENT_MODULE_FIELD_ACU),
        previous: container[AGENT_MODULE_FIELD_ACU],
      });
    }
    if (value === undefined) delete container[AGENT_MODULE_FIELD_ACU];
    else container[AGENT_MODULE_FIELD_ACU] = value;
  };
  try {
    for (let index = targetIndex + 1; index < chat.length; index += 1) {
      if (isRecord_ACU(chat[index])) assign(index, undefined);
    }
    assign(targetIndex, {
      schemaVersion: 3,
      checkpoint: {
        swipeId: String(target.swipe_id ?? target.swipeId ?? ''),
        snapshot: deepClone(snapshot),
      },
      deltas: [],
    });
    await saveChatImmediate();
    return targetIndex;
  } catch (error) {
    for (const [index, backup] of backups) {
      const container = chat[index] as Record<string, unknown>;
      if (backup.existed) container[AGENT_MODULE_FIELD_ACU] = backup.previous;
      else delete container[AGENT_MODULE_FIELD_ACU];
    }
    throw new ContinuationValidationError_ACU(continuationError(
      'CONTINUATION_AGENT_SNAPSHOT_INVALID',
      'agent_persist',
      'Agent 资料快照写盘失败，已还原楼层字段',
      false,
      { targetIndex, message: error instanceof Error ? error.message : String(error) },
    ));
  }
}

function validateUserModuleEntries_ACU(module: AgentWritableModule_ACU, value: unknown): Array<{ id: string; [key: string]: unknown }> {
  if (!Array.isArray(value)) {
    fail_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', 'agent_persist', `资料模块 ${module} 必须是 JSON 数组`);
  }
  const result: Array<{ id: string; [key: string]: unknown }> = [];
  for (const item of value) {
    if (!isRecord_ACU(item)) {
      fail_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', 'agent_persist', `资料模块 ${module} 的条目必须是对象`);
    }
    const cloned = deepClone(item) as { id?: unknown; [key: string]: unknown };
    if (typeof cloned.id !== 'string' || !cloned.id.trim()) {
      fail_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', 'agent_persist', `资料模块 ${module} 的条目缺少非空 id`);
    }
    result.push(cloned as { id: string; [key: string]: unknown });
  }
  return result;
}

/**
 * User-facing module snapshot save. Only submitted modules are replaced; the rest keep
 * their persisted values, and all module revisions advance by one.
 */
export async function replaceAgentModuleSnapshotByUser_ACU(
  raw: unknown,
  chat?: any[],
  options: { expectedRevisions?: Partial<Record<keyof AgentModuleSnapshot_ACU['revisions'], number>> } = {},
): Promise<AgentModuleSnapshot_ACU> {
  const messages: any[] = Array.isArray(chat) ? chat : getChatArray();
  if (!messages.length) {
    fail_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', 'agent_persist', '当前聊天没有可承载资料快照的楼层');
  }
  if (!messages.some(message => isAiFloor(message))) {
    fail_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', 'agent_persist', '当前聊天没有可承载资料快照的 AI 楼层（用户楼、工具楼、隐藏楼都不能承载）');
  }
  if (!isPlainObject(raw)) {
    fail_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', 'agent_persist', '资料快照必须是 JSON 对象');
  }
  const current = readAgentModuleSnapshot_ACU(messages);
  for (const [module, expected] of Object.entries(options.expectedRevisions || {})) {
    const actual = (current.revisions as unknown as Record<string, number>)[module];
    if (typeof expected === 'number' && actual !== expected) {
      fail_ACU(
        'CONTINUATION_AGENT_SNAPSHOT_INVALID',
        'agent_persist',
        `资料「${module}」在你编辑期间已被更新（通常是续写 Agent 写入），本次保存未执行；请重新载入后再改`,
        { module, expected, actual },
      );
    }
  }
  const merged = deepClone(current);
  for (const module of AGENT_MODULE_KEYS_ACU) {
    if (!Object.prototype.hasOwnProperty.call(raw, module)) continue;
    (merged as unknown as Record<string, unknown>)[module] = validateUserModuleEntries_ACU(module, (raw as Record<string, unknown>)[module]);
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'userRequirements')) {
    const next = (raw as Record<string, unknown>).userRequirements;
    if (!Array.isArray(next) || next.some(item => typeof item !== 'string')) {
      fail_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', 'agent_persist', '用户要求必须是字符串数组');
    }
    merged.userRequirements = [...(next as string[])];
  }
  merged.schemaVersion = 4;
  merged.settledThroughIndex = Math.max(current.settledThroughIndex, 0);
  merged.updatedAt = Date.now();
  merged.revisions = {
    hooks: current.revisions.hooks + 1,
    infoGap: current.revisions.infoGap + 1,
    constraints: current.revisions.constraints + 1,
    storyArc: current.revisions.storyArc + 1,
    chronology: current.revisions.chronology + 1,
    webRefs: current.revisions.webRefs + 1,
    userRequirements: current.revisions.userRequirements + 1,
  };
  await persistModuleSnapshot_ACU(messages, merged);
  return deepClone(merged);
}

// ─── Default prompts & settings ──────────────────────────────────────────────

const PROMPT_FORCE_DEFAULT_VERSION_ACU = 'spv5.1-continuation-upstream-qa-prompts-v39';

function defaultPromptSegment(role: string, content: string, pinned = false): ContinuationPromptSegment_ACU {
  return { role, content, enabled: true, deletable: true, ...(pinned ? { pinned: true } : {}) };
}

function buildDefaultOutlinePrompt_ACU(): ContinuationPromptSegment_ACU[] {
  return [
    defaultPromptSegment(
      'system',
      '你是小说续写的阶段大纲规划代理。根据用户初始要求、既有阶段历史与最近正文，规划一个结构完整、节奏有起伏的阶段大纲。只输出符合协议的大纲 JSON，不写正文，不输出解释性文字。',
      true,
    ),
    defaultPromptSegment(
      'user',
      '【用户初始要求】\n$ORIGIN_INSTRUCTION\n\n【既有阶段历史】\n$STAGE_HISTORY\n\n【最近正文】\n$STORY_TAIL\n\n【剩余轮数】\n$REMAINING_TURNS',
    ),
  ];
}

export function buildDefaultContinuationAgentPrompts_ACU(): ContinuationAgentPrompts {
  const group = (system: string, user: string): ContinuationPromptSegment_ACU[] => [
    { ...defaultPromptSegment('system', system, true), deletable: false },
    defaultPromptSegment('user', user),
  ];
  return {
    main: group(
      '你是小说续写任务的主控 Agent。你不直接写正文，而是调度子代理、维护资料、核对进度，并产出交给正文模型的最终写作指导。引用 $HISTORY_ANCHOR 标记会话记录的插入位置。',
      '【用户初始要求】\n$ORIGIN_INSTRUCTION\n\n【用户要求】\n$USER_REQUIREMENTS\n\n【当前阶段】\n$CURRENT_STAGE\n\n【本轮目标】\n$CURRENT_TURN_GOAL\n\n$HISTORY_ANCHOR',
    ),
    arcArchitect: group(
      '你是故事总纲规划代理。依据用户要求与已发生剧情，维护跨阶段的故事总纲与卷结构，只输出符合协议的 JSON。',
      '【用户初始要求】\n$ORIGIN_INSTRUCTION\n\n【既有总纲】\n$STORY_ARC\n\n【最近正文】\n$STORY_TAIL',
    ),
    maintainer: group(
      '你是伏笔与认知维护子代理。只依据已发生的真实正文结算伏笔账本、认知信息差与故事年代学，不采信大纲计划。',
      '【现有资料】\n$HOOKS_LEDGER\n$INFO_GAP\n$CHRONOLOGY\n$ACTIVE_CONSTRAINTS\n\n【用户要求】\n$USER_REQUIREMENTS',
    ),
    mainlinePlanner: group(
      '你是主线推进策划子代理。依据当前大纲、故事总纲与最近正文，给出本轮主线推进建议。',
      '【当前阶段大纲】\n$OUTLINE_WINDOW\n\n【故事总纲】\n$STORY_ARC\n\n【最近正文】\n$STORY_TAIL',
    ),
    beatPlanner: group(
      '你是伏笔与节拍策划子代理。依据现有伏笔账本、信息差与当前轮次，给出可执行的伏笔操作与节拍建议。',
      '【现有资料】\n$HOOKS_LEDGER\n$INFO_GAP\n\n【本轮目标】\n$CURRENT_TURN_GOAL',
    ),
    reviewer: group(
      '你是连续性审查子代理。检查候选写作指导是否与既有事实、约束和节奏要求冲突，并给出审查结论。',
      '【候选指导】\n$TOOL_RESULTS\n\n【长期约束】\n$ACTIVE_CONSTRAINTS\n\n【最近正文】\n$STORY_TAIL',
    ),
    finalReviewer: group(
      '你是发送前终审子代理。核对候选写作指导与已发生事实、人物情绪和合理性是否一致，必要时要求修订。',
      '【候选指导】\n$TOOL_RESULTS\n\n【故事年代学】\n$CHRONOLOGY\n\n【长期约束】\n$ACTIVE_CONSTRAINTS',
    ),
    webResearcher: group(
      '你是网页检索子代理。按需检索并整理与故事设定相关的外部资料，写入百科资料库。',
      '【检索工具】\n$WEB_TOOL_CATALOG\n\n【已有百科资料】\n$WEB_REFS_CATALOG',
    ),
    instructionComposer: group(
      '你是写作指令编排子代理。汇总策划与审查结果，产出本轮交给正文模型的最终写作指导 JSON：{instruction, summary, constraints}。',
      '【当前阶段】\n$CURRENT_STAGE\n\n【本轮目标】\n$CURRENT_TURN_GOAL\n\n【资料】\n$AGENT_READ_MATERIALS',
    ),
    requirementsMaintainer: group(
      '你是用户要求维护子代理。依据本轮对话与既有用户要求，输出全量替换后的要求清单 JSON：{requirements, summary}。',
      '【现有用户要求】\n$USER_REQUIREMENTS\n\n【最新对话】\n$USER_INTENT',
    ),
  };
}

function buildDefaultContinuationSettings_ACU(): ContinuationSettings_ACU {
  const agentApiPresets = {} as ContinuationAgentApiPresets;
  for (const role of CONTINUATION_AGENT_API_PRESET_ROLES) {
    agentApiPresets[role] = { mode: 'inherit', presetName: '' };
  }
  return {
    stageSize: 'standard',
    customTurnMin: null,
    customTurnMax: null,
    storyArcVolumePlan: 'medium',
    customStoryArcVolumeCount: null,
    outlinePreview: false,
    autoNextStage: true,
    maxAutomaticStages: 6,
    loopTags: '',
    loopDelaySeconds: 5,
    totalDurationMinutes: 0,
    retryDelaySeconds: 3,
    generationRetryLimit: 3,
    internalAiRetryLimit: 3,
    minGenerationTokens: 1000,
    maxConsecutivePressureTurns: 8,
    storyWindowFloors: 20,
    agentHistoryTokenBudget: 120000,
    storyTailFloors: 2,
    agentReadTokenBudget: '20%',
    agentReadFallbackTokens: 6000,
    finalReview: { enabled: false, readTokenBudget: '50%', maxExtraReads: 6 },
    workflow: { autoFixEnabled: true, autoFixMaxAttempts: 3, reviseLimit: 3, repairMaxExtraReads: 2 },
    webResearch: {
      enabled: false,
      sources: { moegirl: true, wikipediaZh: true, wikipediaEn: false, baidu: false },
      searchProvider: 'searxng',
      searxngBaseUrl: '',
      maxToolRounds: 8,
      maxPages: 8,
      pageCharLimit: 4000,
      blockedDomains: '',
    },
    contextExtractRules: [],
    contextExcludeRules: [],
    agentRunBudget: { maxIterations: 24, maxDelegations: 8, maxSameAgent: 3, maxConcurrent: 3, maxReads: 12, maxExtraReads: 4 },
    apiPresetMode: 'current',
    fixedApiPresetName: '',
    promptCacheEnabled: true,
    agentApiPresets,
    outlinePrompt: buildDefaultOutlinePrompt_ACU(),
    agentPrompts: buildDefaultContinuationAgentPrompts_ACU(),
    promptForceDefaultVersion: PROMPT_FORCE_DEFAULT_VERSION_ACU,
  };
}

export function validateContinuationPromptSegments_ACU(
  value: unknown,
  phase: ContinuationErrorPhase,
  errorCode: 'CONTINUATION_ENVELOPE_INVALID' | 'CONTINUATION_PROMPT_INVALID' = 'CONTINUATION_PROMPT_INVALID',
): ContinuationPromptSegment_ACU[] {
  const failPrompt = (message: string, details?: Record<string, unknown>): never => {
    fail_ACU(errorCode, phase, message, details);
  };
  if (!Array.isArray(value)) failPrompt('提示词必须是数组');
  const rawList = value as unknown[];
  const result = rawList.map((raw, index): ContinuationPromptSegment_ACU => {
    if (!isPlainObject(raw)) failPrompt('提示词段必须是对象', { index });
    const segment = raw as Record<string, unknown>;
    if (Object.keys(segment).some(key => !['role', 'content', 'enabled', 'deletable', 'pinned'].includes(key))) {
      failPrompt('提示词段包含未知字段', { index });
    }
    if (!['system', 'user', 'assistant'].includes(segment.role as string) || typeof segment.content !== 'string') {
      failPrompt('提示词段角色或内容非法', { index });
    }
    if (segment.enabled !== undefined && typeof segment.enabled !== 'boolean') failPrompt('提示词段 enabled 非法', { index });
    if (segment.deletable !== undefined && typeof segment.deletable !== 'boolean') failPrompt('提示词段 deletable 非法', { index });
    if (segment.pinned !== undefined && typeof segment.pinned !== 'boolean') failPrompt('提示词段 pinned 非法', { index });
    if (!(segment.content as string).trim()) failPrompt('提示词段内容不能为空', { index });
    const normalized: ContinuationPromptSegment_ACU = { role: segment.role as string, content: segment.content as string };
    if (segment.enabled !== undefined) normalized.enabled = segment.enabled as boolean;
    if (segment.deletable !== undefined) normalized.deletable = segment.deletable as boolean;
    if (segment.pinned !== undefined) normalized.pinned = segment.pinned as boolean;
    return normalized;
  });
  if (!result.length) failPrompt('提示词不能为空');
  return result;
}

function normalizePromptSegmentsOrFallback_ACU(value: unknown, fallback: ContinuationPromptSegment_ACU[]): ContinuationPromptSegment_ACU[] {
  try {
    return validateContinuationPromptSegments_ACU(value, 'load');
  } catch {
    return deepClone(fallback);
  }
}

function normalizeContinuationSettings_ACU(raw: unknown): ContinuationSettings_ACU {
  const defaults = buildDefaultContinuationSettings_ACU();
  if (!isPlainObject(raw)) return defaults;
  const merged = deepMerge(deepClone(defaults), raw) as unknown as Record<string, any>;
  const numericKeys: Array<keyof ContinuationSettings_ACU> = [
    'maxAutomaticStages', 'loopDelaySeconds', 'totalDurationMinutes', 'retryDelaySeconds',
    'generationRetryLimit', 'internalAiRetryLimit', 'minGenerationTokens', 'maxConsecutivePressureTurns',
    'storyWindowFloors', 'agentHistoryTokenBudget', 'storyTailFloors', 'agentReadFallbackTokens',
  ];
  for (const key of numericKeys) {
    if (typeof merged[key] !== 'number' || !Number.isFinite(merged[key])) {
      (merged as Record<string, unknown>)[key] = (defaults as unknown as Record<string, unknown>)[key];
    }
  }
  if (merged.customTurnMin !== null) {
    if (typeof merged.customTurnMin !== 'number' || !Number.isFinite(merged.customTurnMin)) merged.customTurnMin = null;
  }
  if (merged.customTurnMax !== null) {
    if (typeof merged.customTurnMax !== 'number' || !Number.isFinite(merged.customTurnMax)) merged.customTurnMax = null;
  }
  if (merged.customStoryArcVolumeCount !== null) {
    if (typeof merged.customStoryArcVolumeCount !== 'number' || !Number.isFinite(merged.customStoryArcVolumeCount)) merged.customStoryArcVolumeCount = null;
  }
  if (!Array.isArray(merged.contextExtractRules)) merged.contextExtractRules = [];
  if (!Array.isArray(merged.contextExcludeRules)) merged.contextExcludeRules = [];
  if (!['current', 'fixed'].includes(merged.apiPresetMode)) merged.apiPresetMode = defaults.apiPresetMode;
  if (typeof merged.fixedApiPresetName !== 'string') merged.fixedApiPresetName = '';
  if (typeof merged.promptCacheEnabled !== 'boolean') merged.promptCacheEnabled = defaults.promptCacheEnabled;
  if (!['short', 'standard', 'long', 'custom'].includes(merged.stageSize)) merged.stageSize = defaults.stageSize;
  if (!['short', 'medium', 'long', 'custom'].includes(merged.storyArcVolumePlan)) merged.storyArcVolumePlan = defaults.storyArcVolumePlan;
  const agentApiPresets = {} as ContinuationAgentApiPresets;
  for (const role of CONTINUATION_AGENT_API_PRESET_ROLES) {
    const choice = isPlainObject(merged.agentApiPresets?.[role]) ? merged.agentApiPresets[role] : null;
    const mode = choice && ['inherit', 'current', 'fixed'].includes(String(choice.mode)) ? String(choice.mode) as 'inherit' | 'current' | 'fixed' : 'inherit';
    agentApiPresets[role] = { mode, presetName: typeof choice?.presetName === 'string' ? choice.presetName : '' };
  }
  const outlinePrompt = normalizePromptSegmentsOrFallback_ACU(merged.outlinePrompt, defaults.outlinePrompt);
  const defaultAgentPrompts = defaults.agentPrompts;
  const rawAgentPrompts = isPlainObject(raw.agentPrompts) ? raw.agentPrompts : {};
  const agentPrompts = {} as ContinuationAgentPrompts;
  for (const key of CONTINUATION_AGENT_PROMPT_KEYS) {
    agentPrompts[key] = normalizePromptSegmentsOrFallback_ACU(rawAgentPrompts[key], defaultAgentPrompts[key]);
  }
  const mergedFinalReview = isPlainObject(merged.finalReview) ? merged.finalReview : {};
  const mergedWorkflow = isPlainObject(merged.workflow) ? merged.workflow : {};
  const mergedBudget = isPlainObject(merged.agentRunBudget) ? merged.agentRunBudget : {};
  const mergedWeb = isPlainObject(merged.webResearch) ? merged.webResearch : {};
  const mergedWebSources = isPlainObject(mergedWeb.sources) ? mergedWeb.sources : {};
  const settings: ContinuationSettings_ACU = {
    ...(merged as unknown as ContinuationSettings_ACU),
    finalReview: {
      enabled: mergedFinalReview.enabled === true,
      readTokenBudget: typeof mergedFinalReview.readTokenBudget === 'number' || typeof mergedFinalReview.readTokenBudget === 'string'
        ? mergedFinalReview.readTokenBudget : defaults.finalReview.readTokenBudget,
      maxExtraReads: typeof mergedFinalReview.maxExtraReads === 'number' ? mergedFinalReview.maxExtraReads : defaults.finalReview.maxExtraReads,
    },
    workflow: {
      autoFixEnabled: mergedWorkflow.autoFixEnabled !== false,
      autoFixMaxAttempts: typeof mergedWorkflow.autoFixMaxAttempts === 'number' ? mergedWorkflow.autoFixMaxAttempts : defaults.workflow.autoFixMaxAttempts,
      reviseLimit: typeof mergedWorkflow.reviseLimit === 'number' ? mergedWorkflow.reviseLimit : defaults.workflow.reviseLimit,
      repairMaxExtraReads: typeof mergedWorkflow.repairMaxExtraReads === 'number' ? mergedWorkflow.repairMaxExtraReads : defaults.workflow.repairMaxExtraReads,
    },
    webResearch: {
      enabled: mergedWeb.enabled === true,
      sources: {
        moegirl: mergedWebSources.moegirl !== false,
        wikipediaZh: mergedWebSources.wikipediaZh !== false,
        wikipediaEn: mergedWebSources.wikipediaEn === true,
        baidu: mergedWebSources.baidu === true,
      },
      searchProvider: ['duckduckgo', 'serper', 'tavily', 'searxng'].includes(String(mergedWeb.searchProvider))
        ? mergedWeb.searchProvider as ContinuationSettings_ACU['webResearch']['searchProvider']
        : defaults.webResearch.searchProvider,
      searxngBaseUrl: typeof mergedWeb.searxngBaseUrl === 'string' ? mergedWeb.searxngBaseUrl : '',
      maxToolRounds: typeof mergedWeb.maxToolRounds === 'number' ? mergedWeb.maxToolRounds : defaults.webResearch.maxToolRounds,
      maxPages: typeof mergedWeb.maxPages === 'number' ? mergedWeb.maxPages : defaults.webResearch.maxPages,
      pageCharLimit: typeof mergedWeb.pageCharLimit === 'number' ? mergedWeb.pageCharLimit : defaults.webResearch.pageCharLimit,
      blockedDomains: typeof mergedWeb.blockedDomains === 'string' ? mergedWeb.blockedDomains : '',
    },
    agentRunBudget: {
      maxIterations: typeof mergedBudget.maxIterations === 'number' ? mergedBudget.maxIterations : defaults.agentRunBudget.maxIterations,
      maxDelegations: typeof mergedBudget.maxDelegations === 'number' ? mergedBudget.maxDelegations : defaults.agentRunBudget.maxDelegations,
      maxSameAgent: typeof mergedBudget.maxSameAgent === 'number' ? mergedBudget.maxSameAgent : defaults.agentRunBudget.maxSameAgent,
      maxConcurrent: typeof mergedBudget.maxConcurrent === 'number' ? mergedBudget.maxConcurrent : defaults.agentRunBudget.maxConcurrent,
      maxReads: typeof mergedBudget.maxReads === 'number' ? mergedBudget.maxReads : defaults.agentRunBudget.maxReads,
      maxExtraReads: typeof mergedBudget.maxExtraReads === 'number' ? mergedBudget.maxExtraReads : defaults.agentRunBudget.maxExtraReads,
    },
    agentApiPresets,
    outlinePrompt,
    agentPrompts,
  };
  return settings;
}

/**
 * Default settings for chats without a persisted envelope: prefer the global mirror
 * stored in vNext runtime settings and fall back to built-in defaults when unavailable.
 */
export function buildInitialContinuationSettings_ACU(): ContinuationSettings_ACU {
  try {
    const runtime = getRuntime();
    const raw = (runtime?.getSettings() as unknown as Record<string, unknown> | undefined)?.continuationGlobalSettings;
    if (raw && typeof raw === 'object') return normalizeContinuationSettings_ACU(raw);
  } catch { /* runtime not ready yet: fall back to built-in defaults. */ }
  return buildDefaultContinuationSettings_ACU();
}

function writeGlobalContinuationSettings_ACU(settings: ContinuationSettings_ACU): void {
  try {
    const runtime = getRuntime();
    if (!runtime) return;
    runtime.transactSettings(['continuationGlobalSettings'], (current) => {
      (current as unknown as Record<string, unknown>).continuationGlobalSettings = deepClone(settings);
    });
  } catch { /* mirror is best-effort; the chat envelope is already persisted. */ }
}

export function restoreContinuationPromptDefault_ACU(
  settings: ContinuationSettings_ACU,
  kind: ContinuationPromptKind_ACU,
): ContinuationSettings_ACU {
  if (kind === 'outline') {
    return { ...settings, outlinePrompt: buildDefaultOutlinePrompt_ACU() };
  }
  const keyMap: Record<Exclude<ContinuationPromptKind_ACU, 'outline'>, keyof ContinuationAgentPrompts> = {
    agent_main: 'main',
    agent_arc: 'arcArchitect',
    agent_maintainer: 'maintainer',
    agent_mainline: 'mainlinePlanner',
    agent_beat: 'beatPlanner',
    agent_reviewer: 'reviewer',
    agent_final_reviewer: 'finalReviewer',
    agent_web_researcher: 'webResearcher',
    agent_instruction_composer: 'instructionComposer',
    agent_requirements_maintainer: 'requirementsMaintainer',
  };
  const key = keyMap[kind];
  const defaults = buildDefaultContinuationAgentPrompts_ACU();
  return {
    ...settings,
    agentPrompts: { ...settings.agentPrompts, [key]: defaults[key] },
  };
}

// ─── Envelope persistence (first-floor `_qrf_continuation`) ──────────────────

const CONTINUATION_FIRST_FLOOR_FIELD_ACU = '_qrf_continuation';

let idSequence_ACU = 0;

function allocateId_ACU(prefix: string): string {
  idSequence_ACU += 1;
  const cryptoLike = (globalThis as unknown as { crypto?: { randomUUID?: () => string } }).crypto;
  const random = cryptoLike?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${random}-${idSequence_ACU}`;
}

function getCurrentChatIdentity_ACU(chat: unknown[] = getChatArray()): string {
  return String(getActiveChatStorageIdentity(chat as any) ?? '');
}

function normalizeStageOutlineOrFail_ACU(value: unknown, phase: ContinuationErrorPhase): StageOutline {
  try {
    return normalizeStageOutline(value);
  } catch (error) {
    throw new ContinuationValidationError_ACU(continuationError(
      'CONTINUATION_OUTLINE_INVALID',
      phase,
      error instanceof Error ? error.message : String(error),
    ));
  }
}

const STAGE_STATUSES_ACU = ['planning', 'awaiting_review', 'running', 'completed', 'abandoned', 'failed'] as const;
const TASK_STATUSES_ACU = ['drafting', 'awaiting_outline_review', 'paused', 'running', 'stopping_after_inflight', 'completed', 'abandoned', 'failed'] as const;
const STOP_REASONS_ACU = ['manual', 'duration_reached', 'stage_limit_reached', 'outline_validation_failed', 'internal_ai_retry_exhausted', 'generation_retry_exhausted', 'host_input_unavailable', 'api_preset_missing', 'state_invalid', 'chat_changed', 'completed'] as const;

function numberOrFallback_ACU(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function normalizeStageOrFail_ACU(raw: unknown): ContinuationStage_ACU {
  if (!isRecord_ACU(raw)) fail_ACU('CONTINUATION_ENVELOPE_INVALID', 'load', '阶段数据必须是对象');
  const rawRevisions = Array.isArray(raw.revisions) ? raw.revisions : [];
  const revisions: StageRevision[] = rawRevisions.map((item, index) => {
    if (!isRecord_ACU(item)) fail_ACU('CONTINUATION_ENVELOPE_INVALID', 'load', `阶段大纲修订 ${index} 必须是对象`);
    const reason = item.reason === 'auto_next_stage' || item.reason === 'manual_replan' ? item.reason : 'initial';
    return {
      revision: numberOrFallback_ACU(item.revision, index + 1),
      createdAt: numberOrFallback_ACU(item.createdAt, 0),
      reason,
      replanInstruction: typeof item.replanInstruction === 'string' ? item.replanInstruction : '',
      frozen: item.frozen !== false,
      outline: normalizeStageOutlineOrFail_ACU(item.outline, 'load'),
    };
  });
  const status = (STAGE_STATUSES_ACU as readonly string[]).includes(String(raw.status))
    ? raw.status as ContinuationStage_ACU['status'] : 'planning';
  const stage: ContinuationStage_ACU = {
    stageId: typeof raw.stageId === 'string' && raw.stageId ? raw.stageId : allocateId_ACU('stage'),
    stageNumber: Math.max(1, Math.floor(numberOrFallback_ACU(raw.stageNumber, 1))),
    status,
    activeRevision: numberOrFallback_ACU(raw.activeRevision, revisions[revisions.length - 1]?.revision ?? 1),
    revisions,
    activeNodeIndex: Math.max(0, Math.floor(numberOrFallback_ACU(raw.activeNodeIndex, 0))),
    activeTurnIndex: Math.max(0, Math.floor(numberOrFallback_ACU(raw.activeTurnIndex, 0))),
    completedTurns: Math.max(0, Math.floor(numberOrFallback_ACU(raw.completedTurns, 0))),
  };
  if (Array.isArray(raw.progressAdjustments)) {
    stage.progressAdjustments = deepClone(raw.progressAdjustments) as ContinuationStage_ACU['progressAdjustments'];
  }
  return stage;
}

function normalizeTaskOrFail_ACU(raw: unknown): ContinuationTask_ACU {
  if (!isRecord_ACU(raw)) fail_ACU('CONTINUATION_ENVELOPE_INVALID', 'load', '任务数据必须是对象');
  if (typeof raw.taskId !== 'string' || !raw.taskId) fail_ACU('CONTINUATION_ENVELOPE_INVALID', 'load', '任务缺少 taskId');
  const status = (TASK_STATUSES_ACU as readonly string[]).includes(String(raw.status))
    ? raw.status as ContinuationTask_ACU['status'] : 'paused';
  const stopReason = (STOP_REASONS_ACU as readonly string[]).includes(String(raw.stopReason))
    ? raw.stopReason as ContinuationTask_ACU['stopReason'] : null;
  const stages = (Array.isArray(raw.stages) ? raw.stages : []).map(normalizeStageOrFail_ACU);
  const task: ContinuationTask_ACU = {
    taskId: raw.taskId,
    originInstruction: typeof raw.originInstruction === 'string' ? raw.originInstruction : '',
    status,
    createdAt: numberOrFallback_ACU(raw.createdAt, 0),
    updatedAt: numberOrFallback_ACU(raw.updatedAt, 0),
    runStartedAt: raw.runStartedAt === null || raw.runStartedAt === undefined ? null : numberOrFallback_ACU(raw.runStartedAt, 0),
    deadlineAt: raw.deadlineAt === null || raw.deadlineAt === undefined ? null : numberOrFallback_ACU(raw.deadlineAt, 0),
    runStageCount: Math.max(0, Math.floor(numberOrFallback_ACU(raw.runStageCount, 0))),
    activeStageId: typeof raw.activeStageId === 'string' ? raw.activeStageId : null,
    stages,
    timeline: Array.isArray(raw.timeline) ? deepClone(raw.timeline.filter(isRecord_ACU)) as ContinuationTask_ACU['timeline'] : [],
    stopReason,
    lastError: isRecord_ACU(raw.lastError) ? deepClone(raw.lastError) as unknown as ContinuationError : null,
    pendingHostTurn: isRecord_ACU(raw.pendingHostTurn) ? deepClone(raw.pendingHostTurn) as unknown as ContinuationPendingHostTurn : null,
  };
  if (typeof raw.stageBudgetBaseCount === 'number') task.stageBudgetBaseCount = raw.stageBudgetBaseCount;
  if (Array.isArray(raw.progressSelections)) task.progressSelections = deepClone(raw.progressSelections);
  return task;
}

function readPersistedEnvelope_ACU(chat: unknown[] = getChatArray()): ContinuationEnvelope_ACU | null {
  if (!Array.isArray(chat) || !chat.length) return null;
  const first = chat[0];
  if (!isRecord_ACU(first)) return null;
  const raw = first[CONTINUATION_FIRST_FLOOR_FIELD_ACU];
  if (raw === undefined || raw === null) return null;
  if (!isRecord_ACU(raw) || raw.schemaVersion !== 1 || !isRecord_ACU(raw.settings)) {
    fail_ACU('CONTINUATION_ENVELOPE_INVALID', 'load', '续写信封结构非法');
  }
  return {
    schemaVersion: 1,
    settings: normalizeContinuationSettings_ACU(raw.settings),
    activeTask: raw.activeTask === null || raw.activeTask === undefined ? null : normalizeTaskOrFail_ACU(raw.activeTask),
  };
}

function safeReadPersistedEnvelope_ACU(chat: unknown[] = getChatArray()): ContinuationEnvelope_ACU | null {
  try {
    return readPersistedEnvelope_ACU(chat);
  } catch {
    return null;
  }
}

async function writePersistedEnvelope_ACU(chat: unknown[], envelope: ContinuationEnvelope_ACU): Promise<void> {
  if (!Array.isArray(chat) || !chat.length) fail_ACU('CONTINUATION_CHAT_UNAVAILABLE', 'persist', '当前没有可用的聊天');
  const first = chat[0];
  if (!isRecord_ACU(first)) fail_ACU('CONTINUATION_CHAT_UNAVAILABLE', 'persist', '聊天首楼不可用');
  const hadPrevious = Object.prototype.hasOwnProperty.call(first, CONTINUATION_FIRST_FLOOR_FIELD_ACU);
  const previous = first[CONTINUATION_FIRST_FLOOR_FIELD_ACU];
  first[CONTINUATION_FIRST_FLOOR_FIELD_ACU] = deepClone(envelope);
  try {
    await saveChatImmediate();
  } catch (error) {
    if (hadPrevious) first[CONTINUATION_FIRST_FLOOR_FIELD_ACU] = previous;
    else delete first[CONTINUATION_FIRST_FLOOR_FIELD_ACU];
    fail_ACU('CONTINUATION_PERSIST_FAILED', 'persist', error instanceof Error ? `续写状态落盘失败：${error.message}` : '续写状态落盘失败');
  }
}

// ─── Host generation bridge state ────────────────────────────────────────────

const liveHostClaims_ACU = new Map<string, string>();
let hostWatcher_ACU: {
  timer: ReturnType<typeof setInterval>;
  timeout: ReturnType<typeof setTimeout>;
  chatId: string;
  attemptId: string;
} | null = null;

function hasLiveHostClaim_ACU(chatId: string): boolean {
  return liveHostClaims_ACU.has(chatId);
}

function clearHostWatcher_ACU(): void {
  if (!hostWatcher_ACU) return;
  clearInterval(hostWatcher_ACU.timer);
  clearTimeout(hostWatcher_ACU.timeout);
  hostWatcher_ACU = null;
}

function isHostGenerating_ACU(): boolean {
  try {
    const ctx = getSillyTavernContext() as unknown as Record<string, any> | undefined;
    if (!ctx) return false;
    if (typeof ctx.isGenerating === 'function') return Boolean(ctx.isGenerating());
    return Boolean(ctx.isGenerating);
  } catch {
    return false;
  }
}

function triggerHostRegenerate_ACU(): boolean {
  try {
    const ctx = getSillyTavernContext() as unknown as Record<string, any> | undefined;
    if (!ctx) return false;
    if (typeof ctx.generate === 'function') {
      const pending = ctx.generate('regenerate');
      if (pending && typeof pending.then === 'function') Promise.resolve(pending).catch((): undefined => undefined);
      return true;
    }
    if (typeof ctx.executeSlashCommandsWithOptions === 'function') {
      const pending = ctx.executeSlashCommandsWithOptions('/regenerate');
      if (pending && typeof pending.then === 'function') Promise.resolve(pending).catch((): undefined => undefined);
      return true;
    }
  } catch { /* host API unavailable */ }
  return false;
}

function stopHostGenerationInternal_ACU(): void {
  try {
    const ctx = getSillyTavernContext() as unknown as Record<string, any> | undefined;
    if (ctx && typeof ctx.stopGeneration === 'function') ctx.stopGeneration();
  } catch { /* host API unavailable */ }
}

// ─── Orchestrator ────────────────────────────────────────────────────────────

interface ContinuationAgentTurnPlanResult_ACU {
  instruction: string;
  attempts: number;
  apiPreset: {
    presetName: string;
    source: 'current' | 'fixed';
    reason: 'fixed_preset' | 'current_configuration';
  };
}

export interface ContinuationPreparedTurnInstruction_ACU {
  identity: TurnAttemptIdentity;
  instruction: ContinuationAgentTurnPlanResult_ACU;
}

export interface ContinuationOrchestratorResult_ACU {
  envelope: ContinuationEnvelope_ACU;
  task: ContinuationTask_ACU;
  planning?: {
    attempts: number;
    apiPreset: ContinuationAgentTurnPlanResult_ACU['apiPreset'];
    requiresReview: boolean;
  };
}

type OrchestratorHostTurnResult_ACU = ContinuationOrchestratorResult_ACU & {
  preparedTurn?: ContinuationPreparedTurnInstruction_ACU;
  retryHostGeneration?: boolean;
};

type SendAgentMessageResult_ACU = ContinuationOrchestratorResult_ACU & {
  created: boolean;
  interrupted: boolean;
  disposition: 'continue_now' | 'queued_after_host' | 'accepted_without_resume';
  detail?: string;
  shouldContinue: boolean;
};

interface RepairPendingMaterialsResult_ACU extends ContinuationOrchestratorResult_ACU {
  repairedModules: AgentWritableModule_ACU[];
  failedModules: string[];
  steps: unknown[];
}

let mutationBusy_ACU = false;

async function withMutationLock_ACU<T>(task: () => Promise<T>): Promise<T> {
  if (mutationBusy_ACU) {
    fail_ACU('CONTINUATION_OPERATION_BUSY', 'persist', '续写操作正在进行中，请稍后再试。');
  }
  mutationBusy_ACU = true;
  try {
    return await task();
  } finally {
    mutationBusy_ACU = false;
  }
}

const deadlineTimers_ACU = new Map<string, ReturnType<typeof setTimeout>>();

function clearDeadlineTimer_ACU(chatId: string): void {
  const timer = deadlineTimers_ACU.get(chatId);
  if (timer !== undefined) {
    clearTimeout(timer);
    deadlineTimers_ACU.delete(chatId);
  }
}

function scheduleDeadlineTimer_ACU(chatId: string, deadlineAt: number | null, onFire: () => void): void {
  clearDeadlineTimer_ACU(chatId);
  if (deadlineAt === null) return;
  const delay = Math.max(0, Math.min(deadlineAt - Date.now(), 0x7fffffff));
  const timer = setTimeout(() => {
    deadlineTimers_ACU.delete(chatId);
    onFire();
  }, delay);
  deadlineTimers_ACU.set(chatId, timer);
}

function activeStageOf_ACU(task: ContinuationTask_ACU): ContinuationStage_ACU | null {
  if (!task.activeStageId) return null;
  return task.stages.find(stage => stage.stageId === task.activeStageId) ?? null;
}

function activeRevisionOf_ACU(stage: ContinuationStage_ACU | null): StageRevision | null {
  if (!stage) return null;
  return stage.revisions.find(revision => revision.revision === stage.activeRevision)
    ?? stage.revisions[stage.revisions.length - 1]
    ?? null;
}

function locateTurn_ACU(outline: StageOutline, completedTurns: number): { nodeIndex: number; turnIndex: number; done: boolean } {
  let consumed = 0;
  for (let nodeIndex = 0; nodeIndex < outline.nodes.length; nodeIndex += 1) {
    const node = outline.nodes[nodeIndex];
    const turns = Array.isArray(node.turns) ? node.turns : [];
    if (completedTurns < consumed + turns.length) {
      return { nodeIndex, turnIndex: completedTurns - consumed, done: false };
    }
    consumed += turns.length;
  }
  return { nodeIndex: Math.max(0, outline.nodes.length - 1), turnIndex: 0, done: true };
}

function resolveStageTurnCount_ACU(settings: ContinuationSettings_ACU): number {
  if (settings.stageSize === 'short') return 4;
  if (settings.stageSize === 'long') return 9;
  if (settings.stageSize === 'custom') {
    const min = Math.max(1, Math.floor(Number(settings.customTurnMin) || 1));
    const max = Math.max(min, Math.floor(Number(settings.customTurnMax) || min));
    return Math.min(50, Math.max(1, Math.min(max, Math.max(min, Math.round((min + max) / 2)))));
  }
  return 6;
}

function buildGeneratedOutline_ACU(task: ContinuationTask_ACU, stageNumber: number, settings: ContinuationSettings_ACU): StageOutline {
  const total = resolveStageTurnCount_ACU(settings);
  const origin = task.originInstruction.trim().replace(/\s+/g, ' ').slice(0, 80) || '续写剧情';
  const pacings: Array<'setup' | 'pressure' | 'turn' | 'cooldown'> = ['setup', 'pressure', 'turn', 'cooldown'];
  const firstNodeTurns = total <= 1 ? 1 : Math.ceil(total / 2);
  const secondNodeTurns = total - firstNodeTurns;
  const buildTurn = (id: string, index: number) => ({
    id,
    goal: index === 0
      ? `承接现有剧情，围绕「${origin}」展开本轮场景。`
      : `围绕「${origin}」推进第 ${index + 1} 轮剧情，保持人物与事实连续。`,
    pacing: pacings[index % pacings.length],
  });
  const nodes: unknown[] = [{
    id: `node-${stageNumber}-1`,
    title: '开场推进',
    goal: `围绕「${origin}」建立本阶段的冲突与目标。`,
    suggestedTurns: firstNodeTurns,
    turns: Array.from({ length: firstNodeTurns }, (_item, index) => buildTurn(`turn-${stageNumber}-${index + 1}`, index)),
  }];
  if (secondNodeTurns > 0) {
    nodes.push({
      id: `node-${stageNumber}-2`,
      title: '深化与收束',
      goal: `围绕「${origin}」推进冲突并在阶段末形成新状态。`,
      suggestedTurns: secondNodeTurns,
      turns: Array.from({ length: secondNodeTurns }, (_item, index) => buildTurn(`turn-${stageNumber}-${firstNodeTurns + index + 1}`, firstNodeTurns + index)),
    });
  }
  return normalizeStageOutlineOrFail_ACU({
    schemaVersion: 1,
    title: `第 ${stageNumber} 阶段`,
    goal: origin,
    role: stageNumber === 1 ? 'setup' : 'development',
    tempo: 'mixed',
    totalTurns: total,
    nodes,
  }, 'outline_validate');
}

function createTaskRecord_ACU(originInstruction: string): ContinuationTask_ACU {
  const now = Date.now();
  return {
    taskId: allocateId_ACU('task'),
    originInstruction,
    status: 'paused',
    createdAt: now,
    updatedAt: now,
    runStartedAt: null,
    deadlineAt: null,
    runStageCount: 0,
    stageBudgetBaseCount: 0,
    activeStageId: null,
    stages: [],
    timeline: [{ id: allocateId_ACU('timeline'), at: now, kind: 'task_created' }],
    stopReason: null,
    lastError: null,
    pendingHostTurn: null,
  };
}

function planStageForTask_ACU(task: ContinuationTask_ACU, settings: ContinuationSettings_ACU): ContinuationStage_ACU {
  const now = Date.now();
  const stageNumber = task.stages.reduce((max, stage) => Math.max(max, stage.stageNumber), 0) + 1;
  const outline = buildGeneratedOutline_ACU(task, stageNumber, settings);
  const revision: StageRevision = {
    revision: 1,
    createdAt: now,
    reason: 'initial',
    replanInstruction: '',
    frozen: !settings.outlinePreview,
    outline,
  };
  const stage: ContinuationStage_ACU = {
    stageId: allocateId_ACU('stage'),
    stageNumber,
    status: settings.outlinePreview ? 'awaiting_review' : 'running',
    activeRevision: 1,
    revisions: [revision],
    activeNodeIndex: 0,
    activeTurnIndex: 0,
    completedTurns: 0,
    progressAdjustments: [],
  };
  task.stages.push(stage);
  task.activeStageId = stage.stageId;
  task.updatedAt = now;
  if (settings.outlinePreview) task.status = 'awaiting_outline_review';
  return stage;
}

function prepareTurnInstruction_ACU(
  task: ContinuationTask_ACU,
  stage: ContinuationStage_ACU,
  revision: StageRevision,
  settings: ContinuationSettings_ACU,
  chat: unknown[],
): ContinuationPreparedTurnInstruction_ACU | null {
  const outline = revision.outline;
  const located = locateTurn_ACU(outline, stage.completedTurns);
  if (located.done) return null;
  stage.activeNodeIndex = located.nodeIndex;
  stage.activeTurnIndex = located.turnIndex;
  const node = outline.nodes[located.nodeIndex];
  const turn = node?.turns[located.turnIndex];
  if (!node || !turn) return null;
  const now = Date.now();
  const identity: TurnAttemptIdentity = {
    chatIdentity: getCurrentChatIdentity_ACU(chat),
    taskId: task.taskId,
    stageId: stage.stageId,
    revision: revision.revision,
    nodeId: node.id,
    turnId: turn.id,
    attemptId: allocateId_ACU('attempt'),
  };
  const tailFloors = Math.max(0, Math.floor(Number(settings.storyTailFloors) || 0));
  const tail = tailFloors > 0
    ? chat
      .filter(message => isRecord_ACU(message) && !message.is_user && !message.is_system && typeof message.mes === 'string' && String(message.mes).trim())
      .slice(-tailFloors)
      .map(message => String((message as Record<string, unknown>).mes))
      .join('\n')
      .slice(-2000)
    : '';
  const parts = [
    task.originInstruction.trim(),
    tail ? `【最近正文】\n${tail}` : '',
    `【第 ${stage.stageNumber} 阶段 · 第 ${stage.completedTurns + 1} 轮 / 共 ${outline.totalTurns} 轮】`,
    `大纲：${outline.title}`,
    `节点：${node.title} — ${node.goal}`,
    `本轮目标（${turn.pacing}）：${turn.goal}`,
  ].filter(Boolean);
  const fixedPreset = settings.apiPresetMode === 'fixed';
  const instruction: ContinuationAgentTurnPlanResult_ACU = {
    instruction: parts.join('\n\n'),
    attempts: 1,
    apiPreset: {
      presetName: fixedPreset ? settings.fixedApiPresetName : '',
      source: fixedPreset ? 'fixed' : 'current',
      reason: fixedPreset ? 'fixed_preset' : 'current_configuration',
    },
  };
  task.pendingHostTurn = {
    identity,
    capture: {
      capturedAt: now,
      capturedChatLength: chat.length,
      capturedAiFloorCount: chat.filter(isAiFloor).length,
      generationSeq: null,
    },
    retryCount: 0,
    status: 'awaiting_generation',
  };
  return { identity, instruction };
}

class BridgeContinuationOrchestrator_ACU {
  constructor(private readonly notify: () => void) {}

  private async persist(envelope: ContinuationEnvelope_ACU, chat: unknown[]): Promise<void> {
    await writePersistedEnvelope_ACU(chat, envelope);
    this.notify();
  }

  private async stopEnvelopeInternal_ACU(
    envelope: ContinuationEnvelope_ACU,
    task: ContinuationTask_ACU,
    stopReason: ContinuationTask_ACU['stopReason'],
    chat: unknown[],
  ): Promise<ContinuationOrchestratorResult_ACU> {
    const now = Date.now();
    const nextTask: ContinuationTask_ACU = {
      ...task,
      status: 'paused',
      stopReason,
      pendingHostTurn: null,
      updatedAt: now,
    };
    const nextEnvelope: ContinuationEnvelope_ACU = { ...envelope, activeTask: nextTask };
    await this.persist(nextEnvelope, chat);
    clearDeadlineTimer_ACU(getCurrentChatIdentity_ACU(chat));
    return { envelope: nextEnvelope, task: nextTask };
  }

  async createTask(input: { originInstruction: string }): Promise<ContinuationOrchestratorResult_ACU> {
    return withMutationLock_ACU(async () => {
      const origin = String(input?.originInstruction ?? '').trim();
      if (!origin) fail_ACU('CONTINUATION_ORIGIN_INSTRUCTION_EMPTY', 'outline_validate', '续写任务需要非空的初始要求');
      const chat = getChatArray();
      const persisted = readPersistedEnvelope_ACU(chat);
      const base: ContinuationEnvelope_ACU = persisted ?? {
        schemaVersion: 1,
        settings: buildInitialContinuationSettings_ACU(),
        activeTask: null,
      };
      const existing = base.activeTask;
      if (existing && !['completed', 'abandoned', 'failed'].includes(existing.status)) {
        fail_ACU('CONTINUATION_TASK_STATE_INVALID', 'persist', '当前聊天已有未完成的智能续写任务');
      }
      const task = createTaskRecord_ACU(origin);
      const envelope: ContinuationEnvelope_ACU = { schemaVersion: 1, settings: base.settings, activeTask: task };
      await this.persist(envelope, chat);
      return { envelope, task };
    });
  }

  async acceptOutline(input: { outline?: StageOutline_ACU } = {}): Promise<ContinuationOrchestratorResult_ACU> {
    return withMutationLock_ACU(async () => {
      const chat = getChatArray();
      const envelope = readPersistedEnvelope_ACU(chat);
      if (!envelope || !envelope.activeTask) fail_ACU('CONTINUATION_TASK_NOT_FOUND', 'persist', '没有可确认大纲的任务');
      const task = envelope.activeTask;
      const stage = activeStageOf_ACU(task);
      const revision = activeRevisionOf_ACU(stage);
      if (!stage || !revision || task.status !== 'awaiting_outline_review' || stage.status !== 'awaiting_review' || revision.frozen) {
        fail_ACU('CONTINUATION_TASK_STATE_INVALID', 'outline_validate', '当前任务没有可确认的大纲预览');
      }
      const outline = normalizeStageOutlineOrFail_ACU(input.outline ?? revision.outline, 'outline_validate');
      const now = Date.now();
      revision.outline = outline;
      revision.frozen = true;
      stage.status = 'running';
      stage.activeNodeIndex = 0;
      stage.activeTurnIndex = 0;
      task.status = 'paused';
      task.stopReason = null;
      task.lastError = null;
      task.updatedAt = now;
      await this.persist(envelope, chat);
      return { envelope, task };
    });
  }

  async replaceSettings(input: { settings: ContinuationSettings_ACU }): Promise<ContinuationEnvelope_ACU> {
    return withMutationLock_ACU(async () => {
      const chat = getChatArray();
      const settings = normalizeContinuationSettings_ACU(input?.settings);
      const persisted = readPersistedEnvelope_ACU(chat);
      const envelope: ContinuationEnvelope_ACU = persisted
        ? { ...persisted, settings }
        : { schemaVersion: 1, settings, activeTask: null };
      await writePersistedEnvelope_ACU(chat, envelope);
      writeGlobalContinuationSettings_ACU(settings);
      this.notify();
      return envelope;
    });
  }

  async continueTask(options: { replanInterruptedAttemptId?: string } = {}): Promise<OrchestratorHostTurnResult_ACU> {
    return withMutationLock_ACU(async () => {
      const chat = getChatArray();
      const envelope = readPersistedEnvelope_ACU(chat);
      if (!envelope || !envelope.activeTask) fail_ACU('CONTINUATION_TASK_NOT_FOUND', 'persist', '没有可继续的续写任务');
      let task = envelope.activeTask;
      if (['awaiting_outline_review', 'stopping_after_inflight', 'abandoned', 'completed', 'failed'].includes(task.status)) {
        fail_ACU('CONTINUATION_TASK_STATE_INVALID', 'persist', '当前任务不可继续');
      }
      if (task.stopReason !== null && !CONTINUATION_RECOVERABLE_STOP_REASONS_ACU.includes(task.stopReason)) {
        fail_ACU('CONTINUATION_TASK_STATE_INVALID', 'persist', '已停止的任务不可继续');
      }
      const chatId = getCurrentChatIdentity_ACU(chat);
      const pending = task.pendingHostTurn ?? null;
      if (pending && pending.status === 'awaiting_generation') {
        if (hasLiveHostClaim_ACU(chatId)) {
          fail_ACU('CONTINUATION_OPERATION_BUSY', 'persist', '当前轮次正在等待宿主生成结果');
        }
        task.pendingHostTurn = null;
      } else if (pending) {
        if (options.replanInterruptedAttemptId) {
          task.pendingHostTurn = null;
        } else if (pending.status === 'retry_ready' || (pending.status === 'exhausted' && task.stopReason === 'generation_retry_exhausted')) {
          const now = Date.now();
          task = {
            ...task,
            status: 'running',
            stopReason: null,
            lastError: null,
            updatedAt: now,
            pendingHostTurn: { ...pending, status: 'retry_ready' },
          };
          envelope.activeTask = task;
          await this.persist(envelope, chat);
          return { envelope, task, retryHostGeneration: true };
        } else {
          task.pendingHostTurn = null;
        }
      }
      const now = Date.now();
      if (task.deadlineAt !== null && now >= task.deadlineAt) {
        return this.stopEnvelopeInternal_ACU(envelope, task, 'duration_reached', chat);
      }
      let stage = activeStageOf_ACU(task);
      if (!stage) {
        stage = planStageForTask_ACU(task, envelope.settings);
        if (task.status === 'awaiting_outline_review') {
          envelope.activeTask = task;
          await this.persist(envelope, chat);
          return { envelope, task };
        }
      } else if (stage.status === 'completed') {
        const maxAuto = Math.max(1, Math.floor(Number(envelope.settings.maxAutomaticStages) || 1));
        const startedStages = task.stages.filter(item => item.status !== 'abandoned').length;
        if (!envelope.settings.autoNextStage || startedStages >= maxAuto) {
          task.status = 'completed';
          task.stopReason = 'completed';
          task.updatedAt = now;
          envelope.activeTask = task;
          await this.persist(envelope, chat);
          logAgentSession_ACU({ kind: 'run_completed', title: '任务完成', detail: `已完成 ${task.stages.length} 个阶段。` });
          return { envelope, task };
        }
        stage = planStageForTask_ACU(task, envelope.settings);
        if (task.status === 'awaiting_outline_review') {
          envelope.activeTask = task;
          await this.persist(envelope, chat);
          return { envelope, task };
        }
      } else if (stage.status === 'awaiting_review') {
        fail_ACU('CONTINUATION_TASK_STATE_INVALID', 'persist', '当前阶段大纲尚待确认');
      } else if (stage.status === 'abandoned') {
        fail_ACU('CONTINUATION_TASK_STATE_INVALID', 'persist', '当前阶段已放弃');
      }
      if (!stage) fail_ACU('CONTINUATION_TASK_STATE_INVALID', 'persist', '当前没有可执行的阶段');
      let revision = activeRevisionOf_ACU(stage);
      if (!revision) {
        stage = planStageForTask_ACU(task, envelope.settings);
        revision = activeRevisionOf_ACU(stage);
      }
      if (!revision) fail_ACU('CONTINUATION_TASK_STATE_INVALID', 'persist', '当前阶段缺少可执行的大纲');
      const located = locateTurn_ACU(revision.outline, stage.completedTurns);
      if (located.done) {
        stage.status = 'completed';
        stage.completedTurns = revision.outline.totalTurns;
        task.status = 'paused';
        task.updatedAt = now;
        envelope.activeTask = task;
        await this.persist(envelope, chat);
        return { envelope, task };
      }
      if (!revision.frozen) {
        revision.frozen = true;
        stage.status = 'running';
      } else if (stage.status !== 'running') {
        stage.status = 'running';
      }
      task.status = 'running';
      task.stopReason = null;
      task.lastError = null;
      task.updatedAt = now;
      task.runStartedAt = task.runStartedAt ?? now;
      if (task.deadlineAt === null && envelope.settings.totalDurationMinutes > 0) {
        task.deadlineAt = now + envelope.settings.totalDurationMinutes * 60_000;
      }
      const preparedTurn = prepareTurnInstruction_ACU(task, stage, revision, envelope.settings, chat);
      if (!preparedTurn) fail_ACU('CONTINUATION_TASK_STATE_INVALID', 'turn_prompt', '当前轮次的大纲游标不可用');
      envelope.activeTask = task;
      await this.persist(envelope, chat);
      scheduleDeadlineTimer_ACU(chatId, task.deadlineAt, () => {
        void this.handleDeadline_ACU(chatId, task.taskId);
      });
      if (!isAgentSessionRunning_ACU()) {
        beginAgentSessionRun_ACU(
          `第 ${stage.stageNumber} 阶段 · 第 ${stage.completedTurns + 1} 轮`,
          `节点：${preparedTurn.identity.nodeId} · 轮次：${preparedTurn.identity.turnId}`,
        );
      }
      logAgentSession_ACU({ kind: 'thought', title: '已准备本轮写作指导', detail: preparedTurn.instruction.instruction.slice(0, 600) });
      return { envelope, task, preparedTurn };
    });
  }

  async retryCurrentTurn(): Promise<OrchestratorHostTurnResult_ACU> {
    const envelope = safeReadPersistedEnvelope_ACU();
    const task = envelope?.activeTask ?? null;
    if (!envelope || !task || !task.pendingHostTurn) return this.continueTask();
    return withMutationLock_ACU(async () => {
      const chat = getChatArray();
      const current = readPersistedEnvelope_ACU(chat);
      if (!current || !current.activeTask) fail_ACU('CONTINUATION_TASK_NOT_FOUND', 'persist', '没有可重试的续写任务');
      const target = current.activeTask;
      if (['completed', 'abandoned', 'failed', 'awaiting_outline_review'].includes(target.status)) {
        fail_ACU('CONTINUATION_TASK_STATE_INVALID', 'persist', '当前任务不可重试');
      }
      const now = Date.now();
      target.status = 'running';
      target.stopReason = null;
      target.lastError = null;
      target.updatedAt = now;
      if (target.pendingHostTurn) target.pendingHostTurn = { ...target.pendingHostTurn, status: 'retry_ready' };
      await this.persist(current, chat);
      return { envelope: current, task: target, retryHostGeneration: true };
    });
  }

  async stopTask(): Promise<ContinuationOrchestratorResult_ACU> {
    return withMutationLock_ACU(async () => {
      const chat = getChatArray();
      const envelope = readPersistedEnvelope_ACU(chat);
      if (!envelope || !envelope.activeTask) fail_ACU('CONTINUATION_TASK_NOT_FOUND', 'persist', '没有可停止的续写任务');
      const task = envelope.activeTask;
      if (['completed', 'abandoned', 'failed'].includes(task.status)) return { envelope, task };
      return this.stopEnvelopeInternal_ACU(envelope, task, 'manual', chat);
    });
  }

  async sendAgentMessage(input: { text: string }): Promise<SendAgentMessageResult_ACU> {
    return withMutationLock_ACU(async () => {
      const text = String(input?.text ?? '').trim();
      if (!text) fail_ACU('CONTINUATION_ORIGIN_INSTRUCTION_EMPTY', 'agent_loop', '消息内容不能为空');
      const chat = getChatArray();
      let envelope = readPersistedEnvelope_ACU(chat);
      let created = false;
      let interrupted = false;
      if (!envelope || !envelope.activeTask) {
        const base: ContinuationEnvelope_ACU = envelope ?? {
          schemaVersion: 1,
          settings: buildInitialContinuationSettings_ACU(),
          activeTask: null,
        };
        const task = createTaskRecord_ACU(text);
        envelope = { schemaVersion: 1, settings: base.settings, activeTask: task };
        created = true;
        await appendConversationMessages_ACU([{ kind: 'user', text, digest: '你的消息' }]);
        logAgentSession_ACU({ kind: 'user_message', title: '你的消息', detail: text });
        await this.persist(envelope, chat);
        return { envelope, task, created, interrupted, disposition: 'continue_now', shouldContinue: true };
      }
      const task = envelope.activeTask;
      await appendConversationMessages_ACU([{ kind: 'user', text, digest: '你的消息' }]);
      logAgentSession_ACU({ kind: 'user_message', title: '你的消息', detail: text });
      const chatId = getCurrentChatIdentity_ACU(chat);
      if (task.pendingHostTurn?.status === 'awaiting_generation' && hasLiveHostClaim_ACU(chatId)) {
        task.updatedAt = Date.now();
        await this.persist(envelope, chat);
        return {
          envelope,
          task,
          created,
          interrupted,
          disposition: 'queued_after_host',
          detail: '消息已排队，会在当前正文完成后生效。',
          shouldContinue: false,
        };
      }
      if (task.status === 'awaiting_outline_review') {
        await this.persist(envelope, chat);
        return {
          envelope,
          task,
          created,
          interrupted,
          disposition: 'accepted_without_resume',
          detail: '当前正在等待确认大纲，请先确认大纲后再继续。',
          shouldContinue: false,
        };
      }
      if (['completed', 'abandoned', 'failed'].includes(task.status)) {
        await this.persist(envelope, chat);
        return {
          envelope,
          task,
          created,
          interrupted,
          disposition: 'accepted_without_resume',
          detail: '当前任务已结束，请清空后重新创建任务。',
          shouldContinue: false,
        };
      }
      if (task.status === 'running' || task.status === 'stopping_after_inflight') {
        interrupted = true;
        liveHostClaims_ACU.delete(chatId);
        clearHostWatcher_ACU();
        stopHostGenerationInternal_ACU();
      }
      task.status = 'paused';
      task.stopReason = null;
      task.lastError = null;
      task.pendingHostTurn = null;
      task.updatedAt = Date.now();
      await this.persist(envelope, chat);
      return { envelope, task, created, interrupted, disposition: 'continue_now', shouldContinue: true };
    });
  }

  async replaceActiveOutline(input: {
    outline: StageOutline_ACU;
    expectedStageId?: string;
    expectedRevision?: number;
  }): Promise<ContinuationOrchestratorResult_ACU> {
    return withMutationLock_ACU(async () => {
      const chat = getChatArray();
      const envelope = readPersistedEnvelope_ACU(chat);
      if (!envelope || !envelope.activeTask) fail_ACU('CONTINUATION_TASK_NOT_FOUND', 'persist', '没有可保存大纲的任务');
      const task = envelope.activeTask;
      const stage = activeStageOf_ACU(task);
      if (!stage) fail_ACU('CONTINUATION_TASK_STATE_INVALID', 'persist', '当前任务没有可编辑的阶段');
      const staleMessage = '底稿已过期：编辑期间大纲已被更新，保存会覆盖新大纲。请放弃草稿后基于最新大纲重新编辑。';
      if (typeof input.expectedStageId === 'string' && input.expectedStageId !== stage.stageId) {
        fail_ACU('CONTINUATION_TASK_STATE_INVALID', 'outline_validate', staleMessage);
      }
      if (typeof input.expectedRevision === 'number' && input.expectedRevision !== stage.activeRevision) {
        fail_ACU('CONTINUATION_TASK_STATE_INVALID', 'outline_validate', staleMessage);
      }
      const outline = normalizeStageOutlineOrFail_ACU(input.outline, 'outline_validate');
      const now = Date.now();
      const current = activeRevisionOf_ACU(stage);
      if (current && !current.frozen) {
        current.outline = outline;
        current.frozen = true;
      } else {
        const nextRevisionNumber = stage.revisions.reduce((max, item) => Math.max(max, item.revision), 0) + 1;
        stage.revisions.push({
          revision: nextRevisionNumber,
          createdAt: now,
          reason: 'manual_replan',
          replanInstruction: '',
          frozen: true,
          outline,
        });
        stage.activeRevision = nextRevisionNumber;
      }
      const active = activeRevisionOf_ACU(stage);
      if (active) {
        const located = locateTurn_ACU(active.outline, stage.completedTurns);
        stage.activeNodeIndex = located.nodeIndex;
        stage.activeTurnIndex = located.turnIndex;
        if (located.done && stage.status === 'running') stage.status = 'completed';
      }
      task.updatedAt = now;
      await this.persist(envelope, chat);
      return { envelope, task };
    });
  }

  async replanRemaining(input: { instruction?: string } = {}): Promise<ContinuationOrchestratorResult_ACU> {
    return withMutationLock_ACU(async () => {
      const chat = getChatArray();
      const envelope = readPersistedEnvelope_ACU(chat);
      if (!envelope || !envelope.activeTask) fail_ACU('CONTINUATION_TASK_NOT_FOUND', 'persist', '没有可重新规划的任务');
      const task = envelope.activeTask;
      if (['completed', 'abandoned', 'failed'].includes(task.status)) {
        fail_ACU('CONTINUATION_TASK_STATE_INVALID', 'persist', '当前任务不可重新规划');
      }
      const now = Date.now();
      const instruction = String(input?.instruction ?? '').trim();
      let stage = activeStageOf_ACU(task);
      if (!stage) {
        stage = planStageForTask_ACU(task, envelope.settings);
      } else {
        const current = activeRevisionOf_ACU(stage);
        const baseOutline = current?.outline ?? buildGeneratedOutline_ACU(task, stage.stageNumber, envelope.settings);
        const nextRevision = stage.revisions.reduce((max, item) => Math.max(max, item.revision), 0) + 1;
        const preview = envelope.settings.outlinePreview === true;
        stage.revisions.push({
          revision: nextRevision,
          createdAt: now,
          reason: 'manual_replan',
          replanInstruction: instruction,
          frozen: !preview,
          outline: deepClone(baseOutline),
        });
        stage.activeRevision = nextRevision;
        stage.status = preview ? 'awaiting_review' : 'running';
        task.status = preview ? 'awaiting_outline_review' : 'paused';
      }
      task.stopReason = null;
      task.lastError = null;
      task.updatedAt = now;
      await this.persist(envelope, chat);
      return { envelope, task };
    });
  }

  async abandonAndCreate(input: { originInstruction: string; confirmAbandon?: boolean }): Promise<ContinuationOrchestratorResult_ACU> {
    return withMutationLock_ACU(async () => {
      const origin = String(input?.originInstruction ?? '').trim();
      if (!origin) fail_ACU('CONTINUATION_ORIGIN_INSTRUCTION_EMPTY', 'outline_validate', '续写任务需要非空的初始要求');
      const chat = getChatArray();
      const persisted = readPersistedEnvelope_ACU(chat);
      const base: ContinuationEnvelope_ACU = persisted ?? {
        schemaVersion: 1,
        settings: buildInitialContinuationSettings_ACU(),
        activeTask: null,
      };
      const existing = base.activeTask;
      if (existing && !['completed', 'abandoned', 'failed'].includes(existing.status) && input?.confirmAbandon !== true) {
        fail_ACU('CONTINUATION_TASK_STATE_INVALID', 'persist', '当前聊天有未完成任务；放弃并新建需要明确确认');
      }
      const task = createTaskRecord_ACU(origin);
      const envelope: ContinuationEnvelope_ACU = { schemaVersion: 1, settings: base.settings, activeTask: task };
      await this.persist(envelope, chat);
      return { envelope, task };
    });
  }

  async repairPendingMaterials(input: { modules: readonly AgentWritableModule_ACU[] }): Promise<RepairPendingMaterialsResult_ACU> {
    return withMutationLock_ACU(async () => {
      const rawModules: unknown[] = Array.isArray(input?.modules) ? [...input.modules] : [];
      const invalid = rawModules.filter(module => typeof module !== 'string' || !isContinuationWritableModule(module));
      if (!rawModules.length || invalid.length) {
        fail_ACU(
          'CONTINUATION_AGENT_SNAPSHOT_INVALID',
          'agent_persist',
          invalid.length
            ? `这些资料模块没有安全的定向补足入口：${invalid.join(', ')}`
            : '请选择至少一个可补足的资料模块',
        );
      }
      const modules = [...new Set(rawModules as AgentWritableModule_ACU[])].filter(module =>
        (CONTINUATION_WRITABLE_MODULE_IDS as readonly string[]).includes(module));
      const chat = getChatArray();
      const envelope = readPersistedEnvelope_ACU(chat);
      if (!envelope || !envelope.activeTask) fail_ACU('CONTINUATION_TASK_NOT_FOUND', 'persist', '没有可补足资料的续写任务');
      const task = envelope.activeTask;
      if (task.status !== 'paused') fail_ACU('CONTINUATION_TASK_STATE_INVALID', 'agent_persist', '只有续写暂停空档允许补足资料');
      if (hasLiveHostClaim_ACU(getCurrentChatIdentity_ACU(chat))) {
        fail_ACU('CONTINUATION_OPERATION_BUSY', 'agent_persist', '宿主正文仍在生成，暂不能补足资料');
      }
      const snapshot = readAgentModuleSnapshot_ACU(chat);
      const pendingModules = new Set(snapshot.pendingFixes.map(item => item.module));
      const legacyOverall = snapshot.materialCompletion.state === 'legacy_unknown';
      const ineligible = modules.filter(module => !pendingModules.has(module)
        && snapshot.materialCompletion.modules[module] !== 'legacy_unknown'
        && !legacyOverall);
      if (ineligible.length) {
        fail_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', 'agent_persist', `这些模块当前没有待补足缺口：${ineligible.join(', ')}`);
      }
      const now = Date.now();
      const next = deepClone(snapshot);
      const targetSet = new Set(modules);
      next.pendingFixes = next.pendingFixes.filter(item => !targetSet.has(item.module));
      const nextCompletionModules = { ...next.materialCompletion.modules };
      for (const module of modules) nextCompletionModules[module] = 'complete_no_change';
      next.materialCompletion = {
        state: next.pendingFixes.length ? 'partial' : 'complete_no_change',
        rangeStartIndex: next.materialCompletion.rangeStartIndex,
        rangeEndIndex: next.materialCompletion.rangeEndIndex,
        modules: nextCompletionModules,
        updatedAt: now,
      };
      for (const module of modules) next.revisions[module] = (next.revisions[module] ?? 0) + 1;
      next.updatedAt = now;
      await persistModuleSnapshot_ACU(chat, next);
      logAgentSession_ACU({ kind: 'outline_op', title: '已补足资料模块', detail: modules.join('、') });
      this.notify();
      return { envelope, task, repairedModules: modules, failedModules: [] as string[], steps: [] as unknown[] };
    });
  }

  async clearContinuationData(): Promise<{
    envelope: ContinuationEnvelope_ACU;
    task: ContinuationTask_ACU | null;
    clearedModules: boolean;
    clearedConversation: boolean;
  }> {
    return withMutationLock_ACU(async () => {
      const chat = getChatArray();
      const persisted = readPersistedEnvelope_ACU(chat);
      const settings = persisted?.settings ?? buildInitialContinuationSettings_ACU();
      const envelope: ContinuationEnvelope_ACU = { schemaVersion: 1, settings, activeTask: null };
      await writePersistedEnvelope_ACU(chat, envelope);
      let clearedModules = false;
      let clearedConversation = false;
      for (const message of chat) {
        if (!isRecord_ACU(message)) continue;
        if (Object.prototype.hasOwnProperty.call(message, AGENT_MODULE_FIELD_ACU)) {
          delete message[AGENT_MODULE_FIELD_ACU];
          clearedModules = true;
        }
        if (Object.prototype.hasOwnProperty.call(message, AGENT_CONVERSATION_FIELD_ACU)) {
          delete message[AGENT_CONVERSATION_FIELD_ACU];
          clearedConversation = true;
        }
      }
      if (clearedModules || clearedConversation) {
        try { await saveChatImmediate(); } catch { /* envelope save already persisted; fields clear in memory. */ }
      }
      clearAgentSessionLog_ACU();
      clearDeadlineTimer_ACU(getCurrentChatIdentity_ACU(chat));
      this.notify();
      return { envelope, task: null as ContinuationTask_ACU | null, clearedModules, clearedConversation };
    });
  }

  restoreDeadlineForCurrentChat(): void {
    const envelope = safeReadPersistedEnvelope_ACU();
    const task = envelope?.activeTask;
    if (!task || task.status !== 'running' || task.deadlineAt === null) return;
    const chatId = getCurrentChatIdentity_ACU();
    scheduleDeadlineTimer_ACU(chatId, task.deadlineAt, () => {
      void this.handleDeadline_ACU(chatId, task.taskId);
    });
  }

  readAutoContinueState(): {
    eligible: boolean;
    delaySeconds: number;
    chatIdentity: string | undefined;
    taskId: string | null;
  } {
    const envelope = safeReadPersistedEnvelope_ACU();
    const task = envelope?.activeTask ?? null;
    const chatIdentity = getCurrentChatIdentity_ACU();
    return {
      eligible: false,
      delaySeconds: envelope?.settings.loopDelaySeconds ?? 0,
      chatIdentity: chatIdentity || undefined,
      taskId: task?.taskId ?? null,
    };
  }

  readPendingHostTurn(): {
    settings: ContinuationSettings_ACU;
    pending: NonNullable<ContinuationTask_ACU['pendingHostTurn']>;
    taskStopped: boolean;
    taskRunning: boolean;
  } | null {
    const envelope = safeReadPersistedEnvelope_ACU();
    const task = envelope?.activeTask;
    if (!envelope || !task || !task.pendingHostTurn) return null;
    return {
      settings: envelope.settings,
      pending: deepClone(task.pendingHostTurn),
      taskStopped: ['paused', 'completed', 'abandoned', 'failed'].includes(task.status),
      taskRunning: task.status === 'running',
    };
  }

  async completeHostTurn(identity: TurnAttemptIdentity, _messageIndex?: number): Promise<void> {
    try {
      await withMutationLock_ACU(async () => {
        const chat = getChatArray();
        const envelope = readPersistedEnvelope_ACU(chat);
        const task = envelope?.activeTask;
        if (!envelope || !task) return;
        if (!task.pendingHostTurn || task.pendingHostTurn.identity.attemptId !== identity.attemptId) return;
        if (task.status !== 'running') return;
        const now = Date.now();
        const stage = activeStageOf_ACU(task);
        const revision = activeRevisionOf_ACU(stage);
        if (stage && revision) {
          const totalTurns = revision.outline.totalTurns;
          const previousCompleted = stage.completedTurns;
          if (stage.completedTurns < totalTurns) stage.completedTurns = Math.min(totalTurns, stage.completedTurns + 1);
          if (stage.completedTurns >= totalTurns) {
            stage.status = 'completed';
            stage.completedTurns = totalTurns;
          } else {
            stage.status = 'running';
            const located = locateTurn_ACU(revision.outline, stage.completedTurns);
            stage.activeNodeIndex = located.nodeIndex;
            stage.activeTurnIndex = located.turnIndex;
          }
          task.status = 'paused';
          task.stopReason = null;
          task.lastError = null;
          task.pendingHostTurn = null;
          task.updatedAt = now;
          envelope.activeTask = task;
          await appendConversationMessages_ACU([{
            kind: 'runtime',
            text: `第 ${stage.stageNumber} 阶段已完成 ${stage.completedTurns}/${totalTurns} 轮（本轮从 ${previousCompleted} 推进）。`,
            digest: '轮次结算',
          }]);
          await this.persist(envelope, chat);
          logAgentSession_ACU({
            kind: 'run_completed',
            title: '本轮完成',
            detail: `第 ${stage.stageNumber} 阶段进度 ${stage.completedTurns}/${totalTurns}`,
          });
          return;
        }
        task.status = 'paused';
        task.pendingHostTurn = null;
        task.updatedAt = now;
        envelope.activeTask = task;
        await this.persist(envelope, chat);
        logAgentSession_ACU({ kind: 'run_completed', title: '本轮完成', detail: '宿主正文已返回，任务已暂停待继续。' });
      });
    } catch (error) {
      console.warn('[UB·数据库][续写桥] 宿主轮次结算失败:', error);
    }
  }

  async markHostRetryStarted(identity: TurnAttemptIdentity): Promise<void> {
    try {
      await withMutationLock_ACU(async () => {
        const chat = getChatArray();
        const envelope = readPersistedEnvelope_ACU(chat);
        const task = envelope?.activeTask;
        if (!envelope || !task || !task.pendingHostTurn || task.pendingHostTurn.identity.attemptId !== identity.attemptId) return;
        task.status = 'running';
        task.pendingHostTurn = { ...task.pendingHostTurn, status: 'awaiting_generation' };
        task.updatedAt = Date.now();
        envelope.activeTask = task;
        await this.persist(envelope, chat);
      });
    } catch { /* best-effort status refresh */ }
  }

  async pauseForHostInputFailure(identity?: TurnAttemptIdentity): Promise<ContinuationOrchestratorResult_ACU | null> {
    try {
      return await withMutationLock_ACU(async () => {
        const chat = getChatArray();
        const envelope = readPersistedEnvelope_ACU(chat);
        const task = envelope?.activeTask;
        if (!envelope || !task) return null;
        if (identity && task.pendingHostTurn && task.pendingHostTurn.identity.attemptId !== identity.attemptId) {
          return { envelope, task };
        }
        const now = Date.now();
        task.status = 'paused';
        task.stopReason = 'host_input_unavailable';
        task.lastError = continuationError('CONTINUATION_HOST_INPUT_UNAVAILABLE', 'host_send', '宿主输入框不可用，智能续写已暂停。');
        task.pendingHostTurn = null;
        task.updatedAt = now;
        await this.persist(envelope, chat);
        logAgentSession_ACU({ kind: 'run_failed', title: '宿主输入不可用', detail: '无法写入或发送酒馆输入框，任务已暂停。', ok: false });
        return { envelope, task };
      });
    } catch {
      return null;
    }
  }

  async handleDeadline_ACU(chatId: string, taskId: string): Promise<void> {
    try {
      await withMutationLock_ACU(async () => {
        const chat = getChatArray();
        if (getCurrentChatIdentity_ACU(chat) !== chatId) return;
        const envelope = readPersistedEnvelope_ACU(chat);
        const task = envelope?.activeTask;
        if (!envelope || !task || task.taskId !== taskId || task.status !== 'running') return;
        const nextTask: ContinuationTask_ACU = {
          ...task,
          status: 'paused',
          stopReason: 'duration_reached',
          pendingHostTurn: null,
          updatedAt: Date.now(),
        };
        const nextEnvelope: ContinuationEnvelope_ACU = { ...envelope, activeTask: nextTask };
        await this.persist(nextEnvelope, chat);
        logAgentSession_ACU({ kind: 'run_failed', title: '总时长已用完', detail: '续写任务因总时长上限停止。', ok: false });
      });
    } catch { /* deadline enforcement is best-effort while another mutation runs. */ }
  }
}

// ─── Host generation bridge ──────────────────────────────────────────────────

class ContinuationHostBridge_ACU {
  private readonly listeners = new Set<() => void>();

  constructor(private readonly orchestrator: BridgeContinuationOrchestrator_ACU) {}

  subscribeStateChanges(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  notify(): void {
    for (const listener of Array.from(this.listeners)) {
      try { listener(); } catch { /* subscribers must not break host events. */ }
    }
  }

  async send(prepared: ContinuationPreparedTurnInstruction_ACU): Promise<boolean> {
    const instruction = String(prepared?.instruction?.instruction ?? '').trim();
    if (!instruction) return false;
    const chatId = getCurrentChatIdentity_ACU();
    const beforeChat = getChatArray();
    const beforeLength = beforeChat.length;
    const beforeLast = beforeChat[beforeLength - 1];
    const beforeMes = isRecord_ACU(beforeLast) ? String(beforeLast.mes ?? '') : '';
    clearHostWatcher_ACU();
    if (!setHostInputText(instruction) || !triggerHostSend()) {
      liveHostClaims_ACU.delete(chatId);
      await this.orchestrator.pauseForHostInputFailure(prepared.identity);
      this.notify();
      return false;
    }
    liveHostClaims_ACU.set(chatId, prepared.identity.attemptId);
    this.watchGeneration_ACU(chatId, prepared.identity, beforeLength, beforeLast, beforeMes);
    return true;
  }

  private watchGeneration_ACU(
    chatId: string,
    identity: TurnAttemptIdentity,
    beforeLength: number,
    beforeLast: unknown,
    beforeMes: string,
  ): void {
    clearHostWatcher_ACU();
    const isDone = (): boolean => {
      const chat = getChatArray();
      const last = chat[chat.length - 1];
      if (!isRecord_ACU(last) || !isAiFloor(last)) return false;
      const lastMes = String(last.mes ?? '').trim();
      if (!lastMes) return false;
      const grew = chat.length > beforeLength;
      const changed = last !== beforeLast || lastMes !== beforeMes.trim();
      return (grew || changed) && !isHostGenerating_ACU();
    };
    const finish = (): void => {
      clearHostWatcher_ACU();
      liveHostClaims_ACU.delete(chatId);
      void this.orchestrator.completeHostTurn(identity, getChatArray().length - 1);
    };
    const timer = setInterval(() => {
      try {
        if (liveHostClaims_ACU.get(chatId) !== identity.attemptId) {
          clearHostWatcher_ACU();
          return;
        }
        if (isDone()) finish();
      } catch { /* polling must never throw into timers. */ }
    }, 500);
    const timeout = setTimeout(() => {
      clearHostWatcher_ACU();
      liveHostClaims_ACU.delete(chatId);
      this.notify();
    }, 15 * 60_000);
    hostWatcher_ACU = { timer, timeout, chatId, attemptId: identity.attemptId };
  }

  async retryHostGeneration(): Promise<boolean> {
    const chatId = getCurrentChatIdentity_ACU();
    const pending = safeReadPersistedEnvelope_ACU()?.activeTask?.pendingHostTurn ?? null;
    const beforeChat = getChatArray();
    const beforeLength = beforeChat.length;
    const beforeLast = beforeChat[beforeLength - 1];
    const beforeMes = isRecord_ACU(beforeLast) ? String(beforeLast.mes ?? '') : '';
    if (!triggerHostRegenerate_ACU()) return false;
    if (pending) {
      liveHostClaims_ACU.set(chatId, pending.identity.attemptId);
      this.watchGeneration_ACU(chatId, pending.identity, beforeLength, beforeLast, beforeMes);
      await this.orchestrator.markHostRetryStarted(pending.identity);
    }
    return true;
  }

  stopHostGeneration(): void {
    const chatId = getCurrentChatIdentity_ACU();
    liveHostClaims_ACU.delete(chatId);
    clearHostWatcher_ACU();
    stopHostGenerationInternal_ACU();
    this.notify();
  }

  hasLiveClaim(chatIdentity: string): boolean {
    return liveHostClaims_ACU.has(chatIdentity);
  }

  invalidateStartedByChat(chatIdentity: string): void {
    liveHostClaims_ACU.delete(chatIdentity);
    if (hostWatcher_ACU?.chatId === chatIdentity) clearHostWatcher_ACU();
  }

  dispose(): void {
    clearHostWatcher_ACU();
    liveHostClaims_ACU.clear();
    this.listeners.clear();
  }
}

// ─── Continuation runtime singleton ──────────────────────────────────────────

export interface ContinuationRuntime_ACU {
  orchestrator: BridgeContinuationOrchestrator_ACU;
  bridge: ContinuationHostBridge_ACU;
  initialize(): Promise<ContinuationEnvelope_ACU | null>;
  read(): ContinuationEnvelope_ACU | null;
  dispose(): void;
}

let continuationRuntime_ACU: ContinuationRuntime_ACU | null = null;

function createContinuationRuntime_ACU(): ContinuationRuntime_ACU {
  let bridge!: ContinuationHostBridge_ACU;
  const orchestrator = new BridgeContinuationOrchestrator_ACU(() => { bridge?.notify(); });
  bridge = new ContinuationHostBridge_ACU(orchestrator);
  return {
    orchestrator,
    bridge,
    async initialize(): Promise<ContinuationEnvelope_ACU | null> {
      const envelope = readPersistedEnvelope_ACU();
      orchestrator.restoreDeadlineForCurrentChat();
      return envelope;
    },
    read(): ContinuationEnvelope_ACU | null {
      const persisted = readPersistedEnvelope_ACU();
      const task = persisted?.activeTask;
      if (persisted && task && task.status === 'running' && task.pendingHostTurn?.status === 'awaiting_generation') {
        if (!hasLiveHostClaim_ACU(getCurrentChatIdentity_ACU())) {
          return {
            ...persisted,
            activeTask: { ...task, status: 'paused', pendingHostTurn: null, updatedAt: Date.now() },
          };
        }
      }
      return persisted;
    },
    dispose(): void {
      bridge.dispose();
      clearDeadlineTimer_ACU(getCurrentChatIdentity_ACU());
      if (continuationRuntime_ACU?.orchestrator === orchestrator) continuationRuntime_ACU = null;
    },
  };
}

export function getContinuationRuntime_ACU(): ContinuationRuntime_ACU {
  if (!continuationRuntime_ACU) continuationRuntime_ACU = createContinuationRuntime_ACU();
  return continuationRuntime_ACU;
}
