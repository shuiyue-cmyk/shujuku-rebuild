
import { getChatArray_ACU, saveChatToHostStrict_ACU } from '../../../data/gateways/chat-gateway';
import { ContinuationValidationError_ACU, createContinuationError_ACU } from '../model';
import {
  AGENT_CONVERSATION_FIELD_ACU,
  AGENT_CONVERSATION_MESSAGE_KINDS_ACU,
  AGENT_CONVERSATION_SCHEMA_VERSION_ACU,
  AGENT_CONVERSATION_SEGMENT_SCHEMA_VERSION_ACU,
  type AgentConversationAppend_ACU,
  type AgentConversationCompactionMark_ACU,
  type AgentConversationFloorRecord_ACU,
  type AgentConversationMessage_ACU,
  type AgentConversationMessageKind_ACU,
  type AgentConversationSnapshot_ACU,
} from './agent-model';
import { isAiFloor_ACU } from '../../../shared/ai-floor';

export const AGENT_CONVERSATION_TEXT_LIMIT_ACU = 8000;

const KIND_PREFIXES_ACU: Record<AgentConversationMessageKind_ACU, string> = {
  user: '【用户】',
  agent: '',
  tool: '【工具结果】',
  runtime: '【运行时快照】',
  turn: '【新的一轮】',
  handoff: '【早期会话交接报告】',
};

