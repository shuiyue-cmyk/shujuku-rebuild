import { onBeforeUnmount, onMounted, ref } from 'vue';
import {
  SESSION_ENTRY_LIMIT_ACU,
  clearAgentSessionLog_ACU,
  hasAgentSessionEntries_ACU,
  hydrateAgentSessionLog_ACU,
  isAgentSessionRunning_ACU,
  logAgentSession_ACU,
  readAgentSessionLog_ACU,
  subscribeAgentSessionLog_ACU,
  type AgentSessionEntry_ACU,
  type AgentSessionEventInput_ACU,
} from '../../service/continuation/agent/agent-session-log';
import {
  readAgentConversationTimeline_ACU,
} from '../../service/continuation/agent/agent-conversation-store';
import type { AgentConversationMessage_ACU } from '../../service/continuation/agent/agent-model';

function projectMessage_ACU(message: AgentConversationMessage_ACU): AgentSessionEventInput_ACU {
  if (message.kind === 'user') return { kind: 'user_message', title: message.digest || '你的消息', detail: message.text };
  if (message.kind === 'turn') return { kind: 'run_started', title: message.digest || '新的一轮', detail: message.text };
  if (message.kind === 'handoff') return { kind: 'handoff', title: message.digest || '早期会话交接报告', detail: message.text };
  if (message.kind === 'tool') return { kind: 'delegation', title: message.digest || '运行时结果', detail: message.text };
  if (message.kind === 'runtime') return { kind: 'delegation', title: message.digest || '运行时快照', detail: message.text };
  return { kind: 'main_action', title: message.digest || '主 Agent 输出', detail: message.text };
}

export function useContinuationSession() {
  const entries = ref<AgentSessionEntry_ACU[]>(readAgentSessionLog_ACU());
  const running = ref(isAgentSessionRunning_ACU());
  let unsubscribe: (() => void) | null = null;

  function sync(): void {
    entries.value = readAgentSessionLog_ACU();
    running.value = isAgentSessionRunning_ACU();
  }

  function hydrate(): void {
    if (hasAgentSessionEntries_ACU()) return;
    try {
      const timeline = readAgentConversationTimeline_ACU(undefined, { maxEntries: SESSION_ENTRY_LIMIT_ACU });
      if (timeline.length) hydrateAgentSessionLog_ACU(timeline.map(projectMessage_ACU));
    } catch {  }
    sync();
  }

  function rehydrate(): void {
    clearAgentSessionLog_ACU();
    hydrate();
  }

  function resyncAfterChatMutation(): void {
    clearAgentSessionLog_ACU({ keepRunning: true });
    hydrate();
    if (hasAgentSessionEntries_ACU()) {
      logAgentSession_ACU({
        kind: 'thought',
        title: '楼层已变化，会话已按现存楼层重新加载',
        detail: '被删除或重新生成的楼层上的 Agent 记录已随楼层一起回退；阶段进度也按仍存在的正文楼层重算。',
      });
    }
    sync();
  }

  onMounted(() => {
    unsubscribe = subscribeAgentSessionLog_ACU(sync);
    hydrate();
    sync();
  });
  onBeforeUnmount(() => {
    unsubscribe?.();
    unsubscribe = null;
  });

  return { entries, running, hydrate, rehydrate, resyncAfterChatMutation };
}
