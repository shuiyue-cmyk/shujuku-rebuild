/**
 * useContinuationSession — 智能续写 Agent 会话日志订阅与回灌。
 *
 * Backed by `src/` (`services.continuation`). Zero legacy imports.
 * Zero global mutable business state singletons.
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
  | 'run_failed'
  | 'handoff'
  | 'delegation'
  | 'main_action'
  | 'thought'
  | 'protocol_retry';

export interface AgentSessionEntry_ACU {
  id: string;
  kind: AgentSessionEntryKind;
  title: string;
  detail: string;
  timestamp: number;
  ok?: boolean;
}

function projectSessionLogs(session: ContinuationSessionState): AgentSessionEntry_ACU[] {
  return session.turnLogs.map((log, index) => ({
    id: `${session.sessionId}:${log.turnIndex}:${index}`,
    kind: 'main_action',
    title: `阶段 ${log.stageIndex + 1} · 第 ${log.turnIndex + 1} 轮`,
    detail: log.generatedSummary || log.instruction,
    timestamp: log.timestamp,
  }));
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
    const prevRunning = running.value;
    entries.value = [];
    hydrate();
    running.value = prevRunning;
    if (entries.value.length > 0) {
      entries.value = [
        ...entries.value,
        {
          id: `resync:${Date.now()}`,
          kind: 'thought',
          title: '楼层已变化，会话已按现存楼层重新加载',
          detail: '被删除或重新生成的楼层上的 Agent 记录已随楼层一起回退；阶段进度也按仍存在的正文楼层重算。',
          timestamp: Date.now(),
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