function isRecord_ACU(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isKind_ACU(value: unknown): value is AgentConversationMessageKind_ACU {
  return typeof value === 'string' && (AGENT_CONVERSATION_MESSAGE_KINDS_ACU as readonly string[]).includes(value);
}

function truncateText_ACU(text: string): string {
  if (text.length <= AGENT_CONVERSATION_TEXT_LIMIT_ACU) return text;
  return `${text.slice(0, AGENT_CONVERSATION_TEXT_LIMIT_ACU)}\n（本条内容超出 ${AGENT_CONVERSATION_TEXT_LIMIT_ACU} 字上限，已截断）`;
}

export function buildEmptyAgentConversation_ACU(): AgentConversationSnapshot_ACU {
  return { schemaVersion: AGENT_CONVERSATION_SCHEMA_VERSION_ACU, nextId: 1, updatedAt: 0, messages: [] };
}

function validateMessage_ACU(raw: unknown): AgentConversationMessage_ACU | null {
  if (!isRecord_ACU(raw)) return null;
  if (!isKind_ACU(raw.kind)) return null;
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
  if (typeof raw.readKey === 'string' && raw.readKey.trim()) message.readKey = raw.readKey.trim();
  return message;
}

export function validateAgentConversationSnapshot_ACU(raw: unknown): AgentConversationSnapshot_ACU | null {
  if (!isRecord_ACU(raw)) return null;
  if (raw.schemaVersion !== AGENT_CONVERSATION_SCHEMA_VERSION_ACU) return null;
  if (!Array.isArray(raw.messages)) return null;
  const messages = raw.messages.flatMap(item => { const message = validateMessage_ACU(item); return message ? [message] : []; });
  const highestId = messages.reduce((max, message) => Math.max(max, message.id), 0);
  const declaredNextId = typeof raw.nextId === 'number' && Number.isInteger(raw.nextId) && raw.nextId > 0 ? raw.nextId : 1;
  return {
    schemaVersion: AGENT_CONVERSATION_SCHEMA_VERSION_ACU,
    nextId: Math.max(declaredNextId, highestId + 1),
    updatedAt: typeof raw.updatedAt === 'number' && raw.updatedAt >= 0 ? raw.updatedAt : 0,
    messages,
  };
}

function isNonNegativeInteger_ACU(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isStringArray_ACU(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim().length > 0);
}

function hasExactKeys_ACU(raw: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const allowed = new Set([...required, ...optional]);
  return required.every(key => Object.prototype.hasOwnProperty.call(raw, key))
    && Object.keys(raw).every(key => allowed.has(key));
}

function validateCompactionMark_ACU(raw: unknown): AgentConversationCompactionMark_ACU | null {
  if (!isRecord_ACU(raw)) return null;
  const compactedThroughId = typeof raw.compactedThroughId === 'number' && Number.isInteger(raw.compactedThroughId) && raw.compactedThroughId > 0 ? raw.compactedThroughId : 0;
  const report = typeof raw.report === 'string' ? raw.report : '';
  const at = isNonNegativeInteger_ACU(raw.at) ? raw.at : -1;
  if (!compactedThroughId || !report.trim() || at < 0) return null;
  if (!Object.prototype.hasOwnProperty.call(raw, 'schemaVersion')) {
    return { compactedThroughId, report, at };
  }
  if (raw.schemaVersion !== 2 || !isRecord_ACU(raw.summaryState) || !isRecord_ACU(raw.metrics)) return null;
  const state = raw.summaryState;
  const stateKeys = ['currentGoal', 'effectiveConstraints', 'decisions', 'completedItems', 'pendingItems', 'blockers', 'continuityFacts', 'readKeys', 'recentTurns'];
  if (!hasExactKeys_ACU(state, stateKeys)
    || typeof state.currentGoal !== 'string'
    || !isStringArray_ACU(state.effectiveConstraints)
    || !isStringArray_ACU(state.decisions)
    || !isStringArray_ACU(state.completedItems)
    || !isStringArray_ACU(state.pendingItems)
    || !isStringArray_ACU(state.blockers)
    || !isStringArray_ACU(state.continuityFacts)
    || !isStringArray_ACU(state.readKeys)
    || !isStringArray_ACU(state.recentTurns)) return null;
  const metrics = raw.metrics;
  const metricKeys = ['sourceFromId', 'sourceThroughId', 'beforeTokens', 'afterTokens', 'fixedPromptTokens', 'reportTokens', 'targetTokens', 'triggerTokens', 'droppedMessages', 'droppedTurns', 'degraded'];
  if (!hasExactKeys_ACU(metrics, metricKeys, ['degradationReason'])
    || !isNonNegativeInteger_ACU(metrics.sourceFromId)
    || !isNonNegativeInteger_ACU(metrics.sourceThroughId)
    || !isNonNegativeInteger_ACU(metrics.beforeTokens)
    || !isNonNegativeInteger_ACU(metrics.afterTokens)
    || !isNonNegativeInteger_ACU(metrics.fixedPromptTokens)
    || !isNonNegativeInteger_ACU(metrics.reportTokens)
    || !isNonNegativeInteger_ACU(metrics.targetTokens)
    || !isNonNegativeInteger_ACU(metrics.triggerTokens)
    || !isNonNegativeInteger_ACU(metrics.droppedMessages)
    || !isNonNegativeInteger_ACU(metrics.droppedTurns)
    || typeof metrics.degraded !== 'boolean'
    || (Object.prototype.hasOwnProperty.call(metrics, 'degradationReason') && (typeof metrics.degradationReason !== 'string' || !metrics.degradationReason.trim()))
    || metrics.sourceFromId <= 0
    || metrics.sourceThroughId < metrics.sourceFromId) return null;
  return {
    schemaVersion: 2,
    compactedThroughId,
    report,
    summaryState: {
      currentGoal: state.currentGoal,
      effectiveConstraints: [...state.effectiveConstraints],
      decisions: [...state.decisions],
      completedItems: [...state.completedItems],
      pendingItems: [...state.pendingItems],
      blockers: [...state.blockers],
      continuityFacts: [...state.continuityFacts],
      readKeys: [...state.readKeys],
      recentTurns: [...state.recentTurns],
    },
    at,
    metrics: {
      sourceFromId: metrics.sourceFromId,
      sourceThroughId: metrics.sourceThroughId,
      beforeTokens: metrics.beforeTokens,
      afterTokens: metrics.afterTokens,
      fixedPromptTokens: metrics.fixedPromptTokens,
      reportTokens: metrics.reportTokens,
      targetTokens: metrics.targetTokens,
      triggerTokens: metrics.triggerTokens,
      droppedMessages: metrics.droppedMessages,
      droppedTurns: metrics.droppedTurns,
      degraded: metrics.degraded,
      ...(typeof metrics.degradationReason === 'string' ? { degradationReason: metrics.degradationReason } : {}),
    },
  };
}

export function validateAgentConversationFloorRecord_ACU(raw: unknown): AgentConversationFloorRecord_ACU | null {
  if (!isRecord_ACU(raw)) return null;
  if (raw.schemaVersion !== AGENT_CONVERSATION_SEGMENT_SCHEMA_VERSION_ACU) return null;
  if (!Array.isArray(raw.segment)) return null;
  const segment = raw.segment.flatMap(item => { const message = validateMessage_ACU(item); return message ? [message] : []; });
  const record: AgentConversationFloorRecord_ACU = {
    schemaVersion: AGENT_CONVERSATION_SEGMENT_SCHEMA_VERSION_ACU,
    updatedAt: typeof raw.updatedAt === 'number' && raw.updatedAt >= 0 ? raw.updatedAt : 0,
    segment,
  };
  const compaction = readFloorCompaction_ACU(raw);
  if (compaction) record.compaction = compaction;
  return record;
}

function readFloorCompaction_ACU(raw: Record<string, unknown>): AgentConversationCompactionMark_ACU | null {
  if (Object.prototype.hasOwnProperty.call(raw, 'compaction')) {
    const compaction = validateCompactionMark_ACU(raw.compaction);
    if (!compaction) {
      throw new ContinuationValidationError_ACU(createContinuationError_ACU(
        'CONTINUATION_AGENT_SNAPSHOT_INVALID',
        'load',
        'Agent 会话压缩标记版本或字段无效',
        false,
      ));
    }
    return compaction;
  }
  return null;
}

export function readActiveAgentConversationCompactionMark_ACU(chat?: any[]): AgentConversationCompactionMark_ACU | null {
  const messages = Array.isArray(chat) ? chat : getChatArray_ACU();
  let active: AgentConversationCompactionMark_ACU | null = null;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    if (!Object.prototype.hasOwnProperty.call(message, AGENT_CONVERSATION_FIELD_ACU)) continue;
    const raw = (message as Record<string, unknown>)[AGENT_CONVERSATION_FIELD_ACU];
    const record = validateAgentConversationFloorRecord_ACU(raw);
    if (record) {
      if (record.compaction && (!active || record.compaction.compactedThroughId > active.compactedThroughId)) active = record.compaction;
      continue;
    }
    if (validateAgentConversationSnapshot_ACU(raw)) active = null;
  }
  if (!active) return null;
  if (!('summaryState' in active)) return { ...active };
  return {
    ...active,
    summaryState: {
      ...active.summaryState,
      effectiveConstraints: [...active.summaryState.effectiveConstraints],
      decisions: [...active.summaryState.decisions],
      completedItems: [...active.summaryState.completedItems],
      pendingItems: [...active.summaryState.pendingItems],
      blockers: [...active.summaryState.blockers],
      continuityFacts: [...active.summaryState.continuityFacts],
      readKeys: [...active.summaryState.readKeys],
      recentTurns: [...active.summaryState.recentTurns],
    },
    metrics: { ...active.metrics },
  };
}

