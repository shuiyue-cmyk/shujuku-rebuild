/**
 * useContinuationSession — 智能续写 Agent 会话日志订阅与回灌。
 *
 * Backed by `src/` (`services.continuation`). Zero legacy imports.
 * Zero global mutable business state singletons.
 *
 * Entries use the full V3 `AgentSessionEntry` contract
 * (`id:number, at, kind, status, agentName, ok`) so
 * `ContinuationSessionFeed` renders real times/status icons instead of
 * `Invalid Date` / `is-undefined` cards.
 */
import { onBeforeUnmount, onMounted, ref } from 'vue';
import type { ContinuationSessionState } from '../../domain/m5-contracts';
import {
  getCurrentChatId,
  getUiBridge,
  onContinuationSessionChanged,
} from '../../ui-bridge/runtime-context';

export type AgentSessionEntryKind =
  | 'user_message'
  | 'run_started'
  | 'run_resumed'
  | 'run_failed'
  | 'run_completed'
  | 'handoff'
  | 'delegation'
  | 'main_action'
  | 'tool_read'
  | 'outline_op'
  | 'finalize'
  | 'block'
  | 'thought'
  | 'protocol_retry';

export type AgentSessionEntryStatus_ACU = 'running' | 'done' | 'failed';

export interface AgentSessionEntry_ACU {
  id: number;
  at: number;
  kind: AgentSessionEntryKind;
  title: string;
  detail: string;
  agentName: string;
  ok: boolean;
  status: AgentSessionEntryStatus_ACU;
}

/** Deterministic numeric id (feed keys + expand overrides) from a stable string. */
function stableEntryId(key: string): number {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = ((hash << 5) - hash + key.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) + 1;
}

interface ContinuationSessionDomainExtras {
  getOriginInstruction?: (sessionId: string) => string;
  subscribeStateChanges?: (listener: (state: ContinuationSessionState) => void) => () => void;
}

function projectSessionLogs(
  session: ContinuationSessionState,
  originInstruction = '',
): AgentSessionEntry_ACU[] {
  const entries: AgentSessionEntry_ACU[] = [];
  if (originInstruction.trim()) {
    entries.push({
      id: stableEntryId(`${session.sessionId}:user-origin`),
      at: session.startedAt ?? session.turnLogs[0]?.timestamp ?? 0,
      kind: 'user_message',
      title: '你',
      detail: originInstruction.trim(),
      agentName: '用户',
      ok: true,
      status: 'done',
    });
  }
  if (session.turnLogs.length > 0) {
    entries.push({
      id: stableEntryId(`${session.sessionId}:run-started`),
      at: session.startedAt ?? session.turnLogs[0]!.timestamp,
      kind: 'run_started',
      title: `阶段 ${session.turnLogs[0]!.stageIndex + 1} · 开始运行`,
      detail: '',
      agentName: '主 Agent',
      ok: true,
      status: 'done',
    });
  }
  session.turnLogs.forEach((log, index) => {
    const isLast = index === session.turnLogs.length - 1;
    const failed = isLast && (session.status === 'failed' || Boolean(session.lastError));
    entries.push({
      id: stableEntryId(`${session.sessionId}:${log.turnIndex}:${index}`),
      at: log.timestamp,
      kind: 'main_action',
      title: `阶段 ${log.stageIndex + 1} · 第 ${log.turnIndex + 1} 轮`,
      detail: log.generatedSummary || log.instruction,
      agentName: '主 Agent',
      ok: !failed,
      status: failed ? 'failed' : 'done',
    });
  });
  if (session.status === 'failed') {
    entries.push({
      id: stableEntryId(`${session.sessionId}:run-failed`),
      at: session.turnLogs[session.turnLogs.length - 1]?.timestamp ?? session.startedAt ?? 0,
      kind: 'run_failed',
      title: '运行失败',
      detail: session.lastError ?? '续写运行失败。',
      agentName: '主 Agent',
      ok: false,
      status: 'failed',
    });
  } else if (session.status === 'completed' && session.turnLogs.length > 0) {
    entries.push({
      id: stableEntryId(`${session.sessionId}:run-completed`),
      at: session.turnLogs[session.turnLogs.length - 1]!.timestamp,
      kind: 'run_completed',
      title: '运行完成',
      detail: `共完成 ${session.totalTurnsCompleted} 轮。`,
      agentName: '主 Agent',
      ok: true,
      status: 'done',
    });
  }
  return entries;
}

function domainExtras(): ContinuationSessionDomainExtras | null {
  const bridge = getUiBridge();
  if (!bridge) return null;
  return bridge.runtime.services.continuation as unknown as ContinuationSessionDomainExtras;
}

