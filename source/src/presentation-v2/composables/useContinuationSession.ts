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

function projectSessionLogs(session: ContinuationSessionState): AgentSessionEntry_ACU[] {
  const entries: AgentSessionEntry_ACU[] = [];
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
    entries: projectSessionLogs(latest),
    running,
  };
}

export function useContinuationSession() {
  const entries = ref<AgentSessionEntry_ACU[]>([]);
  const running = ref(false);
  let active = false;
  let unsubscribe: (() => void) | null = null;

  function sync(): void {
    const state = readEntriesFromRuntime();
    entries.value = state.entries;
    running.value = state.running;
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
    entries.value = [];
    running.value = false;
    hydrate();
  }

  function resyncAfterChatMutation(): void {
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
    unsubscribe = onContinuationSessionChanged(() => {
      if (active) sync();
    });
  });

  onBeforeUnmount(() => {
    active = false;
    unsubscribe?.();
    unsubscribe = null;
  });

  return { entries, running, hydrate, rehydrate, resyncAfterChatMutation };
}