function buildHandoffMessage_ACU(mark: AgentConversationCompactionMark_ACU): AgentConversationMessage_ACU {
  return { id: mark.compactedThroughId, kind: 'handoff', text: mark.report, digest: '早期会话交接报告', turnKey: '', at: mark.at };
}

export function readAgentConversation_ACU(chat?: any[]): AgentConversationSnapshot_ACU {
  const messages = Array.isArray(chat) ? chat : getChatArray_ACU();
  const collected: AgentConversationMessage_ACU[] = [];
  let updatedAt = 0;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || typeof message !== 'object') continue;
    if (!Object.prototype.hasOwnProperty.call(message, AGENT_CONVERSATION_FIELD_ACU)) continue;
    const raw = (message as Record<string, unknown>)[AGENT_CONVERSATION_FIELD_ACU];
    const record = validateAgentConversationFloorRecord_ACU(raw);
    if (record) {
      for (const item of record.segment) collected.push(item);
      updatedAt = Math.max(updatedAt, record.updatedAt);
      continue;
    }
    const legacy = validateAgentConversationSnapshot_ACU(raw);
    if (legacy) {
      collected.length = 0;
      for (const item of legacy.messages) collected.push(item);
      updatedAt = Math.max(updatedAt, legacy.updatedAt);
    }
  }
  const mark = readActiveAgentConversationCompactionMark_ACU(messages);
  if (!collected.length && !mark) return buildEmptyAgentConversation_ACU();
  let projected = collected;
  if (mark) {
    const threshold = mark.compactedThroughId;
    projected = [buildHandoffMessage_ACU(mark), ...collected.filter(item => item.id > threshold)];
  }
  const highestId = collected.reduce((max, item) => Math.max(max, item.id), mark?.compactedThroughId ?? 0);
  return {
    schemaVersion: AGENT_CONVERSATION_SCHEMA_VERSION_ACU,
    nextId: highestId + 1,
    updatedAt,
    messages: projected,
  };
}