function projectRuntimeSession(session: ContinuationSessionState): AgentSessionEntry_ACU[] {
  const origin = domainExtras()?.getOriginInstruction?.(session.sessionId)?.trim() ?? '';
  return projectSessionLogs(session, origin);
}

function readEntriesFromRuntime(): { entries: AgentSessionEntry_ACU[]; running: boolean } {
  const bridge = getUiBridge();
  if (!bridge) {
    return { entries: [], running: false };
  }
  const chatId = getCurrentChatId();
  const sessions = bridge.runtime.services.continuation.listSessions();
  const matching = chatId
    ? sessions.filter(s => s.chatId === chatId || s.chatId === null)
    : sessions;
  const latest = matching[matching.length - 1];
  if (!latest) {
    return { entries: [], running: false };
  }
  const running = latest.status === 'running' || latest.status === 'stopping_after_inflight';
  return {
    entries: projectRuntimeSession(latest),
    running,
  };
}

export function useContinuationSession() {
  const entries = ref<AgentSessionEntry_ACU[]>([]);
  const running = ref(false);
  let active = false;
  let unsubscribe: (() => void) | null = null;
  let domainUnsubscribe: (() => void) | null = null;
  const recordedUserMessages: AgentSessionEntry_ACU[] = [];
  let recordedSeq = 0;

  function mergeRecordedUserMessages(projected: AgentSessionEntry_ACU[]): AgentSessionEntry_ACU[] {
    if (recordedUserMessages.length === 0) return projected;
    const projectedUserTexts = new Set(
      projected.filter(entry => entry.kind === 'user_message').map(entry => entry.detail),
    );
    const extras = recordedUserMessages.filter(entry => !projectedUserTexts.has(entry.detail));
    return [...projected, ...extras].sort((a, b) => a.at - b.at || a.id - b.id);
  }

  /** Records a user instruction into the live session stream (master logAgentSession user_message). */
  function recordUserMessage(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    recordedSeq += 1;
    const at = Date.now();
    recordedUserMessages.push({
      id: stableEntryId(`user-recorded:${at}:${recordedSeq}`),
      at,
      kind: 'user_message',
      title: '你',
      detail: trimmed,
      agentName: '用户',
      ok: true,
      status: 'done',
    });
    entries.value = mergeRecordedUserMessages([...entries.value]);
  }

  function sync(): void {
    const state = readEntriesFromRuntime();
    entries.value = mergeRecordedUserMessages(state.entries);
    running.value = state.running;
  }

  function syncFromDomainState(state: ContinuationSessionState): void {
    const chatId = getCurrentChatId();
    if (chatId && state.chatId !== null && state.chatId !== chatId) return;
    entries.value = mergeRecordedUserMessages(projectRuntimeSession(state));
    running.value = state.status === 'running' || state.status === 'stopping_after_inflight';
  }

  function subscribeDomainEvents(): void {
    if (domainUnsubscribe) return;
    const ext = domainExtras();
    if (typeof ext?.subscribeStateChanges !== 'function') return;
    domainUnsubscribe = ext.subscribeStateChanges((state) => {
      if (active) syncFromDomainState(state);
    });
  }

  function hydrate(): void {
    if (entries.value.length > 0) return;
    try {
      sync();
    } catch {
      // 持久会话不可读时保持空会话流。
    }
  }

  function rehydrate(): void {
    recordedUserMessages.length = 0;
    entries.value = [];
    running.value = false;
    hydrate();
  }

  function resyncAfterChatMutation(): void {
    recordedUserMessages.length = 0;
    entries.value = [];
    hydrate();
    // Running state now always reflects the re-read session (never a stale
    // pre-mutation value): if the floor deletion paused the session the
    // "主 Agent 正在工作" indicator goes away with it.
    if (entries.value.length > 0) {
      entries.value = [
        ...entries.value,
        {
          id: stableEntryId(`resync:${Date.now()}`),
          at: Date.now(),
          kind: 'thought',
          title: '楼层已变化，会话已按现存楼层重新加载',
          detail: '被删除或重新生成的楼层上的 Agent 记录已随楼层一起回退；阶段进度也按仍存在的正文楼层重算。',
          agentName: '主 Agent',
          ok: true,
          status: 'done',
        },
      ];
    }
  }

  onMounted(() => {
    active = true;
    hydrate();
    if (active) sync();
    subscribeDomainEvents();
    unsubscribe = onContinuationSessionChanged(() => {
      if (active) sync();
    });
  });

  onBeforeUnmount(() => {
    active = false;
    unsubscribe?.();
    unsubscribe = null;
    domainUnsubscribe?.();
    domainUnsubscribe = null;
  });

  return { entries, running, hydrate, rehydrate, resyncAfterChatMutation, recordUserMessage };
}