export function readAgentConversationTimeline_ACU(chat?: any[], options?: { maxEntries?: number }): AgentConversationMessage_ACU[] {
  const messages = Array.isArray(chat) ? chat : getChatArray_ACU();
  const maxEntries = options?.maxEntries;
  const limit = typeof maxEntries === 'number' && Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : Infinity;
  const segments: unknown[][] = [];
  const marksById = new Map<number, AgentConversationCompactionMark_ACU>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || typeof message !== 'object') continue;
    if (!Object.prototype.hasOwnProperty.call(message, AGENT_CONVERSATION_FIELD_ACU)) continue;
    const raw = (message as Record<string, unknown>)[AGENT_CONVERSATION_FIELD_ACU];
    if (!isRecord_ACU(raw)) continue;
    if (raw.schemaVersion === AGENT_CONVERSATION_SEGMENT_SCHEMA_VERSION_ACU && Array.isArray(raw.segment)) {
      segments.push(raw.segment);
      const compaction = readFloorCompaction_ACU(raw);
      if (compaction) {
        const existing = marksById.get(compaction.compactedThroughId);
        if (!existing || compaction.at > existing.at) marksById.set(compaction.compactedThroughId, compaction);
      }
      continue;
    }
    if (raw.schemaVersion === AGENT_CONVERSATION_SCHEMA_VERSION_ACU && Array.isArray(raw.messages)) {
      segments.length = 0;
      segments.push(raw.messages);
      marksById.clear();
    }
  }
  const collected: AgentConversationMessage_ACU[] = [];
  for (let s = segments.length - 1; s >= 0 && collected.length < limit; s -= 1) {
    const segment = segments[s];
    for (let i = segment.length - 1; i >= 0 && collected.length < limit; i -= 1) {
      const item = validateMessage_ACU(segment[i]);
      if (item) collected.push(item);
    }
  }
  collected.reverse();
  const marks = [...marksById.values()].sort((a, b) => a.compactedThroughId - b.compactedThroughId).slice(-limit);
  if (!marks.length) return collected;
  const latestThroughId = marks[marks.length - 1].compactedThroughId;
  const describe = (mark: AgentConversationCompactionMark_ACU): string =>
    mark.compactedThroughId === latestThroughId ? '早期会话交接报告（此前内容对当前 AI 不可见）' : '早期会话交接报告（已被更晚的总结取代）';
  const timeline: AgentConversationMessage_ACU[] = [];
  let markIndex = 0;
  for (const item of collected) {
    while (markIndex < marks.length && item.id > marks[markIndex].compactedThroughId) {
      timeline.push({ ...buildHandoffMessage_ACU(marks[markIndex]), digest: describe(marks[markIndex]) });
      markIndex += 1;
    }
    timeline.push(item);
  }
  while (markIndex < marks.length) {
    timeline.push({ ...buildHandoffMessage_ACU(marks[markIndex]), digest: describe(marks[markIndex]) });
    markIndex += 1;
  }
  return applyTimelineWindow_ACU(timeline, options?.maxEntries);
}

function applyTimelineWindow_ACU(timeline: AgentConversationMessage_ACU[], maxEntries?: number): AgentConversationMessage_ACU[] {
  return typeof maxEntries === 'number' && Number.isSafeInteger(maxEntries) && maxEntries > 0
    ? timeline.slice(-maxEntries)
    : timeline;
}

function floorRecordOf_ACU(container: Record<string, unknown>): AgentConversationFloorRecord_ACU {
  const raw = container[AGENT_CONVERSATION_FIELD_ACU];
  const record = validateAgentConversationFloorRecord_ACU(raw);
  if (record) return record;
  const legacy = validateAgentConversationSnapshot_ACU(raw);
  return {
    schemaVersion: AGENT_CONVERSATION_SEGMENT_SCHEMA_VERSION_ACU,
    updatedAt: legacy?.updatedAt ?? 0,
    segment: legacy ? [...legacy.messages] : [],
  };
}

async function writeFloorRecord_ACU(chat: any[], targetIndex: number, record: AgentConversationFloorRecord_ACU): Promise<void> {
  const message = Array.isArray(chat) ? chat[targetIndex] : null;
  if (!message || typeof message !== 'object') {
    throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', 'agent_persist', 'Agent 会话记录的目标楼层不可用', false, { targetIndex }));
  }
  const container = message as Record<string, unknown>;
  const hadPrevious = Object.prototype.hasOwnProperty.call(container, AGENT_CONVERSATION_FIELD_ACU);
  const previous = container[AGENT_CONVERSATION_FIELD_ACU];
  try {
    container[AGENT_CONVERSATION_FIELD_ACU] = { ...record, updatedAt: Date.now() };
    await saveChatToHostStrict_ACU();
  } catch (error) {
    if (hadPrevious) container[AGENT_CONVERSATION_FIELD_ACU] = previous;
    else delete container[AGENT_CONVERSATION_FIELD_ACU];
    throw new ContinuationValidationError_ACU(createContinuationError_ACU('CONTINUATION_AGENT_SNAPSHOT_INVALID', 'agent_persist', 'Agent 会话记录写盘失败，已还原楼层字段', false, { targetIndex, message: error instanceof Error ? error.message : String(error) }));
  }
}

function resolveConversationFloor_ACU(chat: any[]): number {
  const tail = chat.length - 1;
  if (tail < 0) return -1;
  let aiFloor = -1;
  for (let index = tail; index >= 0; index -= 1) {
    if (isAiFloor_ACU(chat[index])) { aiFloor = index; break; }
  }
  if (aiFloor < 0) return tail;
  for (let index = aiFloor + 1; index <= tail; index += 1) {
    const message = chat[index];
    if (message && typeof message === 'object' && Object.prototype.hasOwnProperty.call(message, AGENT_CONVERSATION_FIELD_ACU)) return tail;
  }
  return aiFloor;
}

export async function appendPreparedAgentConversationMessages_ACU(chat: any[], prepared: readonly AgentConversationMessage_ACU[]): Promise<boolean> {
  if (!prepared.length) return false;
  const targetIndex = resolveConversationFloor_ACU(chat);
  if (targetIndex < 0) return false;
  const container = chat[targetIndex];
  if (!container || typeof container !== 'object') return false;
  const record = floorRecordOf_ACU(container as Record<string, unknown>);
  const existingIds = new Set(record.segment.map(item => item.id));
  const fresh = prepared.filter(item => !existingIds.has(item.id));
  if (!fresh.length) return false;
  await writeFloorRecord_ACU(chat, targetIndex, { ...record, segment: [...record.segment, ...fresh] });
  return true;
}

export async function writeAgentConversationCompactionMark_ACU(chat: any[], mark: AgentConversationCompactionMark_ACU): Promise<boolean> {
  const targetIndex = resolveConversationFloor_ACU(chat);
  if (targetIndex < 0) return false;
  const container = chat[targetIndex];
  if (!container || typeof container !== 'object') return false;
  const record = floorRecordOf_ACU(container as Record<string, unknown>);
  if (record.compaction && record.compaction.compactedThroughId >= mark.compactedThroughId) return false;
  await writeFloorRecord_ACU(chat, targetIndex, { ...record, compaction: { ...mark, at: mark.at || Date.now() } });
  return true;
}

export function appendAgentConversation_ACU(snapshot: AgentConversationSnapshot_ACU, appends: readonly AgentConversationAppend_ACU[]): AgentConversationSnapshot_ACU {
  const usable = appends.filter(item => String(item.text ?? '').trim());
  if (!usable.length) return snapshot;
  let nextId = snapshot.nextId;
  const at = Date.now();
  const added = usable.map(item => {
    const message: AgentConversationMessage_ACU = {
      id: nextId++,
      kind: item.kind,
      text: item.kind === 'runtime' ? String(item.text) : truncateText_ACU(String(item.text)),
      digest: String(item.digest ?? ''),
      turnKey: String(item.turnKey ?? ''),
      at,
    };
    if (item.readKey) message.readKey = item.readKey;
    return message;
  });
  return { ...snapshot, nextId, messages: [...snapshot.messages, ...added] };
}

export async function appendAgentConversationToChat_ACU(appends: readonly AgentConversationAppend_ACU[], chat?: any[]): Promise<boolean> {
  const messages = Array.isArray(chat) ? chat : getChatArray_ACU();
  const targetIndex = messages.length - 1;
  if (targetIndex < 0) return false;
  const snapshot = readAgentConversation_ACU(messages);
  const next = appendAgentConversation_ACU(snapshot, appends);
  if (next === snapshot) return false;
  return appendPreparedAgentConversationMessages_ACU(messages, next.messages.slice(snapshot.messages.length));
}

export function renderAgentConversationMessages_ACU(snapshot: AgentConversationSnapshot_ACU): Array<{ role: string; content: string }> {
  return snapshot.messages.map((message) => {
    const prefix = KIND_PREFIXES_ACU[message.kind];
    return {
      role: message.kind === 'agent' ? 'assistant' : message.kind === 'runtime' ? 'system' : 'user',
      content: prefix ? `${prefix}\n${message.text}` : message.text,
    };
  });
}

export function lastAnnouncedTurnKey_ACU(snapshot: AgentConversationSnapshot_ACU): string {
  for (let index = snapshot.messages.length - 1; index >= 0; index -= 1) {
    if (snapshot.messages[index].kind === 'turn') return snapshot.messages[index].turnKey;
  }
  return '';
}

export function lastRuntimeSnapshotText_ACU(snapshot: AgentConversationSnapshot_ACU): string {
  for (let index = snapshot.messages.length - 1; index >= 0; index -= 1) {
    if (snapshot.messages[index].kind === 'runtime') return snapshot.messages[index].text;
  }
  return '';
}

export async function clearAgentConversationField_ACU(chat?: any[]): Promise<boolean> {
  const messages = Array.isArray(chat) ? chat : getChatArray_ACU();
  let changed = false;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    if (!Object.prototype.hasOwnProperty.call(message, AGENT_CONVERSATION_FIELD_ACU)) continue;
    delete (message as Record<string, unknown>)[AGENT_CONVERSATION_FIELD_ACU];
    changed = true;
  }
  if (changed) await saveChatToHostStrict_ACU();
  return changed;
}
